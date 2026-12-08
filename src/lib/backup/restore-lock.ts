import { prisma } from "@/lib/db";

/**
 * At most one restore at a time.
 *
 * Two guards. The in-process flag is taken by the restore routes before they
 * open the progress stream, so a second request is refused with a 409 rather
 * than a 200 whose stream then fails. The Postgres advisory lock is the source
 * of truth across processes and instances: `restoreBackup` takes it with
 * `pg_try_advisory_xact_lock` as the first statement of its transaction (held
 * until commit or rollback), and the routes probe it before streaming.
 *
 * Concurrent restores each TRUNCATE every table; run together they deadlock
 * (SQLSTATE 40P01) and only one can ever win.
 */
export const RESTORE_ADVISORY_LOCK_KEY = BigInt(0x4c425253_4553);

const globalForRestoreLock = globalThis as unknown as { librariarrRestoreLock?: { held: boolean } };
const restoreLock = (globalForRestoreLock.librariarrRestoreLock ??= { held: false });

/** Take the in-process restore lock; returns its release, or null when a restore is running. */
export function tryAcquireRestoreLock(): (() => void) | null {
  if (restoreLock.held) return null;
  restoreLock.held = true;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    restoreLock.held = false;
  };
}

/**
 * Whether a restore holds the advisory lock right now — one in another
 * process or instance, which the in-process flag cannot see. Takes the lock
 * for the length of one statement and releases it at once.
 */
export async function isRestoreRunningElsewhere(): Promise<boolean> {
  const rows = await prisma.$queryRaw<Array<{ locked: boolean }>>`
    SELECT pg_try_advisory_xact_lock(${RESTORE_ADVISORY_LOCK_KEY}) AS locked`;
  return rows[0]?.locked !== true;
}

export const RESTORE_IN_PROGRESS_MESSAGE =
  "Another restore is already in progress. Wait for it to finish, then try again.";
