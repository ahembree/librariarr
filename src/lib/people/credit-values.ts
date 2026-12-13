import { prisma } from "@/lib/db";
import {
  ANY_CREDIT,
  CREDIT_FIELD_COLUMNS,
  ITEM_CREDIT_FIELDS,
  RESOLVED_PERSON_KEYS,
  SERIES_CAST_FIELD,
  isCreditField,
  rulePersonKeysOf,
} from "@/lib/conditions/credit-fields";
import type { Condition, ConditionGroup } from "@/lib/conditions/types";
import type { CreditKind } from "./person-key";

/**
 * The values the people criteria read (`src/lib/conditions/credit-fields.ts`),
 * attached to candidate rows before the in-memory pass — as Seasons Behind
 * Latest is (`attachSeasonsBehindLatest`), and at the same call sites.
 *
 * Only what the rules ask about is read: the credits of the people the rules
 * name (a person has a few hundred at most, so they are read whole rather than
 * per candidate), and — only for an Is Empty / Is Not Empty rule — which
 * candidates have any credit of that kind.
 *
 * A row the question cannot be answered for gets NO list (null), which every
 * operator reads as "matches nothing, negated or not" (`matchCreditField`) —
 * never an empty list, which is what "credits nobody" looks like and what
 * `Cast is not X` matches:
 *   - a music track (no credits exist for one), and a movie for Series Cast;
 *   - a movie or episode whose credits no sync has read (`creditsSyncedAt`);
 *   - an episode whose show has no stored cast yet, for Series Cast;
 *   - a row that is no stored media item.
 * The evaluability guard keeps a rule set from running at all while rows are
 * unread (`checkCreditsCompleteness`); this is what holds where no guard
 * runs — a plain query, an item in a disabled library.
 */

/** Candidate ids looked up per statement (one array parameter each). */
const FACTS_CHUNK = 10_000;

interface RowFacts {
  type: string;
  libraryId: string;
  seriesKey: string | null;
  /** A sync has written this row's credits. */
  read: boolean;
}

/** What is stored about each candidate: its type, its show, and whether its credits were read. */
async function loadRowFacts(ids: readonly string[]): Promise<Map<string, RowFacts>> {
  const facts = new Map<string, RowFacts>();
  for (let i = 0; i < ids.length; i += FACTS_CHUNK) {
    const rows = await prisma.$queryRawUnsafe<Array<RowFacts & { id: string }>>(
      `SELECT "id", "type"::text AS "type", "libraryId", "seriesKey", ("creditsSyncedAt" IS NOT NULL) AS "read"
         FROM "MediaItem" WHERE "id" = ANY($1::text[])`,
      ids.slice(i, i + FACTS_CHUNK),
    );
    for (const row of rows) facts.set(row.id, row);
  }
  return facts;
}

const FIELD_KIND: Readonly<Record<string, CreditKind>> = { actor: "ACTOR", director: "DIRECTOR", writer: "WRITER" };

/** Every people rule of a tree, enabled or not, at any depth. */
function collectCreditRules(groups: readonly ConditionGroup[]): Condition[] {
  const out: Condition[] = [];
  const walk = (list: readonly ConditionGroup[]) => {
    for (const group of list) {
      for (const rule of group.rules ?? []) if (isCreditField(rule.field)) out.push(rule);
      walk(group.groups ?? []);
    }
  };
  walk(groups);
  return out;
}

interface CandidateRow {
  id?: unknown;
}

function showKey(libraryId: string, seriesKey: string): string {
  return `${libraryId}::${seriesKey}`;
}

/**
 * Set `actorKeys` / `directorKeys` / `writerKeys` / `seriesCastKeys` and
 * `resolvedPersonKeys` on each row (rows carry a media item `id`; a group
 * record carries its representative's). Rows are mutated and returned.
 *
 * A show's cast is one value for the whole show: every stored cast of the
 * row's `seriesKey` in its library, so two entries of one show in a library
 * cannot make its episodes disagree.
 *
 * A list is null where the row cannot be answered for (see the file comment).
 */
export async function attachCreditKeys<T extends object>(rows: T[], groups: ConditionGroup[]): Promise<T[]> {
  const rules = collectCreditRules(groups);
  if (rules.length === 0 || rows.length === 0) return rows;

  const usedFields = new Set(rules.map((rule) => rule.field));
  const needsAny = new Set(
    rules.filter((rule) => rule.operator === "isNull" || rule.operator === "isNotNull").map((rule) => rule.field),
  );
  const ruleKeys = [...new Set(rules.flatMap((rule) => rulePersonKeysOf(rule)))];

  // The people the rules name, and every key those people go by now.
  const named = ruleKeys.length > 0
    ? await prisma.$queryRawUnsafe<Array<{ key: string; personId: string }>>(
        `SELECT "key","personId" FROM "PersonSource" WHERE "key" = ANY($1::text[])`, ruleKeys,
      )
    : [];
  const resolvedKeys = named.map((row) => row.key);
  const personIds = [...new Set(named.map((row) => row.personId))];
  const keysOfPerson = new Map<string, string[]>();
  if (personIds.length > 0) {
    const all = await prisma.$queryRawUnsafe<Array<{ key: string; personId: string }>>(
      `SELECT "key","personId" FROM "PersonSource" WHERE "personId" = ANY($1::text[])`, personIds,
    );
    for (const row of all) {
      if (!keysOfPerson.has(row.personId)) keysOfPerson.set(row.personId, []);
      keysOfPerson.get(row.personId)!.push(row.key);
    }
  }

  const candidates = rows as CandidateRow[];
  const ids = [...new Set(candidates.map((row) => row.id).filter((id): id is string => typeof id === "string"))];
  const usesItemFields = ITEM_CREDIT_FIELDS.some((field) => usedFields.has(field));
  const usesSeriesCast = usedFields.has(SERIES_CAST_FIELD);

  // field → item id → keys.
  const itemKeys = new Map<string, Map<string, Set<string>>>(ITEM_CREDIT_FIELDS.map((field) => [field, new Map()]));
  const add = (field: string, id: string, keys: readonly string[]) => {
    const byItem = itemKeys.get(field)!;
    if (!byItem.has(id)) byItem.set(id, new Set());
    for (const key of keys) byItem.get(id)!.add(key);
  };
  const fieldOfKind = new Map(Object.entries(FIELD_KIND).map(([field, kind]) => [kind, field]));

  if (usesItemFields && personIds.length > 0) {
    const credits = await prisma.$queryRawUnsafe<Array<{ mediaItemId: string; kind: CreditKind; personId: string }>>(
      `SELECT DISTINCT c."mediaItemId", c."kind"::text AS "kind", ps."personId"
         FROM "PersonSource" ps
         JOIN "MediaItemCredit" c ON c."personSourceId" = ps."id"
        WHERE ps."personId" = ANY($1::text[])`,
      personIds,
    );
    for (const credit of credits) {
      const field = fieldOfKind.get(credit.kind);
      if (field) add(field, credit.mediaItemId, keysOfPerson.get(credit.personId) ?? []);
    }
  }
  const anyKinds = ITEM_CREDIT_FIELDS.filter((field) => needsAny.has(field)).map((field) => FIELD_KIND[field]);
  if (anyKinds.length > 0 && ids.length > 0) {
    const present = await prisma.$queryRawUnsafe<Array<{ mediaItemId: string; kind: CreditKind }>>(
      `SELECT DISTINCT c."mediaItemId", c."kind"::text AS "kind"
         FROM "MediaItemCredit" c
        WHERE c."mediaItemId" = ANY($1::text[]) AND c."kind"::text = ANY($2::text[])`,
      ids, anyKinds,
    );
    for (const row of present) {
      const field = fieldOfKind.get(row.kind);
      if (field) add(field, row.mediaItemId, [ANY_CREDIT]);
    }
  } else if (usesItemFields) {
    // Not asked about emptiness: an item crediting one of the rules' people
    // has a credit, which is all a report of its value needs.
    for (const byItem of itemKeys.values()) for (const keys of byItem.values()) keys.add(ANY_CREDIT);
  }

  // Stored facts about every candidate: what it is, and whether it was read.
  const facts = await loadRowFacts(ids);

  // library::seriesKey → keys, for each candidate's show with a stored cast.
  const showKeys = new Map<string, Set<string>>();
  const wantedShows = new Map<string, { libraryId: string; seriesKey: string }>();
  if (usesSeriesCast) {
    for (const fact of facts.values()) {
      if (fact.type === "SERIES" && fact.seriesKey) {
        wantedShows.set(showKey(fact.libraryId, fact.seriesKey), { libraryId: fact.libraryId, seriesKey: fact.seriesKey });
      }
    }
  }
  if (wantedShows.size > 0) {
    // Only the candidates' shows, a slice at a time, joined to their cast:
    // a per-row subquery over every stored show would cost a whole-table scan
    // (and Postgres' JIT) to test one episode.
    const wanted = [...wantedShows.values()];
    for (let i = 0; i < wanted.length; i += FACTS_CHUNK) {
      const slice = wanted.slice(i, i + FACTS_CHUNK);
      const stored = await prisma.$queryRawUnsafe<Array<{ libraryId: string; seriesKey: string; hasCast: boolean }>>(
        `SELECT sc."libraryId", sc."seriesKey", BOOL_OR(c."seriesCastId" IS NOT NULL) AS "hasCast"
           FROM unnest($1::text[], $2::text[]) AS w("libraryId","seriesKey")
           JOIN "SeriesCast" sc ON sc."libraryId" = w."libraryId" AND sc."seriesKey" = w."seriesKey"
           LEFT JOIN "SeriesCredit" c ON c."seriesCastId" = sc."id" AND c."kind" = 'ACTOR'
          GROUP BY sc."libraryId", sc."seriesKey"`,
        slice.map((show) => show.libraryId), slice.map((show) => show.seriesKey),
      );
      for (const show of stored) {
        showKeys.set(showKey(show.libraryId, show.seriesKey), new Set(show.hasCast ? [ANY_CREDIT] : []));
      }
    }
    if (personIds.length > 0) {
      const casts = await prisma.$queryRawUnsafe<Array<{ libraryId: string; seriesKey: string; personId: string }>>(
        `SELECT DISTINCT sc."libraryId", sc."seriesKey", ps."personId"
           FROM "PersonSource" ps
           JOIN "SeriesCredit" c ON c."personSourceId" = ps."id"
           JOIN "SeriesCast" sc ON sc."id" = c."seriesCastId"
          WHERE ps."personId" = ANY($1::text[]) AND c."kind" = 'ACTOR'`,
        personIds,
      );
      for (const cast of casts) {
        const keys = showKeys.get(showKey(cast.libraryId, cast.seriesKey));
        if (keys) for (const key of keysOfPerson.get(cast.personId) ?? []) keys.add(key);
      }
    }
  }

  for (const row of rows) {
    const record = row as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id : "";
    const fact = facts.get(id);
    // An item's own credits: a movie or an episode a sync has read.
    const itemAnswerable = !!fact && fact.read && (fact.type === "MOVIE" || fact.type === "SERIES");
    for (const field of ITEM_CREDIT_FIELDS) {
      record[CREDIT_FIELD_COLUMNS[field]] = itemAnswerable ? [...(itemKeys.get(field)!.get(id) ?? [])] : null;
    }
    // Its show's cast: an episode of a show whose cast is stored.
    const cast = fact && fact.type === "SERIES" && fact.seriesKey ? showKeys.get(showKey(fact.libraryId, fact.seriesKey)) : undefined;
    record[CREDIT_FIELD_COLUMNS[SERIES_CAST_FIELD]] = cast ? [...cast] : null;
    record[RESOLVED_PERSON_KEYS] = resolvedKeys;
  }
  return rows;
}

/**
 * Per enabled server, how many of its movies or episodes (`type`) in an
 * enabled library have never had their credits written — a row from before
 * credits existed, or a new item whose detail fetch failed. Their cast and
 * crew read as empty until a full sync reads them. `serverIds` limits the
 * count to those servers (a rule set's); empty or omitted means every server.
 */
export async function countPendingCredits(
  userId: string,
  type: "MOVIE" | "SERIES",
  serverIds?: readonly string[],
): Promise<Array<{ name: string; pending: number }>> {
  const scoped = serverIds && serverIds.length > 0;
  const rows = await prisma.$queryRawUnsafe<Array<{ name: string; pending: bigint }>>(
    `SELECT s."name", COUNT(*) AS "pending"
       FROM "MediaItem" mi
       JOIN "Library" l ON l."id" = mi."libraryId"
       JOIN "MediaServer" s ON s."id" = l."mediaServerId"
      WHERE s."userId" = $1 AND s."enabled" AND l."enabled"
        AND mi."type"::text = $2
        AND mi."creditsSyncedAt" IS NULL
        ${scoped ? `AND s."id" = ANY($3::text[])` : ""}
      GROUP BY s."id", s."name"
      ORDER BY s."name"`,
    userId, type, ...(scoped ? [[...serverIds!]] : []),
  );
  return rows.map((row) => ({ name: row.name, pending: Number(row.pending) }));
}

/**
 * Per enabled server, how many shows of its enabled libraries have episodes
 * stored but no stored cast yet (`SeriesCast`): a show from before casts were
 * stored, read by the next full sync. Scoped like `countPendingCredits`.
 */
export async function countShowsWithoutCast(
  userId: string,
  serverIds?: readonly string[],
): Promise<Array<{ name: string; pending: number }>> {
  const scoped = serverIds && serverIds.length > 0;
  const rows = await prisma.$queryRawUnsafe<Array<{ name: string; pending: bigint }>>(
    `SELECT s."name", COUNT(*) AS "pending"
       FROM (
         SELECT DISTINCT mi."libraryId", mi."seriesKey"
           FROM "MediaItem" mi
          WHERE mi."type" = 'SERIES' AND mi."seriesKey" IS NOT NULL
       ) shows
       JOIN "Library" l ON l."id" = shows."libraryId"
       JOIN "MediaServer" s ON s."id" = l."mediaServerId"
       LEFT JOIN "SeriesCast" sc ON sc."libraryId" = shows."libraryId" AND sc."seriesKey" = shows."seriesKey"
      WHERE s."userId" = $1 AND s."enabled" AND l."enabled" AND sc."id" IS NULL
        ${scoped ? `AND s."id" = ANY($2::text[])` : ""}
      GROUP BY s."id", s."name"
      ORDER BY s."name"`,
    userId, ...(scoped ? [[...serverIds!]] : []),
  );
  return rows.map((row) => ({ name: row.name, pending: Number(row.pending) }));
}

/** Most names one cell of a people column lists. */
export const CREDIT_COLUMN_NAMES = 25;

/**
 * The names behind the people criteria, for the Query table's columns: per
 * row, who is credited under each of `fields` — the row's own cast, directors
 * and writers, and its show's cast — in the servers' order. Rows are media
 * item ids with the library and series key that place a show.
 */
export async function loadCreditNames(
  rows: ReadonlyArray<{ id: string; libraryId?: string | null; seriesKey?: string | null }>,
  fields: readonly string[],
): Promise<Map<string, Record<string, string[]>>> {
  const out = new Map<string, Record<string, string[]>>();
  const wanted = fields.filter(isCreditField);
  if (wanted.length === 0 || rows.length === 0) return out;
  const entry = (id: string) => {
    if (!out.has(id)) out.set(id, {});
    return out.get(id)!;
  };
  const push = (id: string, field: string, name: string) => {
    const names = (entry(id)[field] ??= []);
    if (names.length < CREDIT_COLUMN_NAMES && !names.includes(name)) names.push(name);
  };

  const kinds = ITEM_CREDIT_FIELDS.filter((field) => wanted.includes(field)).map((field) => FIELD_KIND[field]);
  if (kinds.length > 0) {
    const fieldOfKind = new Map(Object.entries(FIELD_KIND).map(([field, kind]) => [kind, field]));
    const credits = await prisma.$queryRawUnsafe<Array<{ mediaItemId: string; kind: CreditKind; name: string }>>(
      `SELECT c."mediaItemId", c."kind"::text AS "kind", ps."name"
         FROM "MediaItemCredit" c
         JOIN "PersonSource" ps ON ps."id" = c."personSourceId"
        WHERE c."mediaItemId" = ANY($1::text[]) AND c."kind"::text = ANY($2::text[])
        ORDER BY c."mediaItemId", c."kind", c."position"`,
      rows.map((row) => row.id), kinds,
    );
    for (const credit of credits) push(credit.mediaItemId, fieldOfKind.get(credit.kind)!, credit.name);
  }

  if (wanted.includes(SERIES_CAST_FIELD)) {
    const shows = rows.filter((row) => row.libraryId && row.seriesKey);
    if (shows.length > 0) {
      const casts = await prisma.$queryRawUnsafe<Array<{ libraryId: string; seriesKey: string; name: string }>>(
        `SELECT sc."libraryId", sc."seriesKey", ps."name"
           FROM "SeriesCast" sc
           JOIN "SeriesCredit" c ON c."seriesCastId" = sc."id"
           JOIN "PersonSource" ps ON ps."id" = c."personSourceId"
          WHERE sc."libraryId" = ANY($1::text[]) AND sc."seriesKey" = ANY($2::text[]) AND c."kind" = 'ACTOR'
          ORDER BY sc."id", c."position"`,
        [...new Set(shows.map((row) => row.libraryId as string))],
        [...new Set(shows.map((row) => row.seriesKey as string))],
      );
      const namesOfShow = new Map<string, string[]>();
      for (const cast of casts) {
        const key = showKey(cast.libraryId, cast.seriesKey);
        if (!namesOfShow.has(key)) namesOfShow.set(key, []);
        namesOfShow.get(key)!.push(cast.name);
      }
      for (const row of shows) {
        for (const name of namesOfShow.get(showKey(row.libraryId as string, row.seriesKey as string)) ?? []) {
          push(row.id, SERIES_CAST_FIELD, name);
        }
      }
    }
  }
  return out;
}
