import pg from "pg";

/**
 * At most one restore at a time.
 *
 * Concurrent restores each TRUNCATE every table; run together they deadlock
 * (SQLSTATE 40P01) and only one can ever win. Three guards:
 *
 * - The in-process flag, a cheap first check.
 * - The restore lease (`tryAcquireRestoreLease`): a session-level advisory
 *   lock on `RESTORE_LEASE_LOCK_KEY`, taken by the restore routes on a
 *   connection of its own before they open the progress stream and held until
 *   it ends — the whole restore, file reading and retries included, across
 *   every process and instance on this database. A second request is answered
 *   409 rather than a 200 whose stream then fails. The lock goes with the
 *   connection, so a process that dies mid-restore cannot leave it held.
 * - `RESTORE_ADVISORY_LOCK_KEY`, taken by `restoreBackup` with
 *   `pg_try_advisory_xact_lock` as the first statement of its transaction, so
 *   a caller without the lease can never run one alongside another. A
 *   different key from the lease's: the lease's connection would otherwise
 *   refuse the restore it covers.
 */
export const RESTORE_LEASE_LOCK_KEY = BigInt(0x4c425253_4c53);
export const RESTORE_ADVISORY_LOCK_KEY = BigInt(0x4c425253_4553);

export const RESTORE_IN_PROGRESS_MESSAGE =
  "Another restore is already in progress. Wait for it to finish, then try again.";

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

export interface RestoreLease {
  /** Gives the lease up. Safe to call more than once; never throws. */
  release(): Promise<void>;
}

/**
 * Take the restore lease: the in-process lock and the cross-instance advisory
 * lock, held until `release()`. Null when another restore holds either.
 */
export async function tryAcquireRestoreLease(): Promise<RestoreLease | null> {
  const releaseLocal = tryAcquireRestoreLock();
  if (!releaseLocal) return null;

  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  // A dropped connection drops the lock with it; the restore's own
  // transaction lock still guards it. Unhandled, the event would crash the process.
  client.on("error", () => {});
  const close = () => client.end().catch(() => {});

  try {
    await client.connect();
    const { rows } = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock($1::bigint) AS locked", [
      RESTORE_LEASE_LOCK_KEY.toString(),
    ]);
    if (rows[0]?.locked !== true) {
      await close();
      releaseLocal();
      return null;
    }
  } catch (error) {
    await close();
    releaseLocal();
    throw error;
  }

  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      // Ending the session releases its advisory locks.
      await close();
      releaseLocal();
    },
  };
}
