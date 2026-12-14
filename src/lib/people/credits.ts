import { randomUUID } from "crypto";
import { prisma } from "@/lib/db";
import { withDeadlockRetry } from "@/lib/db-retry";
import type { Prisma } from "@/generated/prisma/client";
import type { MediaMetadataItem, MediaTag } from "@/lib/media-server/types";
import { computeSeriesKey } from "@/lib/media/series-key";
import {
  cleanPersonName,
  hasNoControlCharacters,
  normalizePersonName,
  personSourceKey,
  stripUnstorable,
  type CreditKind,
  type PersonServerType,
} from "./person-key";

/**
 * Cast and crew as rows: what the sync writes from an item's or a show's
 * metadata. Raw SQL throughout, like the rest of the sync's batch writes — the
 * models are `never` in the audit policies and hold no credential.
 *
 * The `MediaItem.roles` / `directors` / `writers` JSON stays the display copy.
 * An `ACTOR` credit's `position` is its index in `roles`, which the role image
 * route reads, so both are built from the same list in the same order.
 */

export interface PeopleServer {
  id: string;
  type: PersonServerType;
}

interface CreditInput {
  kind: CreditKind;
  position: number;
  key: string;
  mediaServerId: string | null;
  name: string;
  thumb: string | null;
  character: string | null;
}

/** Most credits kept per kind on one item or show; a longer list is cut. */
export const MAX_CREDITS_PER_KIND = 200;
const MAX_CHARACTER_LENGTH = 300;
const MAX_THUMB_LENGTH = 2000;

function collectKind(
  server: PeopleServer,
  kind: CreditKind,
  tags: ReadonlyArray<MediaTag & { role?: string }> | undefined,
  out: CreditInput[],
): void {
  if (!tags) return;
  const limit = Math.min(tags.length, MAX_CREDITS_PER_KIND);
  for (let position = 0; position < limit; position++) {
    const tag = tags[position];
    const identity = personSourceKey(server, tag);
    if (!identity) continue;
    // A path is fetched as it is or not at all; a part's name is only shown.
    const thumb =
      typeof tag.thumb === "string" && tag.thumb && tag.thumb.length <= MAX_THUMB_LENGTH && hasNoControlCharacters(tag.thumb)
        ? tag.thumb
        : null;
    const character =
      kind === "ACTOR" && typeof tag.role === "string"
        ? stripUnstorable(tag.role).replace(/\s+/g, " ").trim().slice(0, MAX_CHARACTER_LENGTH)
        : "";
    out.push({
      kind,
      position,
      key: identity.key,
      mediaServerId: identity.mediaServerId,
      name: cleanPersonName(tag.tag),
      thumb,
      character: character || null,
    });
  }
}

/** Every cast and crew credit an item's (or a show's) metadata carries. */
export function collectCredits(server: PeopleServer, item: Pick<MediaMetadataItem, "Role" | "Director" | "Writer">): CreditInput[] {
  const out: CreditInput[] = [];
  collectKind(server, "ACTOR", item.Role, out);
  collectKind(server, "DIRECTOR", item.Director, out);
  collectKind(server, "WRITER", item.Writer, out);
  return out;
}

/**
 * One advisory lock orders the writers of credits against the cleanup of
 * people no credit names. A writer reuses a stored `PersonSource` it found by
 * a plain read; without the lock, a cleanup running beside it could delete
 * that row as an orphan (the writer's credits not yet committed) and cascade
 * the new credits away with it. Writers take it shared, so they never wait on
 * each other; the cleanup takes it exclusive, so it runs between writes and
 * sees every committed credit. Held to the end of the transaction.
 */
async function lockPeopleForWrite(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock_shared(hashtext('people-credits'))`);
}

async function lockPeopleForCleanup(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('people-credits'))`);
}

/**
 * The credit transactions' bounds. Prisma's default (5 s to run, 2 s to
 * start) is shorter than a writer can wait on the lock behind a prune batch,
 * or a large item batch takes to write, and a timed-out write leaves the
 * library's credits unsynced. As `recomputeCanonical` sets its own.
 */
const PEOPLE_TRANSACTION = { maxWait: 10_000, timeout: 60_000 } as const;

/**
 * Make sure a `PersonSource` row exists for every identity in `credits` and
 * return key → source id. A new identity gets a `Person` of its own; which
 * identities are one person is the linking pass's decision, never this one's.
 * A known identity follows the server's current name and photo.
 */
async function upsertPersonSources(
  tx: Prisma.TransactionClient,
  credits: readonly CreditInput[],
  now: Date,
): Promise<Map<string, string>> {
  const byKey = new Map<string, CreditInput>();
  for (const credit of credits) {
    const seen = byKey.get(credit.key);
    // The first credit names the source; a later one only supplies a photo.
    if (!seen) byKey.set(credit.key, credit);
    else if (!seen.thumb && credit.thumb) byKey.set(credit.key, { ...seen, thumb: credit.thumb });
  }
  // Sorted, so two writers storing the same identities take their rows in one order.
  const keys = [...byKey.keys()].sort();
  const idByKey = new Map<string, string>();
  if (keys.length === 0) return idByKey;

  const existing = await tx.$queryRawUnsafe<
    Array<{ id: string; key: string; name: string; thumb: string | null; personId: string }>
  >(`SELECT "id","key","name","thumb","personId" FROM "PersonSource" WHERE "key" = ANY($1::text[])`, keys);
  const existingByKey = new Map(existing.map((row) => [row.key, row]));

  const fresh = keys.filter((key) => !existingByKey.has(key)).map((key) => ({ ...byKey.get(key)!, id: randomUUID(), personId: randomUUID() }));
  if (fresh.length > 0) {
    await tx.$executeRawUnsafe(
      `INSERT INTO "Person" ("id","name","createdAt","updatedAt")
       SELECT u."id", u."name", $3, $3 FROM unnest($1::text[], $2::text[]) AS u("id","name")`,
      fresh.map((f) => f.personId), fresh.map((f) => f.name), now,
    );
    const inserted = await tx.$queryRawUnsafe<Array<{ key: string }>>(
      `INSERT INTO "PersonSource" ("id","key","personId","mediaServerId","name","nameKey","thumb","createdAt","updatedAt")
       SELECT u."id", u."key", u."personId", NULLIF(u."mediaServerId", ''), u."name", u."nameKey", NULLIF(u."thumb", ''), $8, $8
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[])
           AS u("id","key","personId","mediaServerId","name","nameKey","thumb")
       ON CONFLICT ("key") DO NOTHING
       RETURNING "key"`,
      fresh.map((f) => f.id), fresh.map((f) => f.key), fresh.map((f) => f.personId),
      fresh.map((f) => f.mediaServerId ?? ""), fresh.map((f) => f.name), fresh.map((f) => normalizePersonName(f.name)),
      fresh.map((f) => f.thumb ?? ""), now,
    );
    // Another writer stored the same identity first: its row stands, and the
    // person made for ours has no source.
    const won = new Set(inserted.map((row) => row.key));
    const lost = fresh.filter((f) => !won.has(f.key));
    if (lost.length > 0) {
      await tx.$executeRawUnsafe(`DELETE FROM "Person" WHERE "id" = ANY($1::text[])`, lost.map((f) => f.personId));
      const theirs = await tx.$queryRawUnsafe<Array<{ id: string; key: string }>>(
        `SELECT "id","key" FROM "PersonSource" WHERE "key" = ANY($1::text[])`, lost.map((f) => f.key),
      );
      for (const row of theirs) idByKey.set(row.key, row.id);
    }
    for (const f of fresh) if (won.has(f.key)) idByKey.set(f.key, f.id);
  }

  const changed: Array<{ id: string; personId: string; oldName: string; name: string; thumb: string | null }> = [];
  for (const row of existing) {
    idByKey.set(row.key, row.id);
    const next = byKey.get(row.key)!;
    if (next.name !== row.name || (next.thumb !== null && next.thumb !== row.thumb)) {
      changed.push({ id: row.id, personId: row.personId, oldName: row.name, name: next.name, thumb: next.thumb });
    }
  }
  if (changed.length > 0) {
    await tx.$executeRawUnsafe(
      `UPDATE "PersonSource" ps
          SET "name" = u."name", "nameKey" = u."nameKey", "thumb" = COALESCE(NULLIF(u."thumb", ''), ps."thumb"), "updatedAt" = $5
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS u("id","name","nameKey","thumb")
        WHERE ps."id" = u."id"`,
      changed.map((c) => c.id), changed.map((c) => c.name), changed.map((c) => normalizePersonName(c.name)),
      changed.map((c) => c.thumb ?? ""), now,
    );
    // The person carries the name of the source that named it.
    const renamed = changed.filter((c) => c.name !== c.oldName);
    if (renamed.length > 0) {
      await tx.$executeRawUnsafe(
        `UPDATE "Person" p SET "name" = u."name", "updatedAt" = $4
           FROM unnest($1::text[], $2::text[], $3::text[]) AS u("personId","oldName","name")
          WHERE p."id" = u."personId" AND p."name" = u."oldName"`,
        renamed.map((c) => c.personId), renamed.map((c) => c.oldName), renamed.map((c) => c.name), now,
      );
    }
  }
  return idByKey;
}

interface CreditRow {
  owner: string;
  credit: CreditInput;
}

function creditColumns(rows: readonly CreditRow[], sourceIdByKey: Map<string, string>) {
  const kept = rows.filter((row) => sourceIdByKey.has(row.credit.key));
  return [
    kept.map((row) => row.owner),
    kept.map((row) => row.credit.kind),
    kept.map((row) => row.credit.position),
    kept.map((row) => sourceIdByKey.get(row.credit.key)!),
    kept.map((row) => row.credit.character ?? ""),
  ] as const;
}

/** One stored or wanted credit as a comparable line. */
function creditLine(kind: string, position: number, personSourceId: string, character: string | null): string {
  return `${kind}\u0000${position}\u0000${personSourceId}\u0000${character ?? ""}`;
}

/**
 * Make the credits of the given stored items what their metadata lists, and
 * stamp `creditsSyncedAt` on the ones never read before. An item marked
 * `detailIncomplete` (its detail fetch failed, so its lists are the bulk
 * listing's partial ones) is left exactly as it is, still pending.
 *
 * Only an item whose credits differ from the stored ones is rewritten: a
 * Jellyfin or Emby full sync sends every item every time, and rewriting a
 * library's every credit on each one would churn the largest table the sync
 * owns for nothing.
 *
 * Returns the ids of the person sources the credits name, for the linking
 * pass.
 */
export async function writeItemCredits(
  server: PeopleServer,
  entries: ReadonlyArray<{ mediaItemId: string; item: MediaMetadataItem }>,
  now: Date = new Date(),
): Promise<string[]> {
  // One entry per item: a listing that repeats an item writes its last copy.
  const byItem = new Map<string, MediaMetadataItem>();
  for (const entry of entries) if (!entry.item.detailIncomplete) byItem.set(entry.mediaItemId, entry.item);
  if (byItem.size === 0) return [];
  const rows: CreditRow[] = [];
  for (const [mediaItemId, item] of byItem) {
    for (const credit of collectCredits(server, item)) rows.push({ owner: mediaItemId, credit });
  }
  const itemIds = [...byItem.keys()];

  return withDeadlockRetry("writeItemCredits", () =>
    prisma.$transaction(async (tx) => {
      await lockPeopleForWrite(tx);
      const sourceIdByKey = await upsertPersonSources(tx, rows.map((row) => row.credit), now);

      // What each item should hold, against what it holds.
      const wanted = new Map<string, string[]>(itemIds.map((id) => [id, []]));
      for (const row of rows) {
        const sourceId = sourceIdByKey.get(row.credit.key);
        if (sourceId) wanted.get(row.owner)!.push(creditLine(row.credit.kind, row.credit.position, sourceId, row.credit.character));
      }
      const stored = new Map<string, string[]>(itemIds.map((id) => [id, []]));
      const storedRows = await tx.$queryRawUnsafe<
        Array<{ mediaItemId: string; kind: string; position: number; personSourceId: string; character: string | null }>
      >(
        `SELECT "mediaItemId", "kind"::text AS "kind", "position", "personSourceId", "character"
           FROM "MediaItemCredit" WHERE "mediaItemId" = ANY($1::text[])`,
        itemIds,
      );
      for (const row of storedRows) {
        stored.get(row.mediaItemId)?.push(creditLine(row.kind, row.position, row.personSourceId, row.character));
      }
      const changed = new Set(
        itemIds.filter((id) => wanted.get(id)!.slice().sort().join("\n") !== stored.get(id)!.slice().sort().join("\n")),
      );

      if (changed.size > 0) {
        await tx.$executeRawUnsafe(`DELETE FROM "MediaItemCredit" WHERE "mediaItemId" = ANY($1::text[])`, [...changed]);
        const [owners, kinds, positions, sources, characters] = creditColumns(
          rows.filter((row) => changed.has(row.owner)),
          sourceIdByKey,
        );
        if (owners.length > 0) {
          await tx.$executeRawUnsafe(
            `INSERT INTO "MediaItemCredit" ("mediaItemId","kind","position","personSourceId","character")
             SELECT u."m", u."k"::"CreditKind", u."p", u."s", NULLIF(u."c", '')
               FROM unnest($1::text[], $2::text[], $3::int[], $4::text[], $5::text[]) AS u("m","k","p","s","c")`,
            owners, kinds, positions, sources, characters,
          );
        }
      }
      await tx.$executeRawUnsafe(
        `UPDATE "MediaItem" SET "creditsSyncedAt" = $2 WHERE "id" = ANY($1::text[]) AND "creditsSyncedAt" IS NULL`,
        itemIds, now,
      );
      return [...new Set(sourceIdByKey.values())];
    }, PEOPLE_TRANSACTION),
  );
}

/**
 * A show's `seriesKey` from its own metadata, as `buildRowParams` computes it
 * for the show's episodes (show-level guids, else the title). The sync then
 * aligns it with the key the episodes actually store (`alignSeriesCastKeys`).
 */
export function seriesKeyOfShow(show: Pick<MediaMetadataItem, "title" | "Guid" | "ratingKey">): string {
  const externalIds: Array<{ source: string; id: string }> = [];
  for (const guid of show.Guid ?? []) {
    const match = guid.id.match(/^(\w+):\/\/(.+)$/);
    if (match) externalIds.push({ source: match[1].toUpperCase(), id: match[2] });
  }
  // A show with neither an id nor a title has no series key; its rating key
  // stands in, which no episode's key equals until `alignSeriesCastKeys`.
  return computeSeriesKey({ parentTitle: show.title, externalIds }) ?? `show:${show.ratingKey}`;
}

/**
 * Give each stored show the `seriesKey` its episodes carry. The episodes'
 * column is what every listing groups by, so it wins over the key computed
 * from the show's own metadata wherever the two differ.
 */
export async function alignSeriesCastKeys(libraryId: string): Promise<number> {
  return prisma.$executeRawUnsafe(
    `UPDATE "SeriesCast" sc
        SET "seriesKey" = e."seriesKey"
       FROM (
         SELECT DISTINCT ON (mi."grandparentRatingKey") mi."grandparentRatingKey", mi."seriesKey"
           FROM "MediaItem" mi
          WHERE mi."libraryId" = $1 AND mi."type" = 'SERIES'
            AND mi."grandparentRatingKey" IS NOT NULL AND mi."seriesKey" IS NOT NULL
          ORDER BY mi."grandparentRatingKey", mi."id"
       ) e
      WHERE sc."libraryId" = $1 AND sc."showRatingKey" = e."grandparentRatingKey"
        AND sc."seriesKey" <> e."seriesKey"`,
    libraryId,
  );
}

export interface ShowCastInput {
  showRatingKey: string;
  seriesKey: string;
  /** The show's metadata, read whole (never a bulk listing's partial lists). */
  show: Pick<MediaMetadataItem, "Role" | "Director" | "Writer" | "updatedAt">;
}

/**
 * Store each show's own credits (`SeriesCast` + `SeriesCredit`), replacing
 * what was stored for it. A show with no credits still gets its `SeriesCast`
 * row: that row is what says the show has been read.
 *
 * Returns the ids of the person sources named.
 */
export async function writeSeriesCast(
  server: PeopleServer,
  libraryId: string,
  shows: readonly ShowCastInput[],
  now: Date = new Date(),
): Promise<string[]> {
  if (shows.length === 0) return [];
  // One entry per show: a listing that repeats a rating key writes it once.
  const byShow = new Map(shows.map((show) => [show.showRatingKey, show]));
  const list = [...byShow.values()];
  const creditsByShow = new Map(list.map((show) => [show.showRatingKey, collectCredits(server, show.show)]));

  return withDeadlockRetry("writeSeriesCast", () =>
    prisma.$transaction(async (tx) => {
      await lockPeopleForWrite(tx);
      const sourceIdByKey = await upsertPersonSources(tx, [...creditsByShow.values()].flat(), now);
      const stored = await tx.$queryRawUnsafe<Array<{ id: string; showRatingKey: string }>>(
        `INSERT INTO "SeriesCast" ("id","libraryId","showRatingKey","seriesKey","serverUpdatedAt","createdAt","updatedAt")
         SELECT u."id", $1, u."showRatingKey", u."seriesKey", NULLIF(u."updatedAt", '')::timestamp(3), $6, $6
           FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) AS u("id","showRatingKey","seriesKey","updatedAt")
         ON CONFLICT ("libraryId","showRatingKey") DO UPDATE
           SET "seriesKey" = EXCLUDED."seriesKey", "serverUpdatedAt" = EXCLUDED."serverUpdatedAt", "updatedAt" = EXCLUDED."updatedAt"
         RETURNING "id","showRatingKey"`,
        libraryId,
        list.map(() => randomUUID()), list.map((show) => show.showRatingKey), list.map((show) => show.seriesKey),
        // ISO-8601 text cast to `timestamp(3)`: Prisma stores a `DateTime` as UTC
        // in a column without a time zone, and the cast drops the `Z`.
        list.map((show) => showUpdatedAtIso(show.show.updatedAt)),
        now,
      );
      const castIdByShow = new Map(stored.map((row) => [row.showRatingKey, row.id]));
      const castIds = [...castIdByShow.values()];
      await tx.$executeRawUnsafe(`DELETE FROM "SeriesCredit" WHERE "seriesCastId" = ANY($1::text[])`, castIds);
      const rows: CreditRow[] = [];
      for (const [showRatingKey, credits] of creditsByShow) {
        const owner = castIdByShow.get(showRatingKey);
        if (!owner) continue;
        for (const credit of credits) rows.push({ owner, credit });
      }
      const [owners, kinds, positions, sources, characters] = creditColumns(rows, sourceIdByKey);
      if (owners.length > 0) {
        await tx.$executeRawUnsafe(
          `INSERT INTO "SeriesCredit" ("seriesCastId","kind","position","personSourceId","character")
           SELECT u."m", u."k"::"CreditKind", u."p", u."s", NULLIF(u."c", '')
             FROM unnest($1::text[], $2::text[], $3::int[], $4::text[], $5::text[]) AS u("m","k","p","s","c")`,
          owners, kinds, positions, sources, characters,
        );
      }
      return [...new Set(sourceIdByKey.values())];
    }, PEOPLE_TRANSACTION),
  );
}

/** A show's `updatedAt` (epoch seconds) as the text `writeSeriesCast` stores, `""` when unknown. */
function showUpdatedAtIso(updatedAt: number | undefined): string {
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt) || updatedAt <= 0) return "";
  const date = new Date(updatedAt * 1000);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

/** The stored `serverUpdatedAt` (ms) of each show of a library that has been read. */
export async function loadSeriesCastVersions(libraryId: string): Promise<Map<string, number | null>> {
  const rows = await prisma.$queryRawUnsafe<Array<{ showRatingKey: string; serverUpdatedAt: Date | null }>>(
    `SELECT "showRatingKey","serverUpdatedAt" FROM "SeriesCast" WHERE "libraryId" = $1`,
    libraryId,
  );
  return new Map(rows.map((row) => [row.showRatingKey, row.serverUpdatedAt ? row.serverUpdatedAt.getTime() : null]));
}

/** Drop the stored cast of every show the library no longer lists. */
export async function pruneSeriesCast(libraryId: string, listedShowRatingKeys: readonly string[]): Promise<number> {
  return prisma.$executeRawUnsafe(
    `DELETE FROM "SeriesCast" WHERE "libraryId" = $1 AND NOT ("showRatingKey" = ANY($2::text[]))`,
    libraryId, [...listedShowRatingKeys],
  );
}

/**
 * Drop the person sources no credit names any more, and the people left
 * without a source. Derived rows: the next sync that meets the identity again
 * stores it again under the same key.
 */
export async function pruneOrphanPeople(): Promise<{ sources: number; people: number }> {
  // In batches, each its own transaction under the exclusive lock: one
  // statement over every orphan of a removed library (thousands, each
  // cascading) outlasted a transaction's time and held the credit writers of
  // every other sync waiting behind the lock. Between batches they run.
  const sources = await pruneInBatches(
    "pruneOrphanPeople:sources",
    `DELETE FROM "PersonSource" WHERE "id" IN (
       SELECT ps."id" FROM "PersonSource" ps
        WHERE NOT EXISTS (SELECT 1 FROM "MediaItemCredit" c WHERE c."personSourceId" = ps."id")
          AND NOT EXISTS (SELECT 1 FROM "SeriesCredit" c WHERE c."personSourceId" = ps."id")
        LIMIT ${PRUNE_BATCH_SIZE})`,
  );
  const people = await pruneInBatches(
    "pruneOrphanPeople:people",
    `DELETE FROM "Person" WHERE "id" IN (
       SELECT p."id" FROM "Person" p
        WHERE NOT EXISTS (SELECT 1 FROM "PersonSource" ps WHERE ps."personId" = p."id")
        LIMIT ${PRUNE_BATCH_SIZE})`,
  );
  return { sources, people };
}

/** Orphans deleted per transaction of the prune. */
export const PRUNE_BATCH_SIZE = 2_000;

/** Run one batch delete until a batch comes back short; the rows deleted. */
async function pruneInBatches(label: string, statement: string): Promise<number> {
  let total = 0;
  for (;;) {
    const deleted = await withDeadlockRetry(label, () =>
      prisma.$transaction(async (tx) => {
        // After every credit write under way has committed, and before the next.
        await lockPeopleForCleanup(tx);
        return tx.$executeRawUnsafe(statement);
      }, PEOPLE_TRANSACTION),
    );
    total += deleted;
    if (deleted < PRUNE_BATCH_SIZE) return total;
  }
}
