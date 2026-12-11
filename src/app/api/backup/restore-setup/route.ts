import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { backupFileExists, restoreBackup, type RestoreProgress } from "@/lib/backup/backup-service";
import { publicRestoreMessage } from "@/lib/backup/restore-errors";
import { RESTORE_IN_PROGRESS_MESSAGE, tryAcquireRestoreLease } from "@/lib/backup/restore-lock";
import { validateRequest, backupRestoreSchema } from "@/lib/validation";
import { checkAuthRateLimit, SETUP_BUCKET } from "@/lib/rate-limit/rate-limiter";
import { withAuditRequest } from "@/lib/audit/context";

export const POST = withAuditRequest(async function POST(request: NextRequest) {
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

  // One restore at a time, across every instance: concurrent ones deadlock
  // on their TRUNCATEs. Held from here to the end of the stream.
  const lease = await tryAcquireRestoreLease();
  if (!lease) {
    return Response.json({ error: RESTORE_IN_PROGRESS_MESSAGE }, { status: 409 });
  }

  // Again under the lease: a setup or setup-time restore may have created the
  // admin since the check above. `requireNoAccount` checks a third time,
  // inside the restore's transaction.
  try {
    if ((await prisma.user.count()) > 0) {
      await lease.release();
      return Response.json({ error: "Setup already completed" }, { status: 403 });
    }
  } catch (err) {
    await lease.release();
    throw err;
  }

  const encoder = new TextEncoder();

  return new Response(
    new ReadableStream({
      async start(controller) {
        const send = (event: RestoreProgress & { type: "progress" } | { type: "complete"; credentialsNotRestored?: number } | { type: "error"; message: string }) => {
          try {
            controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
          } catch {
            // Stream may be closed
          }
        };

        try {
          const result = await restoreBackup(
            data.filename,
            data.passphrase,
            (progress) => {
              send({ type: "progress", ...progress });
            },
            { requireNoAccount: true },
          );

          // Named only when some were left out: credentials the backup held
          // encrypted under another install's key (see `backup-credentials.ts`).
          send({
            type: "complete",
            ...(result.credentialsNotRestored > 0 ? { credentialsNotRestored: result.credentialsNotRestored } : {}),
          });
        } catch (err) {
          // Only an app-written message: `restoreBackup` logged the detail.
          send({ type: "error", message: publicRestoreMessage(err) });
        } finally {
          await lease.release();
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
});
