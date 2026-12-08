/**
 * What a restore may tell the browser.
 *
 * Only a `RestoreError`'s message reaches a client, and every one is written
 * here or at its throw site by the app — never an error's own text, which can
 * carry Prisma/Postgres internals (statement names, SQLSTATE codes, table
 * names) or row values. Anything else becomes the generic message; the full
 * error is logged server-side by `restoreBackup`.
 */
export class RestoreError extends Error {
  /** True when the restore's transaction committed: the database WAS replaced. */
  readonly committed: boolean;

  constructor(message: string, options: { committed?: boolean; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "RestoreError";
    this.committed = options.committed ?? false;
  }
}

export const RESTORE_FAILED_UNCHANGED_MESSAGE =
  "Restore failed — the database was not changed. Check the system logs for details.";

export const RESTORE_FOLLOW_UP_FAILED_MESSAGE =
  "The backup was restored, but a step after it failed. Check the system logs for details.";

export const RESTORE_VERIFICATION_FAILED_MESSAGE =
  "The backup was restored, but the restored data failed verification. Check the system logs for details.";

export const BACKUP_CORRUPT_MESSAGE = "The backup file is corrupt or incomplete.";

/** The message a restore route streams for a failure. */
export function publicRestoreMessage(error: unknown): string {
  return error instanceof RestoreError ? error.message : RESTORE_FAILED_UNCHANGED_MESSAGE;
}

/** Whether a failed restore left the database replaced (its transaction committed). */
export function restoreCommitted(error: unknown): boolean {
  return error instanceof RestoreError && error.committed;
}
