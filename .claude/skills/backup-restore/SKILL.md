---
name: backup-restore
description: Backup and restore — createBackup/restoreBackup, BACKUP_TABLE_ORDER, what config-only skips, encryption, session revocation on restore, and which routes need a recent sign-in. Use when changing backups, restore, or adding a Prisma model.
---

# Backup & Restore

`src/lib/backup/backup-service.ts`:

- `createBackup(passphrase?, configOnly=true)` exports tables in FK order (`BACKUP_TABLE_ORDER`), gzips, optionally encrypts the whole file with the passphrase (AES-256-GCM; `.json.gz.enc`, else `.json.gz`). A table that cannot be read fails the backup (no file, no prune). The backup file is mode `0600` (`tests/integration/backup/file-permissions.test.ts`), with sidecar `.meta.json` (incl. `configOnly`) so `listBackups()` needn't decompress. `getBackupPassphrase()` returns the saved password, which the POST and the scheduled task both use.
- **Stored credentials in a backup** (`src/lib/backup/backup-credentials.ts`; the columns of `ENCRYPTED_FIELDS`/`ENCRYPTED_JSON_KEYS`, `src/lib/secrets/`, `auth-security` skill). The tables are read through the app's client, which decrypts them.
  - **With a passphrase** the file holds the credentials themselves, encrypted whole: it restores under any `ENCRYPTION_KEY`.
  - **Without one** `createBackup` encrypts them again under the install's key (`sealBackupCredentials`) and records `credentialsEncrypted` and `credentialKeyId` (`readableKeyId`, an HMAC of a constant) in the metadata and sidecar; everything else stays readable.
    - That file is format **version 2** (`BACKUP_FORMAT_KEY_ENCRYPTED_CREDENTIALS`), so a release from before it refuses the file instead of restoring `enc:v1:…` as the credentials.
    - Every other backup stays version 1, and restore accepts both.
  - With neither a passphrase nor a key (`encryptionKeyId()` null) they are written in the clear and `createBackup` logs the one WARN (`UNENCRYPTED and contains plaintext credentials`); the route and the scheduled task do not warn themselves.
  - A credential the key cannot read fails the backup (`tests/integration/secrets/backup-roundtrip.test.ts`, `tests/unit/backup/backup-credentials.test.ts`).
  - **Restore** opens them once, before the transaction (`openBackupCredentials`, so a retry writes the same rows), and the client encrypts them under the key in use.
    - One this install's key cannot open is **dropped** — NULL where the column is nullable, `''` otherwise (`clearedSecretValue`) — never written as it is, and without raising the unreadable status (`openForeignSecret`).
    - `restoreBackup` returns `{ credentialsNotRestored }`, logs a WARN naming them, and puts the count in the audit line and the `complete` event (the field is sent only when above 0).
    - It logs a second WARN when SSO is on in the file and its OIDC client secret was dropped: SSO stays the sign-in method — a missing secret does not make it unusable — so a provider that requires it refuses the sign-in until it is entered again; `SSO_DISABLE_OVERRIDE` is the way in.
  - `listBackups` returns `credentialsEncrypted` and `credentialsRestorable` (the recorded key id equals this install's) so the settings list, the restore dialog and the setup-time restore warn before a restore; `GET /api/backup` adds `credentialsEncryptedWithoutPassword` for the panel's wording.
- **Every table must appear in `BACKUP_TABLE_ORDER` or `BACKUP_EXCLUDED_TABLES`** — restore truncates `"User" CASCADE`, so an omitted table is destroyed and never restored.
  - `tests/unit/backup/table-order.test.ts` pins the list and `BACKUP_EXCLUDED_TABLES` to Prisma's `ModelName`, so a new model must be placed on purpose.
  - `tableToDbName` derives table names from delegate names (no model uses `@@map`).
  - `KnownSignInAddress` is excluded too (the login limiter's remembered addresses: this deployment's network, no reference to `User`, so a restore leaves it alone).
  - **`ApiKey` is deliberately excluded**: a backup never carries key material and a restore revokes every key (`tests/integration/backup/api-keys-excluded.test.ts`).
- Config-only (default) skips `mediaItem`, `mediaItemExternalId`, `mediaStream`, `mediaItemVersion`, the people tables (`person`, `personSource`, `mediaItemCredit`, `seriesCast`, `seriesCredit`; a rule naming a person keeps working after the re-sync, since it stores identity keys — `rule-engine` skill, "People criteria"), `originalAddedAt`, `syncJob`, `ruleMatch`, `lifecycleAction`, `lifecycleException`, `watchHistory`, `logEntry`; full backup (`configOnly=false`, "Include media data") includes all.
- **A restore archives the log rows it replaces**: before truncating, `archiveLogsBeforeRestore` (`src/lib/logs/archive.ts`) streams every `LogEntry` row, a page (`PRE_RESTORE_PAGE_SIZE`) at a time and never held whole, to `LOG_ARCHIVE_DIR` as `logs-<date>-pre-restore-<ms>.tar.gz` (0600, pruned with the daily archives), and the "Restore completed" line names it; a failed archive is logged and does not stop the restore, and a restore that fails removes the archive it made (`discardPreRestoreArchive`: the transaction rolled back, the rows are still in the table) (`tests/integration/backup/restore-archives-logs.test.ts`).
- `restoreBackup(filename, passphrase?, onProgress?)` runs in two phases.
  - **Phase 1 touches nothing**: `readBackupForRestore` checks the file is in the backup directory's listing (`backupFileExists`), decrypts, decompresses, parses, and refuses a wrong `metadata.version`, a table that is not an array of objects, rows that disagree with `metadata.tables`, or a file with no `user` row.
  - **Phase 2** (`runRestoreTransaction`) is one transaction, streaming NDJSON progress:
    - it takes `pg_try_advisory_xact_lock(RESTORE_ADVISORY_LOCK_KEY)` as its first statement (`src/lib/backup/restore-lock.ts`; refused → `RESTORE_IN_PROGRESS_MESSAGE`);
    - it truncates in reverse FK order and re-inserts in batches of 100; a failing TRUNCATE throws naming its table;
    - before commit it checks that `user`, `appSettings` and `mediaServer` hold exactly the file's rows.
  - Phase 2 leaves the parsed file untouched, so a rollback by a deadlock/serialization failure (`isTransientTransactionError`: P2034, SQLSTATE 40P01/40001, through `cause`) is retried whole, `MAX_RESTORE_ATTEMPTS` (3) in all.
  - After commit it checks those tables are not empty (`RESTORE_VERIFICATION_FAILED_MESSAGE`, never a plain "complete").
- **Only a `RestoreError` message reaches a browser** (`src/lib/backup/restore-errors.ts`, `publicRestoreMessage`): every other failure streams `RESTORE_FAILED_UNCHANGED_MESSAGE` and is logged by `restoreBackup`; a failure after commit is a `RestoreError` with `committed: true` (the signed-in route then still drops the caches). Never stream an error's own text — it carries Prisma calls, SQLSTATEs and table names (`tests/integration/backup/restore-safety.test.ts`).
- **One restore at a time**: both restore routes answer 400 for a filename `backupFileExists` does not list, then take the restore lease before opening the stream — 409 with `RESTORE_IN_PROGRESS_MESSAGE` — and release it when the stream ends.
  - The lease is `tryAcquireRestoreLease`: the in-process lock, pinned to `globalThis`, plus a session-level `pg_try_advisory_lock(RESTORE_LEASE_LOCK_KEY)` on a `pg.Client` of its own.
  - The lease covers the whole restore (file reading, retries) across instances; the transaction's own lock uses a different key, or the lease's connection would refuse the restore it covers.
- **A failing insert never logs or throws the error's message** (a Prisma validation error renders the whole batch, credentials included): `describeRestoreInsertError` gives the table, the error class and Prisma code, and only backticked names that are the table's columns or constraints built from them (`tests/integration/backup/restore-insert-failure.test.ts`).
- **A restore never undoes a session revocation**: every restored user gets `sessionVersion = max(file's, in-use, seconds since 2024) + 1` (`revokeRestoredSessions`, `sessionVersionFloor`; `tests/integration/backup/restore-revokes-sessions.test.ts`).
- What a restore writes and repairs:
  - Values go to Prisma as the file holds them (`restore-string-values.test.ts`).
  - `deserializeRow` drops columns the schema no longer has (via Prisma's `ScalarFieldEnum`).
  - A rule set referencing a collection the file lacks is detached.
  - Restore invalidates watch-history evidence (see the `lifecycle` skill).
  - Restore restarts the Tracearr archive walk of every mapped server it leaves holding no TRACEARR rows (`restartTracearrBackfillWithoutPlays`, in the restore's transaction; `tests/integration/backup/restore-tracearr-walk.test.ts`). A server whose restored history holds Tracearr rows keeps its state.
  - After its transaction the restore runs the startup key repair, `runBackfillIfNeeded()` (`src/lib/dedup/recompute-canonical.ts`; never throws), since a full file from an earlier version brings back keys of that version — a legacy `music:` track key, a missing `seriesKey` or `dedupKey` (`tests/integration/backup/restore-legacy-track-keys.test.ts`).
- **Download and restore need a recent sign-in**, and so does `PUT /api/settings/backup-encryption-password`, which chooses how every backup is encrypted (see the `auth-security` skill); creating one (`POST /api/backup`: `includeMediaData` only — a request that names a `passphrase` is refused with 400, never ignored), listing, deleting, scheduled backups and the setup-time `list-setup`/`restore-setup` routes (`SETUP_BUCKET` rate limit) do not. `GET /api/backup/[filename]` sends `Cache-Control: no-store` (`tests/integration/backup/backup.test.ts`).
- Persistent paths are under `/config`: backups `/config/backups`, image cache `/config/cache/images`, log archive `/config/logs` (`BACKUP_DIR`, `IMAGE_CACHE_DIR`, `LOG_ARCHIVE_DIR` override).
