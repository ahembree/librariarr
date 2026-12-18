import { prisma } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import { logger } from "@/lib/logger";
import fs from "fs/promises";
import path from "path";
import { gzipSync, gunzipSync } from "zlib";
import { randomBytes, scryptSync, createCipheriv, createDecipheriv } from "crypto";
import {
  invalidateServersWithoutWatchHistory,
  restartTracearrBackfillWithoutPlays,
} from "@/lib/media/watch-evidence";
import { runBackfillIfNeeded } from "@/lib/dedup/recompute-canonical";
import { requeueProviderRatings, rowsPredateProviderRatings } from "@/lib/sync/provider-ratings";
import { backupPredatesMediaVersions, requeueMediaVersions } from "@/lib/sync/media-versions";
import { compareSemver } from "@/lib/version/semver";
import { archiveLogsBeforeRestore, discardPreRestoreArchive } from "@/lib/logs/archive";
import { RESTORE_ADVISORY_LOCK_KEY, RESTORE_IN_PROGRESS_MESSAGE } from "@/lib/backup/restore-lock";
import {
  BACKUP_CORRUPT_MESSAGE,
  RestoreError,
  RESTORE_FOLLOW_UP_FAILED_MESSAGE,
  RESTORE_VERIFICATION_FAILED_MESSAGE,
} from "@/lib/backup/restore-errors";
import { withAuditSuppressed } from "@/lib/audit/context";
import {
  holdsCredentials,
  openBackupCredentials,
  sealBackupCredentials,
  summarizeDroppedCredentials,
} from "@/lib/backup/backup-credentials";
import { encryptionKeyId, readableKeyId } from "@/lib/secrets/stored-secrets";
import { logAuditEvent } from "@/lib/audit/prisma-audit";

// Runtime data directory: env-resolved and outside the project (under /config in
// the container), so Turbopack's build-time tracer cannot resolve it statically and
// falls back to tracing the WHOLE project into the standalone output ("Dynamic
// filesystem access causes tracing of the whole project"). Nothing here is a build
// input, so every fs/path call it flags carries `/* turbopackIgnore: true */`.
const BACKUP_DIR = process.env.BACKUP_DIR || "/config/backups";
const FILENAME_REGEX = /^librariarr-backup-[\w.-]+\.json(\.gz(\.enc)?)?$/;

// Encryption constants
const ENC_MAGIC = Buffer.from("LBRENC01"); // 8-byte magic header
const SALT_LEN = 32;
const IV_LEN = 12; // AES-256-GCM nonce
const TAG_LEN = 16; // GCM auth tag

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase, salt, 32) as Buffer;
}

function encryptBuffer(data: Buffer, passphrase: string): Buffer {
  const salt = randomBytes(SALT_LEN);
  const iv = randomBytes(IV_LEN);
  const key = deriveKey(passphrase, salt);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([ENC_MAGIC, salt, iv, tag, encrypted]);
}

function decryptBuffer(data: Buffer, passphrase: string): Buffer {
  if (data.length < ENC_MAGIC.length + SALT_LEN + IV_LEN + TAG_LEN) {
    throw new RestoreError("Invalid encrypted backup file");
  }
  const magic = data.subarray(0, ENC_MAGIC.length);
  if (!magic.equals(ENC_MAGIC)) {
    throw new RestoreError("Not an encrypted backup file");
  }
  let offset = ENC_MAGIC.length;
  const salt = data.subarray(offset, offset + SALT_LEN);
  offset += SALT_LEN;
  const iv = data.subarray(offset, offset + IV_LEN);
  offset += IV_LEN;
  const tag = data.subarray(offset, offset + TAG_LEN);
  offset += TAG_LEN;
  const encrypted = data.subarray(offset);

  const key = deriveKey(passphrase, salt);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(encrypted), decipher.final()]);
  } catch {
    throw new RestoreError("Decryption failed — wrong passphrase or corrupted backup");
  }
}

interface BackupMetadata {
  version: number;
  appVersion: string;
  createdAt: string;
  tables: Record<string, number>;
  configOnly?: boolean;
  /**
   * The credentials in this file are encrypted under an install's key (a
   * backup written without a passphrase; see `backup-credentials.ts`), and
   * that key's public id. Absent on a backup that holds them as they are.
   */
  credentialsEncrypted?: boolean;
  credentialKeyId?: string | null;
}

interface BackupInfo {
  filename: string;
  createdAt: string;
  size: number;
  tables: Record<string, number>;
  encrypted: boolean;
  configOnly?: boolean;
  /** Its credentials are encrypted under an install's key rather than a passphrase. */
  credentialsEncrypted?: boolean;
  /** Whether this install holds that key: false means a restore brings back everything but the credentials. */
  credentialsRestorable?: boolean;
}

/** What a backup's sidecar file records, so a listing need not open the backup. */
interface BackupSidecar {
  createdAt: string;
  tables: Record<string, number>;
  encrypted?: boolean;
  configOnly?: boolean;
  credentialsEncrypted?: boolean;
  credentialKeyId?: string | null;
}

/** The listing's two credential fields, from what the file or its sidecar recorded. */
function credentialInfo(recorded: { credentialsEncrypted?: boolean; credentialKeyId?: string | null }) {
  if (!recorded.credentialsEncrypted) return {};
  return {
    credentialsEncrypted: true,
    credentialsRestorable: !!recorded.credentialKeyId && recorded.credentialKeyId === readableKeyId(),
  };
}

// Custom JSON replacer/reviver for BigInt serialization
function replacer(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") {
    return { __bigint__: value.toString() };
  }
  return value;
}

function reviver(_key: string, value: unknown): unknown {
  if (value && typeof value === "object" && "__bigint__" in (value as Record<string, unknown>)) {
    return BigInt((value as { __bigint__: string }).__bigint__);
  }
  return value;
}

// Table export/import order respecting FK dependencies. Every model must be
// either here or in `BACKUP_EXCLUDED_TABLES` — asserted over Prisma's model
// list by tests/unit/backup/table-order.test.ts, because restore begins with
// `TRUNCATE "User" CASCADE`: a table missing from both is destroyed by every
// restore and never refilled.
export const BACKUP_TABLE_ORDER = [
  "systemConfig",
  "user",
  "appSettings",
  "mediaServer",
  "library",
  "mediaItem",
  "mediaItemExternalId",
  "mediaVersion",
  "mediaPart",
  "mediaStream",
  "person",
  "personSource",
  "mediaItemCredit",
  "seriesCast",
  "seriesCredit",
  "originalAddedAt",
  "syncJob",
  "sonarrInstance",
  "radarrInstance",
  "lidarrInstance",
  "seerrInstance",
  "tracearrInstance",
  "trashManagedResource",
  "collection",
  "ruleSet",
  "ruleMatch",
  "lifecycleAction",
  "lifecycleException",
  "watchHistory",
  "blackoutSchedule",
  "prerollPreset",
  "prerollSchedule",
  "savedQuery",
  "logEntry",
] as const;

/**
 * Models deliberately left out of backups.
 *
 * `apiKey`: a restore wipes every API key (via the `User` CASCADE) instead of
 * restoring the set the backup captured — which would bring back any key
 * deleted since, silently undoing a revocation. Third-party apps need new keys
 * after a restore; a backup file never carries key material, not even hashes.
 *
 * `knownSignInAddress`: the addresses a sign-in has succeeded from, which the
 * login rate limiter exempts from its shared floor. It describes this
 * deployment's network rather than the account, references no other table (so
 * the restore's `TRUNCATE "User" CASCADE` leaves it alone), and is rebuilt by
 * the next sign-in.
 */
export const BACKUP_EXCLUDED_TABLES = ["apiKey", "knownSignInAddress"] as const;

const TABLE_ORDER = BACKUP_TABLE_ORDER;

// Tables that depend on mediaItem or are populated by sync — excluded from config-only backups
const MEDIA_DEPENDENT_TABLES = new Set([
  "mediaItem", "mediaItemExternalId", "mediaVersion", "mediaPart", "mediaStream", "originalAddedAt", "syncJob",
  "person", "personSource", "mediaItemCredit", "seriesCast", "seriesCredit",
  "ruleMatch", "lifecycleAction", "lifecycleException", "watchHistory",
  "logEntry",
]);

async function ensureBackupDir(): Promise<void> {
  await fs.mkdir(BACKUP_DIR, { recursive: true });
}

/**
 * Returns the saved backup encryption password from settings, or undefined if none is set.
 */
export async function getBackupPassphrase(): Promise<string | undefined> {
  const settings = await prisma.appSettings.findFirst({
    select: { backupEncryptionPassword: true },
  });
  return settings?.backupEncryptionPassword ?? undefined;
}

/**
 * Write a backup. With a passphrase the whole file is encrypted with it and
 * holds the stored credentials themselves, so it restores anywhere. Without
 * one the file is readable, and the credentials in it are kept encrypted
 * under this install's key (`backup-credentials.ts`) — they restore only
 * where that key is present. With neither a passphrase nor a key they are
 * written in the clear, and the log says so.
 */
export async function createBackup(passphrase?: string | null, configOnly = true): Promise<string> {
  await ensureBackupDir();

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const encrypted = !!passphrase;
  const credentialKeyId = encrypted ? null : encryptionKeyId();
  const credentialsEncrypted = credentialKeyId !== null;
  const filename = `librariarr-backup-${timestamp}.json.gz${encrypted ? ".enc" : ""}`;
  const filepath = path.join(BACKUP_DIR, filename);

  const data: Record<string, unknown[]> = {};
  const tables: Record<string, number> = {};

  for (const table of TABLE_ORDER) {
    if (configOnly && MEDIA_DEPENDENT_TABLES.has(table)) {
      data[table] = [];
      tables[table] = 0;
      continue;
    }
    // A read that fails fails the backup (every table here exists, see
    // table-order.test.ts). Caught and stored as an empty table, a database
    // hiccup mid-backup would write a file reported as successful that silently
    // lacks the table: restoring it truncates the table and refills nothing, and
    // the scheduled run prunes an older, complete backup to make room for it.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rows = await (prisma as any)[table].findMany();
    data[table] = credentialsEncrypted ? sealBackupCredentials(table, rows) : rows;
    tables[table] = rows.length;
  }

  const metadata: BackupMetadata = {
    version: credentialsEncrypted ? BACKUP_FORMAT_KEY_ENCRYPTED_CREDENTIALS : BACKUP_FORMAT_VERSION,
    appVersion: process.env.NEXT_PUBLIC_APP_VERSION ?? "unknown",
    createdAt: new Date().toISOString(),
    tables,
    configOnly,
    ...(credentialsEncrypted ? { credentialsEncrypted, credentialKeyId } : {}),
  };

  const backup = { metadata, data };
  const json = JSON.stringify(backup, replacer, 2);
  const compressed = gzipSync(Buffer.from(json, "utf-8"));

  const output = encrypted ? encryptBuffer(compressed, passphrase!) : compressed;
  // Owner-only: a backup holds every integration's API key and the Plex token
  // (encrypted with the passphrase or, without one, under the install's key),
  // and the container's umask would otherwise leave it readable by every user
  // on the host.
  await fs.writeFile(filepath, output, { mode: 0o600 });

  // Write sidecar metadata file so listBackups() doesn't need to decompress
  const metaPath = filepath + ".meta.json";
  const sidecar: BackupSidecar = {
    createdAt: metadata.createdAt,
    tables,
    encrypted,
    configOnly,
    ...(credentialsEncrypted ? { credentialsEncrypted, credentialKeyId } : {}),
  };
  // Owner-only like the backup: it names the tables and the key the credentials were encrypted with.
  await fs.writeFile(metaPath, JSON.stringify(sidecar), { mode: 0o600 });

  const label = [
    encrypted ? "(encrypted)" : credentialsEncrypted ? "(credentials encrypted with this install's key)" : "",
    configOnly ? "(config only)" : "",
  ].filter(Boolean).join(" ");
  logger.info("Backup", `Backup created: ${filename}${label ? " " + label : ""} (${Object.values(tables).reduce((a, b) => a + b, 0)} total rows)`);
  if (!encrypted && !credentialsEncrypted) {
    // No passphrase and no encryption key: the Plex token, every integration
    // key and the OIDC client secret are in the file as they are.
    logger.warn(
      "Backup",
      `Backup ${filename} is UNENCRYPTED and contains plaintext credentials: no backup encryption password is set ` +
        "and stored-credential encryption is off. Set a backup encryption password under Settings → General.",
    );
  }

  return filename;
}

export interface RestoreProgress {
  phase: "decrypt" | "truncate" | "restore" | "complete";
  message: string;
  table?: string;
  tableIndex?: number;
  tableCount?: number;
  rowsInserted?: number;
  totalRows?: number;
}

/**
 * The `metadata.version` a backup is written with (`createBackup`): 1 when
 * its credentials are in it as they are (a passphrase-protected backup, or
 * one written with no encryption key), 2 when they are encrypted under the
 * install's key. A separate number so that a release from before 2 refuses
 * such a file outright instead of restoring `enc:v1:…` strings as the
 * tokens and API keys themselves.
 */
const BACKUP_FORMAT_VERSION = 1;
const BACKUP_FORMAT_KEY_ENCRYPTED_CREDENTIALS = 2;
const SUPPORTED_BACKUP_FORMATS: ReadonlySet<unknown> = new Set([
  BACKUP_FORMAT_VERSION,
  BACKUP_FORMAT_KEY_ENCRYPTED_CREDENTIALS,
]);

/** Attempts of the restore transaction when it is rolled back by a deadlock or serialization failure. */
const MAX_RESTORE_ATTEMPTS = 3;
const RESTORE_RETRY_DELAY_MS = 250;

/**
 * Tables whose row counts are checked before the restore commits (they must
 * hold exactly the file's rows) and again after it (they must not be empty
 * where the file had rows; `user` never).
 */
const VERIFIED_TABLES = ["user", "appSettings", "mediaServer"] as const;

const BACKUP_NOT_FOUND_MESSAGE = "Backup not found.";

/**
 * Whether `filename` names a backup in the server's own backup directory, as
 * `listBackups()` lists it: the backup name pattern (no path components), not
 * a sidecar, and present in the directory listing — never a path resolved from
 * the request.
 */
export async function backupFileExists(filename: string): Promise<boolean> {
  if (!FILENAME_REGEX.test(filename) || filename.endsWith(".meta.json")) return false;
  try {
    const files = await fs.readdir(/* turbopackIgnore: true */ BACKUP_DIR);
    return files.includes(filename);
  } catch {
    return false;
  }
}

interface ParsedBackup {
  metadata: BackupMetadata;
  data: Record<string, unknown[]>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Phase 1 of a restore, which touches nothing: read, decrypt, decompress and
 * parse the file, and check its shape. Every refusal is a `RestoreError` whose
 * message the browser may see; the reason in detail is logged.
 */
async function readBackupForRestore(filename: string, passphrase: string | undefined): Promise<ParsedBackup> {
  if (!FILENAME_REGEX.test(filename)) {
    throw new RestoreError("Invalid backup filename");
  }
  if (!(await backupFileExists(filename))) {
    throw new RestoreError(BACKUP_NOT_FOUND_MESSAGE);
  }
  const encrypted = filename.endsWith(".enc");
  if (encrypted && !passphrase) {
    throw new RestoreError("This backup is encrypted — a passphrase is required to restore it");
  }

  const filepath = path.join(/* turbopackIgnore: true */ BACKUP_DIR, filename);
  const corrupt = (reason: string, cause?: unknown): RestoreError => {
    logger.warn("Backup", `Restore of ${filename} refused before any change: ${reason}`, {
      ...(cause !== undefined ? { error: String(cause) } : {}),
    });
    return new RestoreError(BACKUP_CORRUPT_MESSAGE, { cause });
  };

  // Free intermediate buffers as soon as each step is done to reduce peak memory.
  let raw: string;
  {
    let fileData: Buffer;
    try {
      fileData = await fs.readFile(/* turbopackIgnore: true */ filepath);
    } catch (error) {
      logger.warn("Backup", `Restore of ${filename}: the file could not be read`, { error: String(error) });
      throw new RestoreError("The backup file could not be read.", { cause: error });
    }
    if (encrypted) fileData = decryptBuffer(fileData, passphrase!);
    if (filename.endsWith(".gz") || encrypted) {
      try {
        raw = gunzipSync(fileData).toString("utf-8");
      } catch (error) {
        throw corrupt("it does not decompress", error);
      }
    } else {
      raw = fileData.toString("utf-8");
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw, reviver);
  } catch (error) {
    throw corrupt("it is not valid JSON", error);
  }
  raw = "";
  global.gc?.();

  if (!isPlainObject(parsed) || !isPlainObject(parsed.metadata) || !isPlainObject(parsed.data)) {
    throw new RestoreError("Invalid backup file structure");
  }
  const metadata = parsed.metadata as unknown as BackupMetadata;
  const data = parsed.data as Record<string, unknown>;

  if (!SUPPORTED_BACKUP_FORMATS.has(metadata.version)) {
    logger.warn("Backup", `Restore of ${filename} refused: backup format version ${String(metadata.version)}`);
    throw new RestoreError("This backup's format is not supported by this version of Librariarr.");
  }

  const declaredCounts = isPlainObject(metadata.tables) ? metadata.tables : {};
  for (const table of TABLE_ORDER) {
    const rows = data[table];
    // A table added to TABLE_ORDER after the backup was taken is absent.
    if (rows === undefined) continue;
    if (!Array.isArray(rows)) throw corrupt(`table ${table} is not a list of rows`);
    if (!rows.every(isPlainObject)) throw corrupt(`table ${table} holds a row that is not an object`);
    const declared = declaredCounts[table];
    if (typeof declared === "number" && declared !== rows.length) {
      throw corrupt(`table ${table} holds ${rows.length} rows, its metadata says ${declared}`);
    }
  }

  if (!Array.isArray(data.user) || data.user.length === 0) {
    logger.warn("Backup", `Restore of ${filename} refused: the backup holds no user`);
    throw new RestoreError("The backup holds no account — restoring it would leave no way to sign in.");
  }

  return { metadata, data: data as Record<string, unknown[]> };
}

/**
 * A rollback the database asks the client to retry: a deadlock (SQLSTATE
 * 40P01) or a serialization failure (40001), as Prisma reports them — P2034
 * for its own queries, the SQLSTATE in the message or `meta.code` of a raw
 * statement's P2010. Looks through `cause`, which the restore's own wrapping
 * errors keep.
 */
export function isTransientTransactionError(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    if (current instanceof Prisma.PrismaClientKnownRequestError) {
      if (current.code === "P2034") return true;
      const sqlState = (current.meta as { code?: unknown } | undefined)?.code;
      if (sqlState === "40P01" || sqlState === "40001") return true;
    }
    if (current instanceof Error) {
      // Prisma's raw-query text: "Code: `40P01`. Message: `deadlock detected`".
      if (/Code: `(40P01|40001)`|deadlock detected|could not serialize access/.test(current.message)) return true;
      current = (current as Error & { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return false;
}

interface RestoreTransactionOutcome {
  /** Tracearr-mapped servers whose archive walk the restore restarted. */
  tracearrRestarted: number;
  ratingsRequeued: number;
}

/**
 * Phase 2: replace every table's rows with the file's, in ONE transaction —
 * a failure anywhere (a refused row, a deadlock, the timeout, the process
 * dying) rolls the TRUNCATEs back with it. Leaves `backup` untouched, so a
 * retry can run it again.
 */
export interface RestoreOptions {
  /**
   * Restore only into a database with no account — the setup-time restore,
   * which needs no sign-in. Checked inside the transaction under a lock on
   * `User`, so an admin created after the route's own check (a setup
   * finishing, another setup-time restore) is never overwritten.
   */
  requireNoAccount?: boolean;
}

export const SETUP_ALREADY_COMPLETED_MESSAGE = "Setup already completed";

async function runRestoreTransaction(
  backup: ParsedBackup,
  onProgress: ((progress: RestoreProgress) => void) | undefined,
  options: RestoreOptions,
): Promise<RestoreTransactionOutcome> {
  const BATCH_SIZE = 100;
  const tableCount = TABLE_ORDER.length;
  let mediaRowsPredateRatings = false;

  return prisma.$transaction(async (tx) => {
    // First, before anything else: one restore at a time, across every
    // process and instance on this database. Held until commit or rollback.
    const [lock] = await tx.$queryRaw<Array<{ locked: boolean }>>`
      SELECT pg_try_advisory_xact_lock(${RESTORE_ADVISORY_LOCK_KEY}) AS locked`;
    if (lock?.locked !== true) {
      throw new RestoreError(RESTORE_IN_PROGRESS_MESSAGE);
    }

    if (options.requireNoAccount) {
      // Held to commit: no account can be created between this check and the TRUNCATE.
      await tx.$executeRawUnsafe(`LOCK TABLE "User" IN ACCESS EXCLUSIVE MODE`);
      if ((await tx.user.count()) > 0) {
        throw new RestoreError(SETUP_ALREADY_COMPLETED_MESSAGE);
      }
    }

    // The highest session version in use, read before the rows are dropped —
    // see `revokeRestoredSessions`.
    const sessionVersionInUse =
      (await tx.user.aggregate({ _max: { sessionVersion: true } }))._max.sessionVersion ?? 0;
    // The newest release-notes version already seen, likewise — see
    // `keepSeenReleaseNotes`.
    const seenVersionInUse = newestVersion(
      (await tx.appSettings.findMany({ select: { lastSeenVersion: true } })).map(
        (row) => row.lastSeenVersion,
      ),
    );

    // Truncate all tables in reverse dependency order
    onProgress?.({ phase: "truncate", message: "Clearing existing data..." });
    const reversedTables = [...TABLE_ORDER].reverse();
    for (const table of reversedTables) {
      try {
        await tx.$executeRawUnsafe(`TRUNCATE TABLE "${tableToDbName(table)}" CASCADE`);
      } catch (error) {
        // Never swallowed: a failed statement aborts the whole transaction, so
        // every later one fails with "current transaction is aborted" and the
        // restore would report a later table instead of this cause. The cause
        // is kept so a deadlock is recognised and retried.
        logger.error("Backup", `Failed to clear table ${table}`, { error: String(error) });
        throw new Error(`Failed to clear table ${table}: ${error instanceof Error ? error.message : String(error)}`, {
          cause: error,
        });
      }
    }

    // A rule set may point at a collection the file does not hold: every
    // backup taken before `collection` joined TABLE_ORDER is like that. Detach
    // those rule sets rather than fail the FK and with it the whole restore —
    // their rules and actions come back, the collection has to be re-picked.
    const restorableCollectionIds = new Set(
      (backup.data.collection ?? []).map((row) => (row as { id?: unknown }).id),
    );

    // Re-insert data in dependency order. The file's rows stay in `backup`
    // until the restore is over: a retry needs them again.
    for (let tableIdx = 0; tableIdx < TABLE_ORDER.length; tableIdx++) {
      const table = TABLE_ORDER[tableIdx];
      let rows = backup.data[table];
      if (!rows || rows.length === 0) continue;

      if (table === "ruleSet") {
        rows = detachMissingCollections(rows, restorableCollectionIds);
      }
      if (table === "user") {
        rows = revokeRestoredSessions(rows, sessionVersionInUse);
      }
      if (table === "appSettings") {
        rows = keepSeenReleaseNotes(rows, seenVersionInUse);
      }
      if (table === "mediaItem" && rowsPredateProviderRatings(rows)) {
        mediaRowsPredateRatings = true;
      }

      onProgress?.({
        phase: "restore",
        message: `Restoring ${table} (${rows.length} rows)...`,
        table,
        tableIndex: tableIdx,
        tableCount,
        rowsInserted: 0,
        totalRows: rows.length,
      });

      try {
        for (let i = 0; i < rows.length; i += BATCH_SIZE) {
          const batch = rows.slice(i, i + BATCH_SIZE);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          await (tx as any)[table].createMany({
            data: batch.map((row) => deserializeRow(row as Record<string, unknown>, table)),
            skipDuplicates: true,
          });

          const inserted = Math.min(i + BATCH_SIZE, rows.length);
          onProgress?.({
            phase: "restore",
            message: `Restoring ${table} (${inserted}/${rows.length})...`,
            table,
            tableIndex: tableIdx,
            tableCount,
            rowsInserted: inserted,
            totalRows: rows.length,
          });
        }
      } catch (error) {
        // Never the error's own message: see `describeRestoreInsertError`. The
        // cause is kept (never logged or sent) so a deadlock is retried.
        const message = `Failed to restore table ${table}: ${describeRestoreInsertError(error, table)}`;
        logger.error("Backup", message);
        throw new Error(message, { cause: error });
      }

      // Force GC after large tables to reclaim row arrays
      if (rows.length > 1000) global.gc?.();
    }

    // Before commit: the key tables hold exactly the file's rows (an insert
    // `skipDuplicates` dropped, or a cascade, would show here). Throwing rolls
    // the whole restore back.
    for (const table of VERIFIED_TABLES) {
      const expected = backup.data[table]?.length ?? 0;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const actual: number = await (tx as any)[table].count();
      if (actual !== expected) {
        throw new Error(`Restore verification failed: ${table} holds ${actual} row(s), the backup ${expected}`);
      }
    }

    // Every `MediaServer` row came back verbatim, Tracearr walk state included,
    // but its plays only if the file held them — and a config-only backup holds
    // none. A row saved part-way through the server's first archive walk then
    // carries a cursor deep in the archive over no rows: the next slice resumes
    // there and never reads the newer stretch again, and with no rows the
    // forward pass has nothing to catch up from. So a mapped server left with
    // no Tracearr plays walks again from the newest one. In this transaction,
    // not after it: a crash in between would strand that state for good, and a
    // backfill slice that read it in between and stored a page would leave the
    // server holding rows, and so never restarted.
    const tracearrRestarted = await restartTracearrBackfillWithoutPlays(tx);

    // Media rows from a backup taken before the per-provider ratings existed
    // come back with them empty and with their old `serverUpdatedAt`, which a
    // full sync reads as "unchanged" and never fetches again — the ratings
    // would stay empty for good. Queue them as the upgrade's migration did.
    // In this transaction, like the walk restart above.
    const ratingsRequeued = mediaRowsPredateRatings ? await requeueProviderRatings(tx) : 0;
    // Likewise media rows from before versions were stored (no `mediaVersion`
    // table in the file): queued so the next full sync stores their versions.
    if (backupPredatesMediaVersions(backup.data)) await requeueMediaVersions(tx);

    return { tracearrRestarted, ratingsRequeued };
  }, { timeout: 300000 }); // 5 min timeout for large restores
}

export interface RestoreResult {
  /**
   * Credentials the backup held encrypted under another install's key: every
   * other row and column was restored, these were left empty.
   */
  credentialsNotRestored: number;
}

/**
 * Restore a backup from the server's backup directory.
 *
 * Phase 1 reads and validates the whole file and changes nothing; phase 2
 * replaces every table in one transaction (see `runRestoreTransaction`),
 * retried whole when the database rolls it back for a deadlock. Any failure
 * before the commit leaves the database exactly as it was. Errors the browser
 * may read are `RestoreError`s (`restore-errors.ts`); any other error is
 * logged here and must be shown to a client only as the generic message.
 */
export async function restoreBackup(
  filename: string,
  passphrase?: string,
  onProgress?: (progress: RestoreProgress) => void,
  options: RestoreOptions = {},
): Promise<RestoreResult> {
  let committed = false;
  try {
    // Phase 1: read, decrypt, decompress, validate — nothing is touched yet.
    onProgress?.({ phase: "decrypt", message: "Reading and decompressing backup..." });
    const backup = await readBackupForRestore(filename, passphrase);

    logger.info("Backup", `Restoring from backup: ${filename}`);

    // Credentials a password-less backup keeps encrypted under its install's
    // key: opened here, once, so the transaction (and any retry of it) writes
    // them through the client like any others. One this install's key cannot
    // open is dropped rather than restored as a value nothing can decrypt.
    const droppedCredentials: string[] = [];
    for (const table of TABLE_ORDER) {
      const rows = backup.data[table];
      if (!rows || rows.length === 0 || !holdsCredentials(table)) continue;
      const opened = openBackupCredentials(table, rows);
      backup.data[table] = opened.rows;
      droppedCredentials.push(...opened.dropped);
    }

    // The restore replaces the log table too. Keep what it holds now in the log
    // archive first; a restore is a recovery tool, so failing to is logged and
    // does not stop it.
    // Reported in the "Restore completed" line: anything logged before the
    // truncate is itself replaced.
    let archivedLogs: string | null = null;
    let logArchiveError: string | null = null;
    try {
      archivedLogs = await archiveLogsBeforeRestore();
    } catch (error) {
      logArchiveError = String(error);
      logger.error("Backup", "Could not archive the log entries before the restore — they will be replaced", {
        error: logArchiveError,
      });
    }

    // Phase 2: one transaction, retried whole on a deadlock.
    let outcome: RestoreTransactionOutcome;
    for (let attempt = 1; ; attempt++) {
      try {
        // Every table is rewritten: one audit line for the restore below,
        // rather than one per restored row.
        outcome = await withAuditSuppressed("backup restore", () => runRestoreTransaction(backup, onProgress, options));
        break;
      } catch (error) {
        if (attempt >= MAX_RESTORE_ATTEMPTS || !isTransientTransactionError(error)) {
          // Rolled back: the log rows are still in the table, so the copy made
          // of them is redundant — and each further attempt would leave another.
          if (archivedLogs) await discardPreRestoreArchive(archivedLogs);
          throw error;
        }
        logger.warn(
          "Backup",
          `Restore transaction rolled back by a deadlock or serialization failure — retrying ` +
            `(attempt ${attempt + 1} of ${MAX_RESTORE_ATTEMPTS})`,
          { error: error instanceof Error ? error.message : String(error) },
        );
        onProgress?.({
          phase: "restore",
          message: `The database was busy — retrying the restore (attempt ${attempt + 1} of ${MAX_RESTORE_ATTEMPTS})...`,
        });
        await new Promise((resolve) => setTimeout(resolve, RESTORE_RETRY_DELAY_MS * attempt));
      }
    }
    committed = true;
    const { tracearrRestarted, ratingsRequeued } = outcome;
    const restoredRows = Object.fromEntries(
      Object.entries(backup.data).map(([table, rows]) => [table, Array.isArray(rows) ? rows.length : 0]),
    );
    await logAuditEvent(`Backup ${JSON.stringify(filename)} restored — every table replaced`, {
      operation: "restore",
      filename,
      configOnly: backup.metadata.configOnly ?? null,
      rows: restoredRows,
      ...(droppedCredentials.length > 0 ? { credentialsNotRestored: droppedCredentials.length } : {}),
    });

    if (droppedCredentials.length > 0) {
      logger.warn(
        "Backup",
        `${droppedCredentials.length} stored credential(s) in ${filename} were encrypted with another install's key ` +
          `and were not restored: ${summarizeDroppedCredentials(droppedCredentials)}. Enter them again in Settings.`,
      );
      // Said on its own: SSO stays on (a missing secret does not make it
      // unusable — `ssoUnusableReason`), so the login page keeps offering only
      // SSO, and a provider that requires the secret refuses the sign-in.
      const ssoOn = (backup.data.appSettings ?? []).some((row) => (row as { ssoEnabled?: unknown }).ssoEnabled === true);
      if (ssoOn && droppedCredentials.includes("AppSettings.oidcClientSecret")) {
        logger.warn(
          "Backup",
          "The restored settings have SSO turned on, but its OIDC client secret was one of the credentials not restored. " +
            "SSO is still the sign-in method, and an identity provider that requires the secret will refuse the sign-in " +
            "until it is entered again under Settings → Authentication. If SSO is the only way in, start with " +
            "SSO_DISABLE_OVERRIDE=true to sign in another way, or restore with the original encryption key.",
        );
      }
    }

    if (ratingsRequeued > 0) {
      logger.info(
        "Backup",
        `The backup predates per-provider ratings: queued ${ratingsRequeued} Plex movie(s) and episode(s) ` +
          `for the next full sync to read their IMDb, TMDB and Rotten Tomatoes scores`,
      );
    }

    if (tracearrRestarted > 0) {
      logger.info(
        "Backup",
        `Restarted the Tracearr history import of ${tracearrRestarted} media server(s) ` +
          `the restore left without Tracearr plays — the next walk starts from the newest play`,
      );
    }

    // A full backup from an earlier version brings its media rows back with the
    // keys of that version — a track's dedupKey without the album, say — and
    // the startup repair has already run in this process, so nothing else would
    // re-key them before the next restart. The same repair, now. It never
    // throws: whatever it cannot finish is resumed at the next start.
    onProgress?.({ phase: "restore", message: "Updating media keys..." });
    await runBackfillIfNeeded();

    // Restore TRUNCATEs every table in `TABLE_ORDER` — `MediaItem` and
    // `WatchHistory` included — and then re-inserts only what the file actually
    // holds. A config-only backup holds neither, so it empties both and refills
    // neither: the media comes back on the next sync, and so does the history —
    // native history is re-fetched, and a Tracearr server's archive walk was
    // restarted above.
    //
    // An empty `WatchHistory` reads as "nobody watched anything", so without this
    // the first detection run after a restore-plus-resync matches the WHOLE
    // library on any `watchedByUser` negative. Done outside the transaction: it
    // is a safety marker, not part of the restore's atomicity, and it is asked of
    // the rows rather than of the operation so it cannot miss a server.
    const marked = await invalidateServersWithoutWatchHistory();
    if (marked > 0) {
      logger.info(
        "Backup",
        `Marked ${marked} media server(s) as having no watch history yet — ` +
          `watchedByUser lifecycle rules are paused for them until a sync refills it`,
      );
    }

    // After commit: the restored account, settings and servers are there.
    // Never reported as a plain success when they are not.
    const missing: string[] = [];
    for (const table of VERIFIED_TABLES) {
      const expected = table === "user" ? 1 : Math.min(backup.data[table]?.length ?? 0, 1);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const actual: number = await (prisma as any)[table].count();
      if (actual < expected) missing.push(table);
    }
    if (missing.length > 0) {
      logger.error("Backup", `Restore from ${filename} committed, but verification found these tables empty: ${missing.join(", ")}`);
      throw new RestoreError(RESTORE_VERIFICATION_FAILED_MESSAGE, { committed: true });
    }

    onProgress?.({
      phase: "complete",
      message:
        droppedCredentials.length > 0
          ? `Restore completed — ${droppedCredentials.length} stored credential(s) need entering again`
          : "Restore completed",
    });
    logger.info(
      "Backup",
      `Restore completed from ${filename}` +
        (archivedLogs ? ` — the log entries from before it are in the log archive as ${archivedLogs}` : ""),
    );
    if (logArchiveError) {
      logger.warn("Backup", "The log entries from before the restore could not be archived and were replaced", {
        error: logArchiveError,
      });
    }
    return { credentialsNotRestored: droppedCredentials.length };
  } catch (error) {
    if (error instanceof RestoreError) throw error;
    if (committed) {
      logger.error("Backup", `Restore from ${filename} committed, but a step after it failed`, {
        error: error instanceof Error ? error.message : String(error),
      });
      throw new RestoreError(RESTORE_FOLLOW_UP_FAILED_MESSAGE, { committed: true, cause: error });
    }
    // The table-level failures logged their own safe description; this records
    // that the whole restore was rolled back. The message of an insert failure
    // is already the safe description (see `describeRestoreInsertError`).
    logger.error("Backup", `Restore from ${filename} failed and was rolled back — the database was not changed`, {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

export async function listBackups(): Promise<BackupInfo[]> {
  await ensureBackupDir();

  let files: string[];
  try {
    files = await fs.readdir(/* turbopackIgnore: true */ BACKUP_DIR);
  } catch {
    return [];
  }

  const backupFiles = files.filter((f) => FILENAME_REGEX.test(f) && !f.endsWith(".meta.json"));

  const backups = await Promise.all(
    backupFiles.map(async (file): Promise<BackupInfo | null> => {
      try {
        const filepath = path.join(/* turbopackIgnore: true */ BACKUP_DIR, file);
        const metaPath = filepath + ".meta.json";

        const stat = await fs.stat(/* turbopackIgnore: true */ filepath);

        // Try sidecar metadata file first (instant)
        try {
          const metaRaw = await fs.readFile(metaPath, "utf-8");
          const meta = JSON.parse(metaRaw) as BackupSidecar;
          return {
            filename: file,
            createdAt: meta.createdAt,
            size: stat.size,
            tables: meta.tables,
            encrypted: meta.encrypted ?? file.endsWith(".enc"),
            configOnly: meta.configOnly,
            ...credentialInfo(meta),
          };
        } catch {
          // No sidecar — fall back to reading the full backup (legacy)
        }

        const encrypted = file.endsWith(".enc");

        // Encrypted files can't be read without the passphrase — return basic info from stat
        if (encrypted) {
          return { filename: file, createdAt: stat.mtime.toISOString(), size: stat.size, tables: {}, encrypted, configOnly: undefined };
        }

        let raw: string;
        if (file.endsWith(".gz")) {
          const compressed = await fs.readFile(/* turbopackIgnore: true */ filepath);
          raw = gunzipSync(compressed).toString("utf-8");
        } else {
          raw = await fs.readFile(/* turbopackIgnore: true */ filepath, "utf-8");
        }
        const parsed = JSON.parse(raw) as { metadata: BackupMetadata };

        const createdAt = parsed.metadata?.createdAt ?? stat.mtime.toISOString();
        const tables = parsed.metadata?.tables ?? {};

        const configOnly = parsed.metadata?.configOnly;
        const credentials = {
          ...(parsed.metadata?.credentialsEncrypted === true
            ? { credentialsEncrypted: true, credentialKeyId: parsed.metadata.credentialKeyId ?? null }
            : {}),
        };

        // Write sidecar so future listings are fast
        const sidecar: BackupSidecar = { createdAt, tables, encrypted, configOnly, ...credentials };
        await fs.writeFile(metaPath, JSON.stringify(sidecar), { mode: 0o600 }).catch(() => {});

        return { filename: file, createdAt, size: stat.size, tables, encrypted, configOnly, ...credentialInfo(credentials) };
      } catch {
        return null;
      }
    }),
  );

  return backups
    .filter((b): b is BackupInfo => b !== null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function deleteBackup(filename: string): Promise<boolean> {
  if (!FILENAME_REGEX.test(filename)) {
    throw new Error("Invalid backup filename");
  }

  const filepath = path.join(/* turbopackIgnore: true */ BACKUP_DIR, filename);
  try {
    await fs.unlink(filepath);
    // Also remove sidecar metadata file
    await fs.unlink(filepath + ".meta.json").catch(() => {});
    return true;
  } catch {
    return false;
  }
}

export async function pruneBackups(retentionCount: number): Promise<number> {
  const backups = await listBackups();

  if (backups.length <= retentionCount) return 0;

  const toDelete = backups.slice(retentionCount);
  let deleted = 0;
  for (const backup of toDelete) {
    if (await deleteBackup(backup.filename)) {
      deleted++;
    }
  }

  if (deleted > 0) {
    logger.info("Backup", `Pruned ${deleted} old backup(s), keeping ${retentionCount}`);
  }

  return deleted;
}

export function getBackupFilePath(filename: string): string | null {
  if (!FILENAME_REGEX.test(filename)) return null;
  return path.join(/* turbopackIgnore: true */ BACKUP_DIR, filename);
}

// Map a Prisma delegate name to its PostgreSQL table: the model name, which is
// the delegate with its first letter upper-cased (no model uses @@map). Derived
// rather than listed, because a name missing from a hand-kept list falls through
// unchanged, and a TRUNCATE of a table that does not exist aborts the restore's
// whole transaction — every statement after it fails.
function tableToDbName(table: string): string {
  return table.charAt(0).toUpperCase() + table.slice(1);
}

// Per-table rename map for legacy field names from older schema versions.
// Keys are the legacy column name in the backup file, values are the current
// model field name. Without this, restores of pre-rename backups would crash
// on `createMany` with "Unknown argument" errors.
const LEGACY_FIELD_RENAMES: Record<string, Record<string, string>> = {
  ruleSet: { searchAfterDelete: "searchAfterAction" },
  lifecycleAction: { searchAfterDelete: "searchAfterAction" },
};

/**
 * Field names the CURRENT schema has for a table, from Prisma's generated
 * per-model scalar-field enums. Generated, so it cannot drift from the schema.
 */
function knownFieldsFor(table: string): Set<string> | null {
  const cached = knownFieldCache.get(table);
  if (cached !== undefined) return cached;
  const enumName = `${table.charAt(0).toUpperCase()}${table.slice(1)}ScalarFieldEnum`;
  const fieldEnum = (Prisma as unknown as Record<string, Record<string, string> | undefined>)[enumName];
  const fields = fieldEnum ? new Set(Object.keys(fieldEnum)) : null;
  knownFieldCache.set(table, fields);
  return fields;
}
const knownFieldCache = new Map<string, Set<string> | null>();

/**
 * What a failed restore insert may say about itself, in the log and in the
 * restore's NDJSON. Never the error's message: a Prisma validation error
 * renders the whole `createMany` argument — up to a batch of rows, every
 * column, so the Plex token, password hash, OIDC client secret and Discord
 * webhook among them — and `sanitizeErrorDetail` strips none of it; a
 * database error can quote a value too. What it does say: the error's class,
 * its Prisma code, and the names its last line quotes in backticks that are
 * this table's own columns, or constraints named from them (`User_pkey`,
 * `AppSettings_userId_fkey`) — checked against the schema, so a value from a
 * row can never pass for one.
 */
function describeRestoreInsertError(error: unknown, table: string): string {
  const errorClass = error instanceof Error && /^\w{1,64}$/.test(error.name) ? error.name : "UnknownError";
  const code =
    error instanceof Prisma.PrismaClientKnownRequestError && /^P\d{4}$/.test(error.code) ? error.code : null;

  const columns = knownFieldsFor(table) ?? new Set<string>();
  const dbName = tableToDbName(table);
  const isSchemaName = (name: string) => {
    if (columns.has(name)) return true;
    const constraint = name.match(/^([A-Za-z0-9]+)_(?:(.+)_)?(pkey|fkey|key)$/);
    if (!constraint || constraint[1] !== dbName) return false;
    const parts = constraint[2]?.split("_") ?? [];
    return constraint[3] === "pkey" ? parts.length === 0 : parts.length > 0 && parts.every((part) => columns.has(part));
  };
  const lastLine = (error instanceof Error ? error.message : "").trimEnd().split("\n").pop() ?? "";
  const names = [...new Set([...lastLine.matchAll(/`(\w{1,64})`/g)].map((match) => match[1]))]
    .filter(isSchemaName)
    .slice(0, 5);

  const what =
    error instanceof Prisma.PrismaClientValidationError
      ? "a row in the backup does not match the current schema"
      : error instanceof Prisma.PrismaClientKnownRequestError
        ? "the database refused a row"
        : "the insert failed";
  const detail = [code ? `${errorClass} ${code}` : errorClass, ...names.map((name) => `\`${name}\``)].join(", ");
  return `${what} (${detail})`;
}

/** Columns already reported as dropped, so one restore logs each table once. */
const droppedFieldsReported = new Set<string>();

function detachMissingCollections(rows: unknown[], collectionIds: Set<unknown>): unknown[] {
  let detached = 0;
  const result = rows.map((row) => {
    const r = row as Record<string, unknown>;
    if (r.collectionId == null || collectionIds.has(r.collectionId)) return row;
    detached++;
    return { ...r, collectionId: null };
  });
  if (detached > 0) {
    logger.warn(
      "Backup",
      `Restore: ${detached} rule set(s) pointed at a collection this backup does not contain — detached; reassign their collection in the rule editor`,
    );
  }
  return result;
}

/**
 * Give every restored user a session version above both the one in the file
 * and the highest in use before the restore, which signs out every session.
 *
 * Revoking a session is bumping `User.sessionVersion` (logout, a password
 * change): `getSession()` refuses a cookie sealed with any other version. The
 * file holds the version as it was when the backup was taken, so restoring it
 * verbatim would move the version BACK, and every cookie sealed at that value —
 * one stolen before the backup and revoked since included — would be honoured
 * again for the rest of its 30 days. Same reasoning as leaving `apiKey` out of
 * backups: a restore must not undo a revocation. The restore route signs the
 * browser that ran it out as well.
 */
function revokeRestoredSessions(rows: unknown[], versionInUse: number): unknown[] {
  const floor = sessionVersionFloor();
  return rows.map((row) => {
    const r = row as Record<string, unknown>;
    const restored = typeof r.sessionVersion === "number" ? r.sessionVersion : 0;
    return { ...r, sessionVersion: Math.max(restored, versionInUse, floor) + 1 };
  });
}

/**
 * Keep the "What's new" dialog closed for every release already seen. The
 * file holds `AppSettings.lastSeenVersion` as it was when the backup was taken
 * (null in any backup from before the column), so restoring it verbatim
 * would reopen the dialog for releases the admin has already read.
 */
export function keepSeenReleaseNotes(rows: unknown[], versionInUse: string | null): unknown[] {
  if (versionInUse === null) return rows;
  return rows.map((row) => {
    const r = row as Record<string, unknown>;
    const restored = typeof r.lastSeenVersion === "string" ? r.lastSeenVersion : null;
    return { ...r, lastSeenVersion: newestVersion([restored, versionInUse]) };
  });
}

/** The highest of some version numbers, ignoring nulls; null when there are none. */
function newestVersion(versions: (string | null)[]): string | null {
  let newest: string | null = null;
  for (const version of versions) {
    if (version !== null && (newest === null || compareSemver(version, newest) > 0)) newest = version;
  }
  return newest;
}

const SESSION_VERSION_EPOCH_MS = Date.UTC(2024, 0, 1);

/**
 * A session version no cookie issued before now can carry. The version in use
 * is unknown when the restore runs from the setup screen — no user row is left
 * (after `reset-auth delete-user`, or a lost database volume beside a kept
 * session secret) — so a cookie sealed at a version issued after the backup
 * was taken, and revoked since, would come back. Versions grow by one per sign-out
 * or password change, and every restore lands on at least this many seconds
 * since 2024, so nothing issued earlier reaches it; it stays inside the
 * column's 32-bit Int until 2092.
 */
function sessionVersionFloor(now = Date.now()): number {
  return Math.floor((now - SESSION_VERSION_EPOCH_MS) / 1000);
}

// Migrate legacy field names and drop removed columns so older backups still
// restore cleanly.
//
// Values are passed on as the file holds them — a Date is the ISO string
// JSON.stringify wrote — and never turned back into a Date by their shape.
// Prisma's DateTime input takes that string (`Date | string` in the generated
// types) and only a DateTime field reads it as a date, so the field's own type
// decides. Converting every string that looks like a timestamp would turn a
// String column's value into a Date whenever the whole value is one — a title,
// a rule set name, a log message such as "2024-01-01T00:00:00Z" — and Prisma
// refuses such a batch ("Expected String, provided DateTime"), so the backup
// could not be restored at all.
function deserializeRow(row: Record<string, unknown>, table?: string): Record<string, unknown> {
  const renames = table ? LEGACY_FIELD_RENAMES[table] : undefined;
  // Drop columns the current schema no longer has. Prisma validates createMany
  // arguments client-side, so a single unknown key rejects the whole batch and
  // aborts the restore — a backup taken before a column was dropped would be
  // permanently unrestorable. Renames above handle fields that moved; this
  // handles fields that went away entirely.
  const known = table ? knownFieldsFor(table) : null;
  const result: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(row)) {
    const mappedKey = renames?.[key] ?? key;
    if (known && !known.has(mappedKey)) {
      dropped.push(mappedKey);
      continue;
    }
    result[mappedKey] = value;
  }
  if (dropped.length > 0 && table && !droppedFieldsReported.has(table)) {
    droppedFieldsReported.add(table);
    logger.info(
      "Backup",
      `Restore: ignoring ${dropped.length} column(s) on "${table}" that this schema no longer has: ${dropped.join(", ")}`,
    );
  }
  return result;
}
