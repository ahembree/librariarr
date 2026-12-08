import { NextRequest } from "next/server";
import type { IronSession } from "iron-session";
import type { SessionData } from "@/lib/auth/session";
import { withSession } from "@/lib/auth/with-session";
import { backupFileExists, restoreBackup, type RestoreProgress } from "@/lib/backup/backup-service";
import { publicRestoreMessage, restoreCommitted } from "@/lib/backup/restore-errors";
import {
  isRestoreRunningElsewhere,
  RESTORE_IN_PROGRESS_MESSAGE,
  tryAcquireRestoreLock,
} from "@/lib/backup/restore-lock";
import { validateRequest, backupRestoreSchema } from "@/lib/validation";
import { appCache } from "@/lib/cache/memory-cache";
import { clearImageCache } from "@/lib/image-cache/image-cache";
import { hasRecentLogin } from "@/lib/auth/recent-login";
import { reauthRequired } from "@/lib/auth/reauth";

export const POST = withSession(async (session, request: NextRequest) => {
  // A restore replaces the account itself — its password hash, linked Plex
  // account and SSO identity — with whatever the file holds, so it needs a
  // recent sign-in like the other actions that change how the account can be
  // signed into (see recent-login.ts).
  if (!hasRecentLogin(session)) {
    return reauthRequired(session.userId, "Restoring a backup");
  }

  const { data, error } = await validateRequest(request, backupRestoreSchema);
  if (error) return error;

  // Only a backup the server lists: never a path built from the request.
  if (!(await backupFileExists(data.filename))) {
    return Response.json({ error: "Backup not found" }, { status: 400 });
  }

  // One restore at a time: concurrent ones deadlock on their TRUNCATEs. The
  // in-process lock covers this restore from here to the end of its stream;
  // the advisory lock probe catches one running in another instance.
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

        // Clear in-memory cache so stale server/filter data isn't served, and
        // the on-disk image cache too — the MediaItem rows it was keyed to were
        // truncated and recreated, so the cached artwork (and its stats) no
        // longer correspond to the restored dataset.
        const dropReplacedCaches = async () => {
          appCache.clear();
          await clearImageCache().catch(() => {});
        };

        try {
          await restoreBackup(data.filename, data.passphrase, (progress) => {
            send({ type: "progress", ...progress });
          });

          await dropReplacedCaches();

          // The restore revoked every session, this one included:
          // `revokeRestoredSessions` raised every restored user's
          // `sessionVersion`, so `getSession()` refuses this browser's cookie
          // from its next request on. That is what signs it out; on
          // "complete" the settings page navigates to /login.
          //
          // The save below does not reach the browser. Next.js copies cookies
          // a route handler sets into the response only when the handler
          // returns (`finalizeResponse`), and this one has already returned
          // the streaming Response, so the Set-Cookie is dropped. It only
          // marks this request's session object signed out, which the
          // integration tests (they mock the session) read.
          // Widened from the checked session type, which pins it signed in.
          const cookie: IronSession<SessionData> = session;
          cookie.isLoggedIn = false;
          cookie.userId = undefined;
          await cookie.save();

          send({ type: "complete" });
        } catch (err) {
          // Only an app-written message: `restoreBackup` logged the detail.
          if (restoreCommitted(err)) await dropReplacedCaches();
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
});
