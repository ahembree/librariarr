import { prisma } from "@/lib/db";
import { withDeadlockRetry } from "@/lib/db-retry";
import { logger } from "@/lib/logger";
import { preservableKeySql } from "@/lib/sync/original-added-at";
import { identitySpaceOf } from "./person-key";

/**
 * Which person sources are one person.
 *
 * Every source starts as a person of its own (`upsertPersonSources`). This
 * pass joins two people only on evidence, never on a name alone:
 *
 *   1. an external id in common (TMDB or IMDb) — the same person on two
 *      Jellyfin/Emby servers;
 *   2. the same normalized name AND a title in common — the only bridge
 *      between Plex and Jellyfin/Emby, which share no id. A title is a movie's
 *      `dedupKey` or a show's id-based `seriesKey`, never a key unrelated
 *      items can share.
 *
 * Rule 2 never joins two sources of one identity space (two `plex:` keys, two
 * keys of one server): their server says they are different people. It also
 * never joins THROUGH a third source: a Jellyfin person whose name and titles
 * match two different Plex people (Jellyfin keeps one entry per name) joins
 * the one it shares the most titles with and leaves the other alone.
 *
 * Joins only ever accumulate — nothing here splits a person — so the pass may
 * run over everything (`recomputePersonLinks()`) or only over the sources a
 * sync touched (`{ sourceIds }`) and reach the same grouping.
 */

interface SourceRow {
  id: string;
  key: string;
  mediaServerId: string | null;
  personId: string;
}

interface PersonRow {
  id: string;
  createdAt: Date;
}

/**
 * A `seriesKey` built from an external id (`tvdb:` / `tmdb:`). A `title:` key
 * is a name and a `show:` key one server's rating key: two different shows
 * can share either, so neither is a title in common.
 */
const idSeriesKeySql = (column: string) => `(${column} LIKE 'tvdb:%' OR ${column} LIKE 'tmdb:%')`;

/** Movies by `dedupKey`, shows by an id-based `seriesKey`: what "a title in common" compares. */
const ITEM_TITLE_SQL = `CASE
    WHEN mi."type" = 'SERIES' AND ${idSeriesKeySql('mi."seriesKey"')} THEN 's:' || mi."seriesKey"
    WHEN mi."type" = 'MOVIE' AND ${preservableKeySql(`mi."dedupKey"`)} THEN 'm:' || mi."dedupKey"
  END`;

function scopeClause(scoped: boolean, param: number): string {
  return scoped ? `AND (a."id" = ANY($${param}::text[]) OR b."id" = ANY($${param}::text[]))` : "";
}

async function externalIdPairs(column: "tmdbId" | "imdbId", sourceIds: readonly string[] | null) {
  return prisma.$queryRawUnsafe<Array<{ a: string; b: string }>>(
    `SELECT DISTINCT a."personId" AS "a", b."personId" AS "b"
       FROM "PersonSource" a
       JOIN "PersonSource" b ON b."${column}" = a."${column}" AND b."id" > a."id" AND b."personId" <> a."personId"
      WHERE a."${column}" IS NOT NULL ${scopeClause(sourceIds !== null, 1)}`,
    ...(sourceIds !== null ? [[...sourceIds]] : []),
  );
}

async function nameAndTitlePairs(sourceIds: readonly string[] | null) {
  return prisma.$queryRawUnsafe<Array<{ a: string; b: string; shared: number }>>(
    `WITH "pairs" AS (
       SELECT a."id" AS "aId", b."id" AS "bId"
         FROM "PersonSource" a
         JOIN "PersonSource" b ON b."nameKey" = a."nameKey" AND b."id" > a."id" AND b."personId" <> a."personId"
        WHERE a."nameKey" <> ''
          AND NOT (a."key" LIKE 'plex:%' AND b."key" LIKE 'plex:%')
          AND (a."key" LIKE 'plex:%' OR b."key" LIKE 'plex:%' OR a."mediaServerId" IS DISTINCT FROM b."mediaServerId")
          ${scopeClause(sourceIds !== null, 1)}
     ), "involved" AS (
       SELECT "aId" AS "id" FROM "pairs" UNION SELECT "bId" FROM "pairs"
     ), "titles" AS (
       SELECT c."personSourceId" AS "sid", ${ITEM_TITLE_SQL} AS "title"
         FROM "MediaItemCredit" c
         JOIN "MediaItem" mi ON mi."id" = c."mediaItemId"
        WHERE c."personSourceId" IN (SELECT "id" FROM "involved")
       UNION
       SELECT c."personSourceId", 's:' || sc."seriesKey"
         FROM "SeriesCredit" c
         JOIN "SeriesCast" sc ON sc."id" = c."seriesCastId"
        WHERE c."personSourceId" IN (SELECT "id" FROM "involved") AND ${idSeriesKeySql('sc."seriesKey"')}
     )
     SELECT p."aId" AS "a", p."bId" AS "b", COUNT(*)::int AS "shared"
       FROM "pairs" p
       JOIN "titles" ta ON ta."sid" = p."aId" AND ta."title" IS NOT NULL
       JOIN "titles" tb ON tb."sid" = p."bId" AND tb."title" = ta."title"
      GROUP BY p."aId", p."bId"`,
    ...(sourceIds !== null ? [[...sourceIds]] : []),
  );
}

/** Union-find over person ids, each set knowing the sources it holds per identity space. */
export class PersonGroups {
  private parent = new Map<string, string>();
  private spaces = new Map<string, Map<string, Set<string>>>();

  has(personId: string): boolean {
    return this.parent.has(personId);
  }

  add(personId: string, source?: SourceRow): void {
    if (!this.parent.has(personId)) {
      this.parent.set(personId, personId);
      this.spaces.set(personId, new Map());
    }
    if (!source) return;
    const spaces = this.spaces.get(this.find(personId))!;
    const space = identitySpaceOf(source);
    if (!spaces.has(space)) spaces.set(space, new Set());
    spaces.get(space)!.add(source.id);
  }

  find(personId: string): string {
    let root = personId;
    while (this.parent.get(root) !== root) root = this.parent.get(root)!;
    let node = personId;
    while (node !== root) {
      const next = this.parent.get(node)!;
      this.parent.set(node, root);
      node = next;
    }
    return root;
  }

  /** Whether joining the two would put two sources of one identity space together. */
  wouldMixOneSpace(a: string, b: string): boolean {
    const sa = this.spaces.get(this.find(a))!;
    const sb = this.spaces.get(this.find(b))!;
    for (const space of sa.keys()) if (sb.has(space)) return true;
    return false;
  }

  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    this.parent.set(rb, ra);
    const into = this.spaces.get(ra)!;
    for (const [space, ids] of this.spaces.get(rb)!) {
      if (!into.has(space)) into.set(space, new Set());
      for (const id of ids) into.get(space)!.add(id);
    }
    this.spaces.delete(rb);
  }

  members(): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const personId of this.parent.keys()) {
      const root = this.find(personId);
      if (!out.has(root)) out.set(root, []);
      out.get(root)!.push(personId);
    }
    return out;
  }
}

/**
 * Join the people the evidence says are one. `sourceIds` limits the pass to
 * pairs naming at least one of those sources (an incremental sync's); omitted,
 * every source is considered. Returns how many people were merged away.
 */
export async function recomputePersonLinks(options: { sourceIds?: readonly string[] } = {}): Promise<{ merged: number }> {
  const sourceIds = options.sourceIds ?? null;
  if (sourceIds !== null && sourceIds.length === 0) return { merged: 0 };

  const [tmdb, imdb, named] = await Promise.all([
    externalIdPairs("tmdbId", sourceIds),
    externalIdPairs("imdbId", sourceIds),
    nameAndTitlePairs(sourceIds),
  ]);
  if (tmdb.length === 0 && imdb.length === 0 && named.length === 0) return { merged: 0 };

  // Every source of every person a pair names: a person already made of
  // several sources brings all their identity spaces to the decision.
  const namedSourceIds = [...new Set(named.flatMap((pair) => [pair.a, pair.b]))];
  const namedSources = namedSourceIds.length > 0
    ? await prisma.$queryRawUnsafe<SourceRow[]>(
        `SELECT "id","key","mediaServerId","personId" FROM "PersonSource" WHERE "id" = ANY($1::text[])`, namedSourceIds,
      )
    : [];
  const personOfSource = new Map(namedSources.map((source) => [source.id, source.personId]));
  const personIds = [...new Set([
    ...tmdb.flatMap((pair) => [pair.a, pair.b]),
    ...imdb.flatMap((pair) => [pair.a, pair.b]),
    ...namedSources.map((source) => source.personId),
  ])];
  const [allSources, people] = await Promise.all([
    prisma.$queryRawUnsafe<SourceRow[]>(
      `SELECT "id","key","mediaServerId","personId" FROM "PersonSource" WHERE "personId" = ANY($1::text[])`, personIds,
    ),
    prisma.$queryRawUnsafe<PersonRow[]>(`SELECT "id","createdAt" FROM "Person" WHERE "id" = ANY($1::text[])`, personIds),
  ]);

  const groups = new PersonGroups();
  for (const person of people) groups.add(person.id);
  for (const source of allSources) if (groups.has(source.personId)) groups.add(source.personId, source);

  // An external id is the person's own: joined whatever the identity spaces
  // (one server can list a person twice).
  for (const pair of [...tmdb, ...imdb]) {
    if (groups.has(pair.a) && groups.has(pair.b)) groups.union(pair.a, pair.b);
  }
  // A name and shared titles: the strongest evidence first, and never where
  // it would put two sources of one identity space in one person.
  const ordered = [...named].sort((x, y) => y.shared - x.shared || x.a.localeCompare(y.a) || x.b.localeCompare(y.b));
  for (const pair of ordered) {
    const a = personOfSource.get(pair.a);
    const b = personOfSource.get(pair.b);
    if (!a || !b || !groups.has(a) || !groups.has(b) || groups.find(a) === groups.find(b)) continue;
    if (groups.wouldMixOneSpace(a, b)) continue;
    groups.union(a, b);
  }

  // The oldest person of each group survives, so a link others hold to it
  // (a page's URL) keeps working.
  const createdAt = new Map(people.map((person) => [person.id, person.createdAt.getTime()]));
  const losers: string[] = [];
  const survivors: string[] = [];
  for (const members of groups.members().values()) {
    if (members.length < 2) continue;
    const sorted = [...members].sort(
      (x, y) => (createdAt.get(x) ?? 0) - (createdAt.get(y) ?? 0) || x.localeCompare(y),
    );
    for (const loser of sorted.slice(1)) {
      losers.push(loser);
      survivors.push(sorted[0]);
    }
  }
  if (losers.length === 0) return { merged: 0 };

  await withDeadlockRetry("recomputePersonLinks", () =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `UPDATE "PersonSource" ps SET "personId" = m."survivor", "updatedAt" = $3
           FROM unnest($1::text[], $2::text[]) AS m("loser","survivor")
          WHERE ps."personId" = m."loser"`,
        losers, survivors, new Date(),
      );
      await tx.$executeRawUnsafe(
        `DELETE FROM "Person" p WHERE p."id" = ANY($1::text[])
            AND NOT EXISTS (SELECT 1 FROM "PersonSource" ps WHERE ps."personId" = p."id")`,
        losers,
      );
    }),
  );
  logger.info("Sync", `People: ${losers.length} duplicate ${losers.length === 1 ? "entry" : "entries"} joined to the person they are`);
  return { merged: losers.length };
}
