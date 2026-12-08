import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { backupFileExists, restoreBackup, type RestoreProgress } from "@/lib/backup/backup-service";
import { publicRestoreMessage } from "@/lib/backup/restore-errors";
import {
  isRestoreRunningElsewhere,
  RESTORE_IN_PROGRESS_MESSAGE,
  tryAcquireRestoreLock,
} from "@/lib/backup/restore-lock";
import { validateRequest, backupRestoreSchema } from "@/lib/validation";
import { checkAuthRateLimit, SETUP_BUCKET } from "@/lib/rate-limit/rate-limiter";

export async function POST(request: NextRequest) {
  // Open to anyone until the first admin exists, and a restore rewrites the
  // whole database: bounded like the setup route itself (see `SETUP_BUCKET`).
  const rateLimited = checkAuthRateLimit(request, SETUP_BUCKET);
  if (rateLimited) return rateLimited;

  // Only allowed when no users exist (initial setup)
  const userCount = await prisma.user.count();
  if (userCount > 0) {
    return Response.json({ error: "Setup already completed" }, { status: 403 });
  }

  const { data, error } = await validateRequest(request, backupRestoreSchema);
  if (error) return error;

  // Only a backup the server lists: never a path built from the request.
  if (!(await backupFileExists(data.filename))) {
    return Response.json({ error: "Backup not found" }, { status: 400 });
  }

  // One restore at a time (see the signed-in restore route).
  const release = tryAcquireRestoreLock();
  if (!release) {
    return Response.json({ error: RESTORE_IN_PROGRESS_MESSAGE }, { status: 409 });
  }
  try {
    if (await isRestoreRunningElsewhere()) {
      release();
      return Response.json({ error: RESTORE_IN_PROGRESS_MESSAGE }, { status: 409 });
    }
  } catch (err) {
    release();
    throw err;
  }

  const encoder = new TextEncoder();

  return new Response(
    new ReadableStream({
      async start(controller) {
        const send = (event: RestoreProgress & { type: "progress" } | { type: "complete" } | { type: "error"; message: string }) => {
          try {
            controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
          } catch {
            // Stream may be closed
          }
        };

        try {
          await restoreBackup(data.filename, data.passphrase, (progress) => {
            send({ type: "progress", ...progress });
          });

          send({ type: "complete" });
        } catch (err) {
          // Only an app-written message: `restoreBackup` logged the detail.
          send({ type: "error", message: publicRestoreMessage(err) });
        } finally {
          release();
          controller.close();
        }
      },
    }),
    {
      headers: {
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
      },
    },
  );
}
