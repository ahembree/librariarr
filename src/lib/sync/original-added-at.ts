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
 * date added it has seen for each item instead:
 *  - `processBatch` writes `LEAST(new, stored)` and starts a new row from the
 *    earliest date known for its `dedupKey` in the library — another row still
 *    present (the old item not purged yet) or the `OriginalAddedAt` ledger
 *    (the old item already removed) — see `resolvePreservedAddedAt`;
 *  - the ledger is written from every upserted row (`recordAddedAt`), from
 *    every library a full sync finishes (`refreshLibraryAddedAt`) and from the
 *    rows the incremental sync deletes (`rememberRemovedItems`);
 *  - a ledger row is used only while its item was seen within
 *    `ADDED_AT_CARRY_OVER_DAYS`, so media deleted and added again later counts
 *    as new; a lifecycle deletion forgets its items at once (`forgetAddedAt`).
 *
 * With `AppSettings.restorePlexAddedAt` also on, a Plex item whose reported
 * date added is later than the preserved one is set back to it and locked
 * (`restoreServerAddedAt`), which removes it from Plex's "Recently Added".
 */
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { settleWithConcurrency } from "@/lib/concurrency";
import { markSelfWrites } from "@/lib/media-server/realtime/self-writes";
import type { MediaServerClient } from "@/lib/media-server/client";

/** How long after an item was last seen its ledger date still applies to a replacement. */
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

export function carryOverCutoff(now: Date): Date {
  return new Date(now.getTime() - ADDED_AT_CARRY_OVER_DAYS * 24 * 60 * 60 * 1000);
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
 * its own date, any row of the library with the same `dedupKey` (including the
 * row it will update) and a ledger date seen within the carry-over window.
 * A row with no `dedupKey` keeps its own date.
 */
export async function resolvePreservedAddedAt(
  libraryId: string,
  rows: Array<{ dedupKey: string | null; addedAt: Date | null }>,
  now: Date,
): Promise<Array<Date | null>> {
  const keys = [...new Set(rows.map((r) => r.dedupKey).filter((k): k is string => !!k))];
  if (keys.length === 0) return rows.map((r) => r.addedAt);

  const [present, ledger] = await Promise.all([
    prisma.$queryRawUnsafe<Array<{ dedupKey: string; addedAt: Date }>>(
      `SELECT "dedupKey", MIN("addedAt") AS "addedAt" FROM "MediaItem"
        WHERE "libraryId"=$1 AND "dedupKey" = ANY($2::text[]) AND "addedAt" IS NOT NULL
        GROUP BY "dedupKey"`,
      libraryId, keys,
    ),
    prisma.$queryRawUnsafe<Array<{ dedupKey: string; addedAt: Date }>>(
      `SELECT "dedupKey", "addedAt" FROM "OriginalAddedAt"
        WHERE "libraryId"=$1 AND "dedupKey" = ANY($2::text[]) AND "lastSeenAt" >= $3`,
      libraryId, keys, carryOverCutoff(now),
    ),
  ]);

  const earliest = new Map<string, Date>();
  for (const row of [...present, ...ledger]) {
    const at = new Date(row.addedAt);
    const known = earliest.get(row.dedupKey);
    if (!known || at < known) earliest.set(row.dedupKey, at);
  }

  return rows.map((r) => {
    const known = r.dedupKey ? earliest.get(r.dedupKey) : undefined;
    if (!known) return r.addedAt;
    if (!r.addedAt) return known;
    return known < r.addedAt ? known : r.addedAt;
  });
}

// A ledger row seen within the window keeps the earlier of the two dates; one
// past it describes media that was gone, so the incoming date replaces it.
const LEDGER_CONFLICT =
  `ON CONFLICT ("libraryId","dedupKey") DO UPDATE SET ` +
  `"addedAt" = CASE WHEN "OriginalAddedAt"."lastSeenAt" >= $CUTOFF ` +
  `THEN LEAST("OriginalAddedAt"."addedAt", EXCLUDED."addedAt") ELSE EXCLUDED."addedAt" END, ` +
  `"lastSeenAt" = EXCLUDED."lastSeenAt"`;

function ledgerConflict(cutoffParam: number): string {
  return LEDGER_CONFLICT.replace("$CUTOFF", `$${cutoffParam}`);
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
    if (!r.dedupKey || !r.addedAt) continue;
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
 * After a full sync has listed a library: record every present item (which
 * also stamps it seen) and drop ledger rows past the carry-over window — none
 * of them is present, since every present one was just stamped.
 */
export async function refreshLibraryAddedAt(libraryId: string, now: Date): Promise<void> {
  const cutoff = carryOverCutoff(now);
  await prisma.$executeRawUnsafe(
    `INSERT INTO "OriginalAddedAt" ("id","libraryId","dedupKey","addedAt","lastSeenAt")
     SELECT gen_random_uuid()::text, $1, "dedupKey", MIN("addedAt"), $2 FROM "MediaItem"
      WHERE "libraryId"=$1 AND "dedupKey" IS NOT NULL AND "addedAt" IS NOT NULL
      GROUP BY "dedupKey" ` + ledgerConflict(3),
    libraryId, now, cutoff,
  );
  await prisma.$executeRawUnsafe(
    `DELETE FROM "OriginalAddedAt" WHERE "libraryId"=$1 AND "lastSeenAt" < $2`,
    libraryId, cutoff,
  );
}

/** Before rows are deleted because the server reports them gone: remember their dates. */
export async function rememberRemovedItems(mediaItemIds: string[], now: Date): Promise<void> {
  if (mediaItemIds.length === 0) return;
  await prisma.$executeRawUnsafe(
    `INSERT INTO "OriginalAddedAt" ("id","libraryId","dedupKey","addedAt","lastSeenAt")
     SELECT gen_random_uuid()::text, "libraryId", "dedupKey", MIN("addedAt"), $2 FROM "MediaItem"
      WHERE "id" = ANY($1::text[]) AND "dedupKey" IS NOT NULL AND "addedAt" IS NOT NULL
      GROUP BY "libraryId", "dedupKey" ` + ledgerConflict(3),
    mediaItemIds, now, carryOverCutoff(now),
  );
}

/**
 * Forget the dates of items a lifecycle action deleted on purpose, so media
 * added again (a new request) counts as new rather than inheriting the date
 * of the copy that was removed.
 */
export async function forgetAddedAt(entries: Array<{ libraryId: string; dedupKey: string | null }>): Promise<void> {
  const pairs = entries.filter((e): e is { libraryId: string; dedupKey: string } => !!e.dedupKey);
  if (pairs.length === 0) return;
  await prisma.$executeRawUnsafe(
    `DELETE FROM "OriginalAddedAt" o
      USING unnest($1::text[], $2::text[]) AS f("libraryId", "dedupKey")
      WHERE o."libraryId" = f."libraryId" AND o."dedupKey" = f."dedupKey"`,
    pairs.map((p) => p.libraryId), pairs.map((p) => p.dedupKey),
  );
}

/** Turning preservation off drops what it recorded; turning it on starts afresh. */
export async function clearAddedAtLedger(): Promise<void> {
  await prisma.$executeRawUnsafe(`DELETE FROM "OriginalAddedAt"`);
}

/**
 * Set each corrected item's date added back on the server and lock it. A
 * failed write clears the row's `serverUpdatedAt`, so the next full sync
 * fetches the item again and retries. Never throws: a sync must not fail
 * because a correction could not be written.
 */
export async function restoreServerAddedAt(
  client: MediaServerClient,
  server: { id: string; name: string },
  library: { id: string; key: string; type: "MOVIE" | "SERIES" | "MUSIC" },
  corrections: AddedAtCorrection[],
): Promise<{ restored: number; failed: number }> {
  if (corrections.length === 0 || !client.setAddedAt) return { restored: 0, failed: 0 };
  const setAddedAt = client.setAddedAt.bind(client);

  // The server echoes each write over its notification socket as a metadata
  // change; the stored row already holds the date, so the echo is ignorable.
  markSelfWrites(server.id, corrections.map((c) => c.ratingKey));
  const results = await settleWithConcurrency(corrections, RESTORE_CONCURRENCY, (c) =>
    setAddedAt(library.key, c.ratingKey, library.type, c.addedAt),
  );

  const failedKeys = corrections.filter((_, i) => results[i].status === "rejected").map((c) => c.ratingKey);
  const restored = corrections.length - failedKeys.length;
  if (restored > 0) {
    logger.info("Sync", `Restored the original date added of ${restored} item(s) on "${server.name}"`);
  }
  if (failedKeys.length > 0) {
    const firstError = results.find((r): r is PromiseRejectedResult => r.status === "rejected")?.reason;
    logger.warn(
      "Sync",
      `Could not restore the original date added of ${failedKeys.length} item(s) on "${server.name}"; the next full sync retries`,
      { error: String(firstError) },
    );
    try {
      await prisma.$executeRawUnsafe(
        `UPDATE "MediaItem" SET "serverUpdatedAt"=NULL WHERE "libraryId"=$1 AND "ratingKey" = ANY($2::text[])`,
        library.id, failedKeys,
      );
    } catch {
      // The retry is best-effort; the date stays preserved in the database.
    }
  }
  return { restored, failed: failedKeys.length };
}
