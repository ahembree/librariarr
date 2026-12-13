import { prisma } from "@/lib/db";
import { escapeLike } from "@/lib/filters/escape-like";
import { isCreditKind, normalizePersonName, type CreditKind } from "./person-key";
import type { TitleCredit } from "./types";

export type { TitleCredit } from "./types";

/**
 * Reading people: what a person is credited on, within the servers a request
 * is scoped to. Behind the person page (`/api/people/[id]`), the `personId`
 * filter of the Movies and Series listings, and the rule builder's picker.
 *
 * A person is every identity the linking pass joined (`PersonSource.personId`),
 * so each read goes person → sources → credits.
 */

/** `?creditKind=` as a kind, or null for none or anything else. */
export function parseCreditKind(value: string | null | undefined): CreditKind | null {
  return isCreditKind(value) ? value : null;
}

const KIND_ORDER: Record<CreditKind, number> = { ACTOR: 0, DIRECTOR: 1, WRITER: 2 };

function sortCredits(credits: TitleCredit[]): TitleCredit[] {
  return credits.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
}

function kindClause(kind: CreditKind | null, param: number): string {
  return kind ? `AND c."kind" = $${param}::"CreditKind"` : "";
}

export interface PersonMovieCredits {
  /** The credited rows themselves. */
  itemIds: string[];
  /** Their dedup keys: every copy of a credited movie is that movie. */
  dedupKeys: string[];
  /** How the person is credited on a movie row (by its dedup key, else its id). */
  creditsOf(row: { id: string; dedupKey: string | null }): TitleCredit[];
  /** Distinct movies. */
  count: number;
  kinds: Set<CreditKind>;
}

/** The movies a person is credited on, on the given servers. */
export async function loadPersonMovieCredits(
  personId: string,
  serverIds: readonly string[],
  kind: CreditKind | null = null,
): Promise<PersonMovieCredits> {
  const rows = serverIds.length === 0 ? [] : await prisma.$queryRawUnsafe<
    Array<{ id: string; dedupKey: string | null; kind: CreditKind; character: string | null }>
  >(
    `SELECT mi."id", mi."dedupKey", c."kind"::text AS "kind", c."character"
       FROM "PersonSource" ps
       JOIN "MediaItemCredit" c ON c."personSourceId" = ps."id"
       JOIN "MediaItem" mi ON mi."id" = c."mediaItemId"
       JOIN "Library" l ON l."id" = mi."libraryId"
      WHERE ps."personId" = $1 AND mi."type" = 'MOVIE' AND l."mediaServerId" = ANY($2::text[])
        ${kindClause(kind, 3)}
      ORDER BY c."kind", c."position", mi."id"`,
    personId, [...serverIds], ...(kind ? [kind] : []),
  );

  const byTitle = new Map<string, TitleCredit[]>();
  const itemIds = new Set<string>();
  const dedupKeys = new Set<string>();
  const kinds = new Set<CreditKind>();
  for (const row of rows) {
    itemIds.add(row.id);
    if (row.dedupKey) dedupKeys.add(row.dedupKey);
    kinds.add(row.kind);
    const title = row.dedupKey ? `k:${row.dedupKey}` : `i:${row.id}`;
    const credits = byTitle.get(title) ?? [];
    // One line per kind: a second copy of the film, or a second part in it,
    // adds nothing a card can show.
    const existing = credits.find((credit) => credit.kind === row.kind);
    if (!existing) credits.push({ kind: row.kind, character: row.character, episodeCount: null });
    else if (!existing.character && row.character) existing.character = row.character;
    byTitle.set(title, credits);
  }
  for (const credits of byTitle.values()) sortCredits(credits);
  return {
    itemIds: [...itemIds],
    dedupKeys: [...dedupKeys],
    creditsOf: (row) => byTitle.get(row.dedupKey ? `k:${row.dedupKey}` : `i:${row.id}`) ?? byTitle.get(`i:${row.id}`) ?? [],
    count: byTitle.size,
    kinds,
  };
}

export interface PersonSeriesCredits {
  /** `seriesKey` → how the person is credited on that show. */
  bySeriesKey: Map<string, TitleCredit[]>;
  kinds: Set<CreditKind>;
}

/**
 * The shows a person is credited on, on the given servers: on the show itself
 * (its cast), or on some of its episodes (a guest part, an episode directed).
 * Per kind the show's own credit wins: a regular is not also listed as a guest
 * of the episodes that repeat the cast. Only shows with a stored episode.
 */
export async function loadPersonSeriesCredits(
  personId: string,
  serverIds: readonly string[],
  kind: CreditKind | null = null,
): Promise<PersonSeriesCredits> {
  const bySeriesKey = new Map<string, TitleCredit[]>();
  const kinds = new Set<CreditKind>();
  if (serverIds.length === 0) return { bySeriesKey, kinds };
  const args = [personId, [...serverIds], ...(kind ? [kind] : [])];
  const [showRows, episodeRows] = await Promise.all([
    prisma.$queryRawUnsafe<Array<{ seriesKey: string; kind: CreditKind; character: string | null }>>(
      `SELECT sc."seriesKey", c."kind"::text AS "kind", c."character"
         FROM "PersonSource" ps
         JOIN "SeriesCredit" c ON c."personSourceId" = ps."id"
         JOIN "SeriesCast" sc ON sc."id" = c."seriesCastId"
         JOIN "Library" l ON l."id" = sc."libraryId"
        WHERE ps."personId" = $1 AND l."mediaServerId" = ANY($2::text[])
          ${kindClause(kind, 3)}
        ORDER BY sc."seriesKey", c."kind", c."position"`,
      ...args,
    ),
    prisma.$queryRawUnsafe<Array<{ seriesKey: string; kind: CreditKind; episodes: number; characters: string[] | null }>>(
      `SELECT mi."seriesKey", c."kind"::text AS "kind",
              COUNT(DISTINCT COALESCE(mi."dedupKey", mi."id"))::int AS "episodes",
              array_agg(DISTINCT c."character") FILTER (WHERE c."character" IS NOT NULL) AS "characters"
         FROM "PersonSource" ps
         JOIN "MediaItemCredit" c ON c."personSourceId" = ps."id"
         JOIN "MediaItem" mi ON mi."id" = c."mediaItemId"
         JOIN "Library" l ON l."id" = mi."libraryId"
        WHERE ps."personId" = $1 AND mi."type" = 'SERIES' AND mi."seriesKey" IS NOT NULL
          AND l."mediaServerId" = ANY($2::text[])
          ${kindClause(kind, 3)}
        GROUP BY mi."seriesKey", c."kind"
        ORDER BY mi."seriesKey", c."kind"`,
      ...args,
    ),
  ]);

  for (const row of showRows) {
    const credits = bySeriesKey.get(row.seriesKey) ?? [];
    const existing = credits.find((credit) => credit.kind === row.kind);
    if (!existing) credits.push({ kind: row.kind, character: row.character, episodeCount: null });
    else if (!existing.character && row.character) existing.character = row.character;
    bySeriesKey.set(row.seriesKey, credits);
  }
  const hasEpisodeCredit = new Set<string>();
  for (const row of episodeRows) {
    hasEpisodeCredit.add(row.seriesKey);
    const credits = bySeriesKey.get(row.seriesKey) ?? [];
    if (!credits.some((credit) => credit.kind === row.kind)) {
      const characters = row.characters ?? [];
      credits.push({ kind: row.kind, character: characters.length === 1 ? characters[0] : null, episodeCount: row.episodes });
    }
    bySeriesKey.set(row.seriesKey, credits);
  }

  // A stored show with no stored episode (every episode since removed) is not
  // a show any listing has.
  const showOnly = [...bySeriesKey.keys()].filter((key) => !hasEpisodeCredit.has(key));
  if (showOnly.length > 0) {
    const present = await prisma.$queryRawUnsafe<Array<{ seriesKey: string }>>(
      `SELECT DISTINCT mi."seriesKey"
         FROM "MediaItem" mi
         JOIN "Library" l ON l."id" = mi."libraryId"
        WHERE mi."type" = 'SERIES' AND mi."seriesKey" = ANY($1::text[]) AND l."mediaServerId" = ANY($2::text[])`,
      showOnly, [...serverIds],
    );
    const kept = new Set(present.map((row) => row.seriesKey));
    for (const key of showOnly) if (!kept.has(key)) bySeriesKey.delete(key);
  }
  for (const credits of bySeriesKey.values()) {
    sortCredits(credits);
    for (const credit of credits) kinds.add(credit.kind);
  }
  return { bySeriesKey, kinds };
}

/**
 * Where a photo of the person can be read from: one of their credits whose
 * identity carries a photo, as the query of `/api/media/<itemId>/image`.
 * A credit on a movie or episode first, else one on a show (through one of its
 * episodes, which names the library and the show).
 */
export async function loadPersonImagePath(personId: string, serverIds: readonly string[]): Promise<string | null> {
  if (serverIds.length === 0) return null;
  const item = await prisma.$queryRawUnsafe<Array<{ itemId: string; kind: CreditKind; position: number }>>(
    `SELECT c."mediaItemId" AS "itemId", c."kind"::text AS "kind", c."position"
       FROM "PersonSource" ps
       JOIN "MediaItemCredit" c ON c."personSourceId" = ps."id"
       JOIN "MediaItem" mi ON mi."id" = c."mediaItemId"
       JOIN "Library" l ON l."id" = mi."libraryId"
      WHERE ps."personId" = $1 AND ps."thumb" IS NOT NULL AND l."mediaServerId" = ANY($2::text[])
      ORDER BY c."kind", mi."id", c."position"
      LIMIT 1`,
    personId, [...serverIds],
  );
  if (item[0]) return `/api/media/${item[0].itemId}/image?type=credit&kind=${item[0].kind}&index=${item[0].position}`;
  const show = await prisma.$queryRawUnsafe<Array<{ itemId: string; kind: CreditKind; position: number }>>(
    `SELECT e."id" AS "itemId", c."kind"::text AS "kind", c."position"
       FROM "PersonSource" ps
       JOIN "SeriesCredit" c ON c."personSourceId" = ps."id"
       JOIN "SeriesCast" sc ON sc."id" = c."seriesCastId"
       JOIN "Library" l ON l."id" = sc."libraryId"
       JOIN LATERAL (
         SELECT mi."id" FROM "MediaItem" mi
          WHERE mi."type" = 'SERIES' AND mi."seriesKey" = sc."seriesKey"
            AND mi."libraryId" = sc."libraryId" AND mi."grandparentRatingKey" = sc."showRatingKey"
          ORDER BY mi."id" LIMIT 1
       ) e ON TRUE
      WHERE ps."personId" = $1 AND ps."thumb" IS NOT NULL AND l."mediaServerId" = ANY($2::text[])
      ORDER BY c."kind", sc."id", c."position"
      LIMIT 1`,
    personId, [...serverIds],
  );
  if (show[0]) return `/api/media/${show[0].itemId}/image?type=seriesCredit&kind=${show[0].kind}&index=${show[0].position}`;
  return null;
}

export interface PersonSummary {
  id: string;
  name: string;
}

/** The person, when they have an identity at all. */
export async function loadPerson(personId: string): Promise<PersonSummary | null> {
  const rows = await prisma.$queryRawUnsafe<PersonSummary[]>(`SELECT "id","name" FROM "Person" WHERE "id" = $1`, personId);
  return rows[0] ?? null;
}

/** The identity keys of a person: what a rule stores to name them. */
export async function loadPersonKeys(personIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (personIds.length === 0) return out;
  const rows = await prisma.$queryRawUnsafe<Array<{ personId: string; key: string }>>(
    `SELECT "personId","key" FROM "PersonSource" WHERE "personId" = ANY($1::text[]) ORDER BY "key"`,
    [...personIds],
  );
  for (const row of rows) {
    if (!out.has(row.personId)) out.set(row.personId, []);
    out.get(row.personId)!.push(row.key);
  }
  return out;
}

const CREDIT_COUNTS_SQL = `
  SELECT ps."personId", COUNT(*)::int AS "credits"
    FROM "PersonSource" ps
    JOIN (
      SELECT c."personSourceId", l."mediaServerId"
        FROM "MediaItemCredit" c
        JOIN "MediaItem" mi ON mi."id" = c."mediaItemId"
        JOIN "Library" l ON l."id" = mi."libraryId"
      UNION ALL
      SELECT c."personSourceId", l."mediaServerId"
        FROM "SeriesCredit" c
        JOIN "SeriesCast" sc ON sc."id" = c."seriesCastId"
        JOIN "Library" l ON l."id" = sc."libraryId"
    ) credit ON credit."personSourceId" = ps."id"
   WHERE ps."personId" = ANY($1::text[]) AND credit."mediaServerId" = ANY($2::text[])
   GROUP BY ps."personId"`;

/** How many credits each person holds on the given servers (absent: none). */
async function countCredits(personIds: readonly string[], serverIds: readonly string[]): Promise<Map<string, number>> {
  if (personIds.length === 0 || serverIds.length === 0) return new Map();
  const rows = await prisma.$queryRawUnsafe<Array<{ personId: string; credits: number }>>(
    CREDIT_COUNTS_SQL, [...personIds], [...serverIds],
  );
  return new Map(rows.map((row) => [row.personId, row.credits]));
}

export interface SameNamePerson {
  id: string;
  name: string;
  creditCount: number;
}

/**
 * The OTHER people who share a name with this one and hold a credit on the
 * given servers: different people as far as the evidence goes, listed so a
 * reader looking for a namesake can reach them.
 */
export async function loadSameNamePeople(personId: string, serverIds: readonly string[]): Promise<SameNamePerson[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ id: string; name: string }>>(
    `SELECT DISTINCT p."id", p."name"
       FROM "PersonSource" mine
       JOIN "PersonSource" other ON other."nameKey" = mine."nameKey" AND other."personId" <> mine."personId"
       JOIN "Person" p ON p."id" = other."personId"
      WHERE mine."personId" = $1 AND mine."nameKey" <> ''`,
    personId,
  );
  const counts = await countCredits(rows.map((row) => row.id), serverIds);
  return rows
    .map((row) => ({ id: row.id, name: row.name, creditCount: counts.get(row.id) ?? 0 }))
    .filter((row) => row.creditCount > 0)
    .sort((a, b) => b.creditCount - a.creditCount || a.id.localeCompare(b.id));
}

export interface PersonSearchResult {
  id: string;
  name: string;
  /** The identity keys a rule stores for this person. */
  keys: string[];
  creditCount: number;
  /** A few titles they are credited on, to tell namesakes apart. */
  knownFor: string[];
}

/** Most people a name search keeps, most credited first, before counting their credits on the servers asked about. */
const SEARCH_CANDIDATES = 300;
export const PERSON_SEARCH_MAX_LIMIT = 50;
const KNOWN_FOR_TITLES = 3;

/**
 * People whose name contains `query`, most credited first, on the given
 * servers. Each result carries its identity keys and a few titles.
 */
export async function searchPeople(
  query: string,
  serverIds: readonly string[],
  limit: number,
): Promise<PersonSearchResult[]> {
  const needle = normalizePersonName(query);
  if (!needle || serverIds.length === 0) return [];
  // `escapeLike`: the name is a LIKE pattern, so a literal `%` or `_` in it
  // must not act as a wildcard.
  //
  // Every match is ranked by how many credits it holds before the list is
  // cut, so a much-credited person is never dropped for a common part of a
  // name; an exact name leads. This first count is of every credit, read
  // from the two credit indexes alone (measured on 80,000 people and 1.8 M
  // credits, 22,000 names matching: 230 ms, against 1.1 s when each credit
  // is joined to its server here). The servers asked about are applied to
  // the candidates kept.
  const candidates = await prisma.$queryRawUnsafe<Array<{ id: string; name: string }>>(
    `WITH "matched" AS (
       SELECT ps."id", ps."personId", (ps."nameKey" = $2) AS "exact"
         FROM "PersonSource" ps
        WHERE ps."nameKey" LIKE '%' || $1 || '%'
     ), "credit" AS (
       SELECT c."personSourceId" AS "id", COUNT(*) AS "n" FROM "MediaItemCredit" c
        WHERE c."personSourceId" IN (SELECT "id" FROM "matched") GROUP BY 1
       UNION ALL
       SELECT c."personSourceId", COUNT(*) FROM "SeriesCredit" c
        WHERE c."personSourceId" IN (SELECT "id" FROM "matched") GROUP BY 1
     ), "counted" AS (
       SELECT m."personId", BOOL_OR(m."exact") AS "exact", SUM(cr."n") AS "credits"
         FROM "matched" m
         JOIN "credit" cr ON cr."id" = m."id"
        GROUP BY m."personId"
     )
     SELECT p."id", p."name"
       FROM "counted" c
       JOIN "Person" p ON p."id" = c."personId"
      ORDER BY c."exact" DESC, c."credits" DESC, p."name", p."id"
      LIMIT $3`,
    escapeLike(needle), needle, SEARCH_CANDIDATES,
  );
  const counts = await countCredits(candidates.map((row) => row.id), serverIds);
  const ranked = candidates
    .map((row) => ({ ...row, creditCount: counts.get(row.id) ?? 0 }))
    .filter((row) => row.creditCount > 0)
    .sort((a, b) =>
      Number(normalizePersonName(b.name) === needle) - Number(normalizePersonName(a.name) === needle)
      || b.creditCount - a.creditCount
      || a.name.localeCompare(b.name)
      || a.id.localeCompare(b.id))
    .slice(0, Math.max(1, Math.min(limit, PERSON_SEARCH_MAX_LIMIT)));
  if (ranked.length === 0) return [];

  const ids = ranked.map((row) => row.id);
  const [keys, titles] = await Promise.all([
    loadPersonKeys(ids),
    prisma.$queryRawUnsafe<Array<{ personId: string; title: string }>>(
      `SELECT t."personId", t."title"
         FROM (
           SELECT u."personId", u."title",
                  ROW_NUMBER() OVER (PARTITION BY u."personId" ORDER BY u."plays" DESC, u."title") AS "rank"
             FROM (
               SELECT x."personId", x."title", MAX(x."plays") AS "plays"
                 FROM (
                   SELECT ps."personId",
                          CASE WHEN mi."type" = 'SERIES' THEN COALESCE(mi."parentTitle", mi."title") ELSE mi."title" END AS "title",
                          mi."playCount" AS "plays"
                     FROM "PersonSource" ps
                     JOIN "MediaItemCredit" c ON c."personSourceId" = ps."id"
                     JOIN "MediaItem" mi ON mi."id" = c."mediaItemId"
                     JOIN "Library" l ON l."id" = mi."libraryId"
                    WHERE ps."personId" = ANY($1::text[]) AND l."mediaServerId" = ANY($2::text[])
                   UNION ALL
                   SELECT ps."personId", e."title", e."plays"
                     FROM "PersonSource" ps
                     JOIN "SeriesCredit" c ON c."personSourceId" = ps."id"
                     JOIN "SeriesCast" sc ON sc."id" = c."seriesCastId"
                     JOIN "Library" l ON l."id" = sc."libraryId"
                     JOIN LATERAL (
                       SELECT mi."parentTitle" AS "title", mi."playCount" AS "plays"
                         FROM "MediaItem" mi
                        WHERE mi."type" = 'SERIES' AND mi."seriesKey" = sc."seriesKey"
                          AND mi."libraryId" = sc."libraryId" AND mi."parentTitle" IS NOT NULL
                        ORDER BY mi."id" LIMIT 1
                     ) e ON TRUE
                    WHERE ps."personId" = ANY($1::text[]) AND l."mediaServerId" = ANY($2::text[])
                 ) x
                GROUP BY x."personId", x."title"
             ) u
         ) t
        WHERE t."rank" <= $3
        ORDER BY t."personId", t."rank"`,
      ids, [...serverIds], KNOWN_FOR_TITLES,
    ),
  ]);
  const knownFor = new Map<string, string[]>();
  for (const row of titles) {
    if (!knownFor.has(row.personId)) knownFor.set(row.personId, []);
    knownFor.get(row.personId)!.push(row.title);
  }
  return ranked.map((row) => ({
    id: row.id,
    name: row.name,
    keys: keys.get(row.id) ?? [],
    creditCount: row.creditCount,
    knownFor: knownFor.get(row.id) ?? [],
  }));
}
