/**
 * Preserving an item's original date added across file replacements.
 *
 * A media server ties an item's date added to its file: when Sonarr/Radarr
 * (or anyone) replaces the file with a better or worse copy, the server stamps
 * the item with the time it scanned the new file, or removes the item and
 * creates a new one under a new rating key. The item then shows in the
 * server's "Recently Added" and its `MediaItem.addedAt` restarts, so a
 * "Date Added more than N days ago" rule stops matching it.
 *
 * With `AppSettings.preserveOriginalAddedAt` on, the sync keeps the EARLIEST
 * date added it has seen for each item instead. An item is its library's
 * `dedupKey` (which survives a file replacement):
 *  - the same rating key keeps the earlier of its stored and reported dates
 *    (`resolvePreservedAddedAt`);
 *  - a new rating key inherits a date from the `OriginalAddedAt` ledger only
 *    when no other item of the library holds its key — two items present at
 *    once (Plex editions, two versions of a track) are separate items and
 *    never lend each other a date;
 *  - when an item is removed while exactly one other item with its key, added
 *    within the carry-over window, remains, that one is its replacement and
 *    takes its date (`transferAddedAtFromRemoved`) — the full sync stores a
 *    replacement before it purges the old row;
 *  - the ledger is written from every upserted row (`recordAddedAt`), from
 *    every library a full sync finishes (`refreshLibraryAddedAt`) and from the
 *    rows the incremental sync deletes (`rememberRemovedItems`). A ledger date
 *    applies only while its item was seen within `ADDED_AT_CARRY_OVER_DAYS`;
 *  - media a lifecycle action deleted on purpose is tombstoned
 *    (`forgetAddedAt`, `forgottenAt`): no date from before the deletion is
 *    carried over again, so media added again later counts as new;
 *  - a fallback key unrelated items share (an episode with no episode
 *    number, a track with no artist or album, an item with no ids and no
 *    year) keeps only its own date (`isPreservableKey`).
 *
 * With `AppSettings.restorePlexAddedAt` also on, a Plex item whose reported
 * date added is later than the preserved one is set back to it and locked
 * (`restoreServerAddedAt`), which removes it from Plex's "Recently Added". The
 * full sync compares every listed item, so a write that failed, or a date
 * preserved before restoring was turned on, is corrected at the next full
 * sync (`reconcileListedAddedAt`). With preservation off, the same comparison
 * puts the server's date back on any row that still holds a preserved one.
 */
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { settleWithConcurrency } from "@/lib/concurrency";
import { markSelfWrites } from "@/lib/media-server/realtime/self-writes";
import type { MediaServerClient } from "@/lib/media-server/client";

/** How long after an item was last seen its date still applies to a replacement. */
export const ADDED_AT_CARRY_OVER_DAYS = 7;

/**
 * A server-reported date added this much later than the preserved one is a
 * reset worth correcting. Plex stores whole seconds; the slack keeps a
 * rounding difference from causing a write.
 */
export const ADDED_AT_RESTORE_TOLERANCE_MS = 60_000;

/** Concurrent `setAddedAt` writes per batch. */
const RESTORE_CONCURRENCY = 4;


export interface AddedAtSettings {
  /** Keep the earliest date added (`AppSettings.preserveOriginalAddedAt`). */
  preserve: boolean;
  /** Write the preserved date back to Plex (`AppSettings.restorePlexAddedAt`); only with `preserve`. */
  restoreServer: boolean;
}

export const ADDED_AT_DISABLED: AddedAtSettings = { preserve: false, restoreServer: false };

/** A stored item whose server reports a later date added than the preserved one. */
export interface AddedAtCorrection {
  ratingKey: string;
  addedAt: Date;
}

/**
 * Per-sync-run state of the write-back: a server that refuses the edit
 * outright (401/403: a token that may not edit the library) is not asked
 * again for the rest of the run.
 */
export interface RestoreState {
  refused: boolean;
}

export function newRestoreState(): RestoreState {
  return { refused: false };
}

export function carryOverCutoff(now: Date): Date {
  return new Date(now.getTime() - ADDED_AT_CARRY_OVER_DAYS * 24 * 60 * 60 * 1000);
}

/**
 * Whether a `dedupKey` names one item, so a date may follow it to another row.
 * `computeDedupKey` falls back to keys unrelated items share: an episode with
 * no episode number (`series:<show>:s<n>e0`), a track with no artist or album
 * (`unknown`), a movie or other item with no ids and no year (a trailing `:`),
 * and the legacy album-less track keys (`music:`). Those keep only their own
 * date. `preservableKeySql` is the SQL twin.
 */
export function isPreservableKey(key: string | null | undefined): key is string {
  if (!key) return false;
  if (key.startsWith("series:") && /:s\d+e0$/.test(key)) return false;
  if (key.startsWith("track:") && (key.startsWith("track:unknown:") || key.slice("track:".length).includes(":unknown:"))) return false;
  if (key.startsWith("music:")) return false;
  if ((key.startsWith("movie:title:") || key.startsWith("title:")) && key.endsWith(":")) return false;
  return true;
}

export function preservableKeySql(column: string): string {
  return `(${column} IS NOT NULL
    AND NOT (${column} LIKE 'series:%' AND ${column} ~ ':s[0-9]+e0$')
    AND ${column} NOT LIKE 'track:unknown:%' AND ${column} NOT LIKE 'track:%:unknown:%'
    AND ${column} NOT LIKE 'music:%'
    AND NOT ((${column} LIKE 'movie:title:%' OR ${column} LIKE 'title:%') AND ${column} LIKE '%:'))`;
}

/** The two switches for the (single) admin who owns `userId`'s servers. */
export async function loadAddedAtSettings(userId: string): Promise<AddedAtSettings> {
  const settings = await prisma.appSettings.findUnique({
    where: { userId },
    select: { preserveOriginalAddedAt: true, restorePlexAddedAt: true },
  });
  const preserve = settings?.preserveOriginalAddedAt ?? false;
  return { preserve, restoreServer: preserve && (settings?.restorePlexAddedAt ?? false) };
}

/**
 * The date added each incoming row should be written with: the earliest of
 * its own reported date, the date stored for the same rating key (unless that
 * copy was deleted on purpose) and — when no other item of the library holds
 * its key — a ledger date seen within the carry-over window.
 */
export async function resolvePreservedAddedAt(
  libraryId: string,
  rows: Array<{ ratingKey: string; dedupKey: string | null; addedAt: Date | null }>,
  now: Date,
): Promise<Array<Date | null>> {
  if (rows.length === 0) return [];
  const ratingKeys = rows.map((r) => r.ratingKey);
  // A key on two rows of the batch is two items present at once: neither may
  // take a ledger date (the NOT EXISTS below only sees rows outside the batch).
  const keyCounts = new Map<string, number>();
  for (const r of rows) if (isPreservableKey(r.dedupKey)) keyCounts.set(r.dedupKey, (keyCounts.get(r.dedupKey) ?? 0) + 1);
  const keys = [...keyCounts].filter(([, n]) => n === 1).map(([k]) => k);

  const [stored, ledger] = await Promise.all([
    prisma.$queryRawUnsafe<Array<{ ratingKey: string; addedAt: Date }>>(
      `SELECT mi."ratingKey", mi."addedAt" FROM "MediaItem" mi
         LEFT JOIN "OriginalAddedAt" o ON o."libraryId" = mi."libraryId" AND o."dedupKey" = mi."dedupKey"
        WHERE mi."libraryId" = $1 AND mi."ratingKey" = ANY($2::text[]) AND mi."addedAt" IS NOT NULL
          AND (o."forgottenAt" IS NULL OR mi."addedAt" >= o."forgottenAt")`,
      libraryId, ratingKeys,
    ),
    keys.length === 0
      ? Promise.resolve([] as Array<{ dedupKey: string; addedAt: Date }>)
      : prisma.$queryRawUnsafe<Array<{ dedupKey: string; addedAt: Date }>>(
          `SELECT o."dedupKey", o."addedAt" FROM "OriginalAddedAt" o
            WHERE o."libraryId" = $1 AND o."dedupKey" = ANY($2::text[]) AND o."lastSeenAt" >= $3
              AND (o."forgottenAt" IS NULL OR o."addedAt" > o."forgottenAt")
              AND NOT EXISTS (
                SELECT 1 FROM "MediaItem" mi
                 WHERE mi."libraryId" = o."libraryId" AND mi."dedupKey" = o."dedupKey"
                   AND NOT (mi."ratingKey" = ANY($4::text[])))`,
          libraryId, keys, carryOverCutoff(now), ratingKeys,
        ),
  ]);

  const storedByRatingKey = new Map(stored.map((s) => [s.ratingKey, new Date(s.addedAt)]));
  const ledgerByKey = new Map(ledger.map((l) => [l.dedupKey, new Date(l.addedAt)]));

  return rows.map((r) => {
    let earliest = r.addedAt;
    for (const candidate of [
      storedByRatingKey.get(r.ratingKey),
      isPreservableKey(r.dedupKey) ? ledgerByKey.get(r.dedupKey) : undefined,
    ]) {
      if (candidate && (!earliest || candidate < earliest)) earliest = candidate;
    }
    return earliest;
  });
}

// Merging a date into the ledger row of its key. `$CUTOFF` is the carry-over
// cutoff. In order:
//  - a tombstoned key ignores any date from before its deletion (the copy that
//    was deleted on purpose, still listed until the server drops it);
//  - the first date after the deletion replaces the tombstone's placeholder;
//  - a row seen within the window keeps the earlier date;
//  - a row past the window described media that was gone: replaced.
const LEDGER_CONFLICT = `ON CONFLICT ("libraryId","dedupKey") DO UPDATE SET
  "addedAt" = CASE
    WHEN "OriginalAddedAt"."forgottenAt" IS NOT NULL AND EXCLUDED."addedAt" < "OriginalAddedAt"."forgottenAt" THEN "OriginalAddedAt"."addedAt"
    WHEN "OriginalAddedAt"."forgottenAt" IS NOT NULL AND "OriginalAddedAt"."addedAt" <= "OriginalAddedAt"."forgottenAt" THEN EXCLUDED."addedAt"
    WHEN "OriginalAddedAt"."lastSeenAt" >= $CUTOFF THEN LEAST("OriginalAddedAt"."addedAt", EXCLUDED."addedAt")
    ELSE EXCLUDED."addedAt" END,
  "lastSeenAt" = CASE
    WHEN "OriginalAddedAt"."forgottenAt" IS NOT NULL AND EXCLUDED."addedAt" < "OriginalAddedAt"."forgottenAt" THEN "OriginalAddedAt"."lastSeenAt"
    ELSE GREATEST("OriginalAddedAt"."lastSeenAt", EXCLUDED."lastSeenAt") END`;

function ledgerConflict(cutoffParam: number): string {
  return LEDGER_CONFLICT.replaceAll("$CUTOFF", `$${cutoffParam}`);
}

/** Record the dates just written for a batch of one library's rows. */
export async function recordAddedAt(
  libraryId: string,
  rows: Array<{ dedupKey: string | null; addedAt: Date | null }>,
  now: Date,
): Promise<void> {
  // One row per key: a single INSERT … ON CONFLICT may not touch a row twice.
  const byKey = new Map<string, Date>();
  for (const r of rows) {
    if (!isPreservableKey(r.dedupKey) || !r.addedAt) continue;
    const at = new Date(r.addedAt);
    const known = byKey.get(r.dedupKey);
    if (!known || at < known) byKey.set(r.dedupKey, at);
  }
  if (byKey.size === 0) return;

  const params: unknown[] = [libraryId, now, carryOverCutoff(now)];
  const values: string[] = [];
  for (const [dedupKey, addedAt] of byKey) {
    const base = params.length;
    params.push(randomUUID(), dedupKey, addedAt);
    values.push(`($${base + 1},$1,$${base + 2},$${base + 3},$2)`);
  }
  await prisma.$executeRawUnsafe(
    `INSERT INTO "OriginalAddedAt" ("id","libraryId","dedupKey","addedAt","lastSeenAt") VALUES ${values.join(",")} ` +
      ledgerConflict(3),
    ...params,
  );
}

/**
 * After a full sync has listed a library (before its stale purge): record
 * every item it holds and drop ledger rows past the carry-over window whose
 * key no item holds any more. An item touched by this sync (`updatedAt` at or
 * after `seenSince`) was seen now; one it did not touch — about to be purged —
 * was last seen when a sync last touched it, so the window runs from when it
 * left the server, not from the purge.
 */
export async function refreshLibraryAddedAt(libraryId: string, now: Date, seenSince: Date): Promise<void> {
  const cutoff = carryOverCutoff(now);
  await prisma.$executeRawUnsafe(
    `INSERT INTO "OriginalAddedAt" ("id","libraryId","dedupKey","addedAt","lastSeenAt")
     SELECT gen_random_uuid()::text, $1, "dedupKey", MIN("addedAt"),
            MAX(CASE WHEN "updatedAt" >= $4 THEN $2 ELSE "updatedAt" END)
       FROM "MediaItem"
      WHERE "libraryId" = $1 AND ${preservableKeySql(`"dedupKey"`)} AND "addedAt" IS NOT NULL
      GROUP BY "dedupKey" ` + ledgerConflict(3),
    libraryId, now, cutoff, seenSince,
  );
  await prisma.$executeRawUnsafe(
    `DELETE FROM "OriginalAddedAt" o
      WHERE o."libraryId" = $1 AND o."lastSeenAt" < $2
        AND NOT EXISTS (SELECT 1 FROM "MediaItem" mi WHERE mi."libraryId" = o."libraryId" AND mi."dedupKey" = o."dedupKey")`,
    libraryId, cutoff,
  );
}

/** Before rows are deleted because the server reports them gone: remember their dates. */
export async function rememberRemovedItems(mediaItemIds: string[], now: Date): Promise<void> {
  if (mediaItemIds.length === 0) return;
  await prisma.$executeRawUnsafe(
    `INSERT INTO "OriginalAddedAt" ("id","libraryId","dedupKey","addedAt","lastSeenAt")
     SELECT gen_random_uuid()::text, "libraryId", "dedupKey", MIN("addedAt"), $2 FROM "MediaItem"
      WHERE "id" = ANY($1::text[]) AND ${preservableKeySql(`"dedupKey"`)} AND "addedAt" IS NOT NULL
      GROUP BY "libraryId", "dedupKey" ` + ledgerConflict(3),
    mediaItemIds, now, carryOverCutoff(now),
  );
}

/**
 * Before rows are deleted because the server reports them gone: an item that
 * is the only other one of the library with a removed row's key, and was added
 * within the carry-over window, is that row's replacement and takes its
 * earlier date. Not across a deliberate deletion (a tombstone newer than the
 * removed date). Returns the rows it changed, for the write-back.
 */
export async function transferAddedAtFromRemoved(
  mediaItemIds: string[],
  now: Date,
): Promise<Array<{ libraryId: string; ratingKey: string; addedAt: Date }>> {
  if (mediaItemIds.length === 0) return [];
  const rows = await prisma.$queryRawUnsafe<Array<{ libraryId: string; ratingKey: string; addedAt: Date }>>(
    `WITH removed AS (
       SELECT "libraryId", "dedupKey", MIN("addedAt") AS "addedAt" FROM "MediaItem"
        WHERE "id" = ANY($1::text[]) AND ${preservableKeySql(`"dedupKey"`)} AND "addedAt" IS NOT NULL
        GROUP BY "libraryId", "dedupKey"
     ), survivor AS (
       SELECT r."libraryId", r."dedupKey", r."addedAt" AS "removedAddedAt", MIN(mi."id") AS "id", COUNT(*) AS "n"
         FROM removed r
         JOIN "MediaItem" mi ON mi."libraryId" = r."libraryId" AND mi."dedupKey" = r."dedupKey"
                            AND NOT (mi."id" = ANY($1::text[]))
        GROUP BY r."libraryId", r."dedupKey", r."addedAt"
     )
     UPDATE "MediaItem" mi SET "addedAt" = s."removedAddedAt"
       FROM survivor s
       LEFT JOIN "OriginalAddedAt" o ON o."libraryId" = s."libraryId" AND o."dedupKey" = s."dedupKey"
      WHERE mi."id" = s."id" AND s."n" = 1
        AND mi."addedAt" > s."removedAddedAt" AND mi."addedAt" >= $2
        AND (o."forgottenAt" IS NULL OR s."removedAddedAt" >= o."forgottenAt")
      RETURNING mi."libraryId", mi."ratingKey", mi."addedAt"`,
    mediaItemIds, carryOverCutoff(now),
  );
  return rows.map((r) => ({ ...r, addedAt: new Date(r.addedAt) }));
}

/**
 * Media a lifecycle action deleted on purpose: tombstone its keys, so no date
 * from before now is carried over again — the copy still listed until the
 * server drops it is ignored, and media added again later counts as new.
 * `deletedIds` are the rows the action deleted: a key another row of the
 * library still holds (an edition the action left alone) is not tombstoned,
 * which would throw away that row's own preserved date. Nothing to do while
 * preservation is off (turning it off clears the ledger).
 */
export async function forgetAddedAt(
  entries: Array<{ libraryId: string; dedupKey: string | null }>,
  deletedIds: string[],
  now: Date = new Date(),
): Promise<void> {
  const pairs = new Map<string, { libraryId: string; dedupKey: string }>();
  for (const e of entries) {
    if (isPreservableKey(e.dedupKey)) pairs.set(`${e.libraryId}\u0000${e.dedupKey}`, { libraryId: e.libraryId, dedupKey: e.dedupKey });
  }
  if (pairs.size === 0) return;
  const settings = await prisma.appSettings.findFirst({ select: { preserveOriginalAddedAt: true } });
  if (!settings?.preserveOriginalAddedAt) return;

  const list = [...pairs.values()];
  await prisma.$executeRawUnsafe(
    `INSERT INTO "OriginalAddedAt" ("id","libraryId","dedupKey","addedAt","lastSeenAt","forgottenAt")
     SELECT gen_random_uuid()::text, f."libraryId", f."dedupKey", $3, $3, $3
       FROM unnest($1::text[], $2::text[]) AS f("libraryId", "dedupKey")
       JOIN "Library" l ON l."id" = f."libraryId"
      WHERE NOT EXISTS (
        SELECT 1 FROM "MediaItem" mi
         WHERE mi."libraryId" = f."libraryId" AND mi."dedupKey" = f."dedupKey"
           AND NOT (mi."id" = ANY($4::text[])))
     ON CONFLICT ("libraryId","dedupKey") DO UPDATE SET
       "addedAt" = EXCLUDED."addedAt", "lastSeenAt" = EXCLUDED."lastSeenAt", "forgottenAt" = EXCLUDED."forgottenAt"`,
    list.map((p) => p.libraryId), list.map((p) => p.dedupKey), now, deletedIds,
  );
}

/** Turning preservation off drops what it recorded; turning it on starts afresh. */
export async function clearAddedAtLedger(): Promise<void> {
  await prisma.$executeRawUnsafe(`DELETE FROM "OriginalAddedAt"`);
}

/**
 * The full sync's check of the items it did not rewrite (unchanged on the
 * server, or whose detail fetch failed): the listing carries each one's date
 * added. With preservation on, a stored date later than the server's is
 * lowered to it, and a server date later than the stored one is a correction
 * for the write-back. With it off, a row still holding a preserved date gets
 * the server's back. Returns the corrections.
 */
export async function reconcileListedAddedAt(
  libraryId: string,
  listed: Array<{ ratingKey: string; addedAt?: number }>,
  stored: Map<string, Date | null>,
  settings: AddedAtSettings,
): Promise<AddedAtCorrection[]> {
  const updates: Array<{ ratingKey: string; ms: number }> = [];
  const corrections: AddedAtCorrection[] = [];
  for (const item of listed) {
    if (!item.addedAt) continue;
    const serverMs = item.addedAt * 1000;
    const storedAt = stored.get(item.ratingKey);
    const storedMs = storedAt ? new Date(storedAt).getTime() : null;
    if (storedMs === null) {
      updates.push({ ratingKey: item.ratingKey, ms: serverMs });
    } else if (!settings.preserve) {
      if (Math.abs(serverMs - storedMs) >= 1000) updates.push({ ratingKey: item.ratingKey, ms: serverMs });
    } else if (serverMs < storedMs - 1000) {
      updates.push({ ratingKey: item.ratingKey, ms: serverMs });
    } else if (settings.restoreServer && serverMs - storedMs > ADDED_AT_RESTORE_TOLERANCE_MS) {
      corrections.push({ ratingKey: item.ratingKey, addedAt: new Date(storedMs) });
    }
  }
  if (updates.length > 0) {
    await prisma.$executeRawUnsafe(
      `UPDATE "MediaItem" mi SET "addedAt" = to_timestamp(v."ms" / 1000.0) AT TIME ZONE 'UTC'
         FROM unnest($2::text[], $3::float8[]) AS v("ratingKey", "ms")
        WHERE mi."libraryId" = $1 AND mi."ratingKey" = v."ratingKey"`,
      libraryId, updates.map((u) => u.ratingKey), updates.map((u) => u.ms),
    );
  }
  return corrections;
}

function httpStatusOf(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const e = error as { response?: { status?: unknown }; status?: unknown };
  const status = e.response?.status ?? e.status;
  return typeof status === "number" ? status : undefined;
}

/** Writes per self-write mark: each chunk is marked before and after its writes. */
const RESTORE_CHUNK = 100;

/**
 * Set each corrected item's date added back on the server and lock it. Never
 * throws: a sync must not fail because a correction could not be written. A
 * transient failure is retried by the next full sync's listing comparison
 * (`reconcileListedAddedAt`); a refusal (401/403) stops the write-back for the
 * rest of the run (`state`) and says why once. `signal` stops it between
 * writes; what was not attempted is counted as `skipped`.
 */
export async function restoreServerAddedAt(
  client: MediaServerClient,
  server: { id: string; name: string },
  library: { key: string; type: "MOVIE" | "SERIES" | "MUSIC" },
  corrections: AddedAtCorrection[],
  state: RestoreState,
  signal?: AbortSignal,
): Promise<{ restored: number; failed: number; skipped: number }> {
  if (corrections.length === 0) return { restored: 0, failed: 0, skipped: 0 };
  if (!client.setAddedAt || state.refused || signal?.aborted) return { restored: 0, failed: 0, skipped: corrections.length };
  const setAddedAt = client.setAddedAt.bind(client);

  let restored = 0;
  let skipped = 0;
  const errors: unknown[] = [];
  let refusal: unknown = null;
  for (let start = 0; start < corrections.length; start += RESTORE_CHUNK) {
    if (state.refused || signal?.aborted) {
      skipped += corrections.length - start;
      break;
    }
    const chunk = corrections.slice(start, start + RESTORE_CHUNK);
    const keys = chunk.map((c) => c.ratingKey);
    // The server echoes each write over its notification socket as a metadata
    // change; the stored row already holds the date, so the echo is
    // ignorable. Marked per chunk, and again once its writes finish, so a long
    // write-back never outlives the mark (`SELF_WRITE_TTL_MS`).
    markSelfWrites(server.id, keys);
    const results = await settleWithConcurrency(chunk, RESTORE_CONCURRENCY, async (c) => {
      if (signal?.aborted || state.refused) return false;
      await setAddedAt(library.key, c.ratingKey, library.type, c.addedAt);
      return true;
    });
    markSelfWrites(server.id, keys);
    for (const result of results) {
      if (result.status === "fulfilled") {
        if (result.value) restored++;
        else skipped++;
        continue;
      }
      errors.push(result.reason);
      const status = httpStatusOf(result.reason);
      if ((status === 401 || status === 403) && !refusal) {
        refusal = result.reason;
        state.refused = true;
      }
    }
  }

  if (restored > 0) {
    logger.info("Sync", `Restored the original date added of ${restored} item(s) on "${server.name}"`);
  }
  if (refusal) {
    logger.warn(
      "Sync",
      `"${server.name}" refused to change the date added (HTTP ${httpStatusOf(refusal)}); its token may not edit the library. ` +
        `Not restoring dates on it for the rest of this run — use the server owner's token or turn off "Restore the date in Plex"`,
    );
  } else if (errors.length > 0) {
    logger.warn(
      "Sync",
      `Could not restore the original date added of ${errors.length} item(s) on "${server.name}"; the next full sync retries`,
      { error: String(errors[0]) },
    );
  }
  return { restored, failed: errors.length, skipped };
}
