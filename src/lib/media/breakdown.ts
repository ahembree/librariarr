import { prisma } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import type { DimensionMeta } from "@/lib/dashboard/custom-dimensions";
import { escapeSqlLiteral } from "./sql-literal";
import { PLAYS_FROM, playLabelSql, playWhereSql, type PlayFilter } from "./play-scope";

type BreakdownRow = { value: string | null; type: string; _count: number };

// Defense-in-depth: allowlisted column names for raw SQL queries.
// Values from DIMENSION_REGISTRY are hardcoded, but validating here prevents
// accidental SQL injection if a future registry entry contains special characters.
const ALLOWED_MEDIA_ITEM_COLUMNS = new Set([
  "resolution", "videoCodec", "dynamicRange", "videoProfile", "videoFrameRate",
  "videoBitDepth", "scanType", "aspectRatio", "videoBitrate", "audioCodec",
  "audioChannels", "audioProfile", "audioSamplingRate", "audioBitrate",
  "contentRating", "genres", "year", "studio", "countries", "container",
  "fileSize", "duration", "addedAt", "lastPlayedAt", "originallyAvailableAt",
  "rating", "audienceRating", "playCount",
  "imdbRating", "tmdbRating", "rtCriticRating", "rtAudienceRating",
]);
const ALLOWED_STREAM_COLUMNS = new Set(["language"]);

function assertAllowedColumn(column: string, allowed: Set<string>): void {
  if (!allowed.has(column)) {
    throw new Error(`Disallowed column name in raw SQL: ${column}`);
  }
}

const LIBRARY_TYPES = new Set(["MOVIE", "SERIES", "MUSIC"]);

/**
 * The media types none of `metas` applies to (`excludeTypes`: a music track has
 * no video codec or resolution). Their rows hold NULL in the column; counted,
 * they would make a Video Codec card's "Unknown" bucket the library's track
 * count. Validated against `LibraryType` because the SQL form below is
 * spliced into a statement.
 */
function excludedTypes(...metas: DimensionMeta[]): string[] {
  return [...new Set(metas.flatMap((m) => m.excludeTypes ?? []))].filter((t) => LIBRARY_TYPES.has(t));
}

/** `AND mi.type NOT IN (…)` for the types `metas` exclude, or "" when none. */
export function excludedTypesSql(...metas: DimensionMeta[]): string {
  const types = excludedTypes(...metas);
  return types.length > 0
    ? `AND mi.type NOT IN (${types.map((t) => `'${t}'::"LibraryType"`).join(", ")})`
    : "";
}

/**
 * `AND mi.id = ANY($n::text[])` restricting a raw statement to `itemIds` (a
 * user page's card: the items one account played), with the array appended to
 * `params` as one parameter; "" when every item counts.
 */
export function itemRestrictionSql(itemIds: readonly string[] | null | undefined, params: unknown[]): string {
  if (!itemIds) return "";
  params.push(itemIds);
  return `AND mi.id = ANY($${params.length}::text[])`;
}

/**
 * Compute a single-dimension distribution over the given servers. Shared by
 * `GET /api/media/stats/custom` and the AI analysis `get_breakdown` tool so the
 * six aggregation strategies (direct / value_map / json_unnest / numeric_bucket
 * / stream_group / date_bucket) can't drift.
 */
export function computeBreakdown(
  meta: DimensionMeta,
  serverIds: string[],
  dedupEnabled: boolean,
  /** Count only these items (a user page's card); null or absent counts every item. */
  itemIds: readonly string[] | null = null,
  /** For a play dimension: which plays count (a user page's account, Tracearr only). */
  plays: PlayFilter = {},
): Promise<BreakdownRow[]> {
  const excluded = excludedTypes(meta);
  const serverFilter = {
    library: { mediaServerId: { in: serverIds } },
    ...(dedupEnabled ? { dedupCanonical: true } : {}),
    ...(excluded.length > 0 ? { type: { notIn: excluded as ("MOVIE" | "SERIES" | "MUSIC")[] } } : {}),
  };
  // Every raw query below ends its WHERE with this, the SQL form of the same
  // exclusion, after its own dedup clause.
  const typeClause = excludedTypesSql(meta);

  // A list of items goes to a statement as one array parameter, so the
  // Prisma groupBy (which would bind every id) gives way to its SQL twin.
  const direct = (): Promise<BreakdownRow[]> =>
    itemIds ? queryDirectRaw(meta.dbField, serverIds, typeClause, itemIds) : queryDirect(meta.dbField, serverFilter);

  switch (meta.category) {
    case "direct":
      return direct();
    case "value_map":
      return direct().then((rows) => remapValues(rows, meta.valueMapFn!));
    case "json_unnest":
      return queryJsonUnnest(meta.dbField, serverIds, dedupEnabled, typeClause, itemIds);
    case "numeric_bucket":
      return queryNumericBucket(meta.dbField, meta.nullLabel, meta.bucketConfig!.ranges, serverIds, dedupEnabled, typeClause, itemIds);
    case "stream_group":
      return queryStreamGroup(meta.streamType!, meta.streamField!, meta.nullLabel, serverIds, dedupEnabled, typeClause, itemIds);
    case "date_bucket":
      return queryDateBucket(meta.dbField, meta.nullLabel, meta.dateBucketGranularity!, serverIds, dedupEnabled, typeClause, itemIds);
    case "play":
    case "play_date":
      return queryPlays(meta, serverIds, plays);
  }
}

/**
 * A play dimension's distribution: plays (not items) per value and media
 * type. Dedup never applies — each play is its own — and a value map
 * (Streamed Resolution) is applied to the grouped values.
 */
async function queryPlays(meta: DimensionMeta, serverIds: string[], plays: PlayFilter): Promise<BreakdownRow[]> {
  const params: unknown[] = [];
  const where = playWhereSql(serverIds, plays, params);
  const rows = await prisma.$queryRawUnsafe<BreakdownRow[]>(
    `SELECT ${playLabelSql(meta)} AS "value", mi.type::text AS "type", COUNT(*)::int AS "_count"
     FROM ${PLAYS_FROM}
     WHERE ${where}
     GROUP BY 1, 2
     ORDER BY "_count" DESC`,
    ...params,
  );
  return meta.valueMapFn ? remapValues(rows, meta.valueMapFn) : rows;
}

async function queryDirect(
  dbField: string,
  serverFilter: Record<string, unknown>
): Promise<BreakdownRow[]> {
  const grouped = await prisma.mediaItem.groupBy({
    by: [dbField as "resolution", "type"],
    where: serverFilter,
    _count: true,
  });

  return grouped.map((row) => ({
    value: row[dbField as keyof typeof row] != null ? String(row[dbField as keyof typeof row]) : null,
    type: row.type,
    _count: row._count,
  }));
}

/** `queryDirect` in SQL over the given items only (dedup never applies to one account's plays). */
async function queryDirectRaw(
  dbField: string,
  serverIds: string[],
  typeClause: string,
  itemIds: readonly string[],
): Promise<BreakdownRow[]> {
  assertAllowedColumn(dbField, ALLOWED_MEDIA_ITEM_COLUMNS);
  const params: unknown[] = [serverIds];
  const itemClause = itemRestrictionSql(itemIds, params);
  return prisma.$queryRawUnsafe<BreakdownRow[]>(
    `SELECT mi."${dbField}"::text AS "value", mi.type::text AS "type", COUNT(*)::int AS "_count"
     FROM "MediaItem" mi
     JOIN "Library" l ON mi."libraryId" = l.id
     WHERE l."mediaServerId" = ANY($1)
       ${itemClause}
       ${typeClause}
     GROUP BY mi."${dbField}", mi.type`,
    ...params,
  );
}

/** A direct breakdown's rows through a dimension's value map, re-aggregated. */
function remapValues(raw: BreakdownRow[], mapFn: (raw: string | null) => string): BreakdownRow[] {
  const agg = new Map<string, Map<string, number>>();
  for (const row of raw) {
    const mapped = mapFn(row.value);
    const typeMap = agg.get(mapped) ?? new Map<string, number>();
    typeMap.set(row.type, (typeMap.get(row.type) ?? 0) + row._count);
    agg.set(mapped, typeMap);
  }

  const result: BreakdownRow[] = [];
  for (const [value, typeMap] of agg) {
    for (const [type, count] of typeMap) {
      result.push({ value, type, _count: count });
    }
  }
  return result;
}

async function queryJsonUnnest(
  dbField: string,
  serverIds: string[],
  dedupEnabled: boolean,
  typeClause: string,
  itemIds: readonly string[] | null,
): Promise<BreakdownRow[]> {
  assertAllowedColumn(dbField, ALLOWED_MEDIA_ITEM_COLUMNS);
  return prisma.$queryRaw<BreakdownRow[]>`
    SELECT g.val AS "value", mi.type::text AS "type",
      COUNT(DISTINCT COALESCE(CASE WHEN mi.type = 'SERIES' THEN mi."seriesKey" END, mi."parentTitle", mi.id))::int AS "_count"
    FROM "MediaItem" mi
    JOIN "Library" l ON mi."libraryId" = l.id
    CROSS JOIN LATERAL jsonb_array_elements_text(mi.${Prisma.raw(`"${dbField}"`)}) AS g(val)
    WHERE l."mediaServerId" IN (${Prisma.join(serverIds)})
      AND mi.${Prisma.raw(`"${dbField}"`)} IS NOT NULL
      AND jsonb_typeof(mi.${Prisma.raw(`"${dbField}"`)}) = 'array'
      ${dedupEnabled ? Prisma.sql`AND mi."dedupCanonical" = true` : Prisma.empty}
      ${itemIds ? Prisma.sql`AND mi.id = ANY(${[...itemIds]}::text[])` : Prisma.empty}
      ${Prisma.raw(typeClause)}
    GROUP BY g.val, mi.type
    ORDER BY "_count" DESC
  `;
}

async function queryNumericBucket(
  dbField: string,
  nullLabel: string,
  ranges: [number | null, number | null, string][],
  serverIds: string[],
  dedupEnabled: boolean,
  typeClause: string,
  itemIds: readonly string[] | null,
): Promise<BreakdownRow[]> {
  assertAllowedColumn(dbField, ALLOWED_MEDIA_ITEM_COLUMNS);
  const col = `mi."${dbField}"`;
  const safeNullLabel = escapeSqlLiteral(nullLabel);
  const caseBranches: string[] = [];

  caseBranches.push(`WHEN ${col} IS NULL THEN '${safeNullLabel}'`);

  for (const [min, max, label] of ranges) {
    const safeLabel = escapeSqlLiteral(label);
    if (min === null && max !== null) {
      caseBranches.push(`WHEN ${col} < ${max} THEN '${safeLabel}'`);
    } else if (min !== null && max !== null) {
      caseBranches.push(`WHEN ${col} >= ${min} AND ${col} < ${max} THEN '${safeLabel}'`);
    } else if (min !== null && max === null) {
      caseBranches.push(`WHEN ${col} >= ${min} THEN '${safeLabel}'`);
    }
  }

  const caseExpr = `CASE ${caseBranches.join(" ")} END`;
  const dedupClause = dedupEnabled ? `AND mi."dedupCanonical" = true` : "";
  const params: unknown[] = [serverIds];
  const itemClause = itemRestrictionSql(itemIds, params);

  return prisma.$queryRawUnsafe<BreakdownRow[]>(
    `SELECT ${caseExpr} AS "value", mi.type::text AS "type",
       COUNT(*)::int AS "_count"
     FROM "MediaItem" mi
     JOIN "Library" l ON mi."libraryId" = l.id
     WHERE l."mediaServerId" = ANY($1)
       ${dedupClause}
       ${itemClause}
       ${typeClause}
     GROUP BY "value", mi.type
     ORDER BY "_count" DESC`,
    ...params
  );
}

async function queryStreamGroup(
  streamType: number,
  streamField: string,
  nullLabel: string,
  serverIds: string[],
  dedupEnabled: boolean,
  typeClause: string,
  itemIds: readonly string[] | null,
): Promise<BreakdownRow[]> {
  assertAllowedColumn(streamField, ALLOWED_STREAM_COLUMNS);
  const safeNullLabel = escapeSqlLiteral(nullLabel);
  const dedupClause = dedupEnabled ? `AND mi."dedupCanonical" = true` : "";
  const params: unknown[] = [serverIds, streamType];
  const itemClause = itemRestrictionSql(itemIds, params);
  return prisma.$queryRawUnsafe<BreakdownRow[]>(
    `SELECT COALESCE(ms."${streamField}", '${safeNullLabel}') AS "value",
       mi.type::text AS "type",
       COUNT(DISTINCT mi.id)::int AS "_count"
     FROM "MediaStream" ms
     JOIN "MediaItem" mi ON ms."mediaItemId" = mi.id
     JOIN "Library" l ON mi."libraryId" = l.id
     WHERE l."mediaServerId" = ANY($1)
       AND ms."streamType" = $2
       ${dedupClause}
       ${itemClause}
       ${typeClause}
     GROUP BY ms."${streamField}", mi.type
     ORDER BY "_count" DESC`,
    ...params
  );
}

async function queryDateBucket(
  dbField: string,
  nullLabel: string,
  granularity: "month" | "year",
  serverIds: string[],
  dedupEnabled: boolean,
  typeClause: string,
  itemIds: readonly string[] | null,
): Promise<BreakdownRow[]> {
  assertAllowedColumn(dbField, ALLOWED_MEDIA_ITEM_COLUMNS);
  const safeNullLabel = escapeSqlLiteral(nullLabel);
  const format = granularity === "month" ? "YYYY-MM" : "YYYY";
  const dedupClause = dedupEnabled ? `AND mi."dedupCanonical" = true` : "";
  const params: unknown[] = [serverIds];
  const itemClause = itemRestrictionSql(itemIds, params);
  // Newest bucket first, the null label ("Never Played", "Unknown") LAST:
  // ordered by the label alone it would sort first, letters after digits. The
  // cards and the AI re-sort by count with a stable sort, so this is the order
  // of equal counts. The group whose dates are all NULL is the null label's —
  // ORDER BY cannot use the "value" alias inside an expression.
  return prisma.$queryRawUnsafe<BreakdownRow[]>(
    `SELECT
       CASE
         WHEN mi."${dbField}" IS NULL THEN '${safeNullLabel}'
         ELSE TO_CHAR(mi."${dbField}", '${format}')
       END AS "value",
       mi.type::text AS "type",
       COUNT(*)::int AS "_count"
     FROM "MediaItem" mi
     JOIN "Library" l ON mi."libraryId" = l.id
     WHERE l."mediaServerId" = ANY($1)
       ${dedupClause}
       ${itemClause}
       ${typeClause}
     GROUP BY "value", mi.type
     ORDER BY MAX(mi."${dbField}") IS NULL, "value" DESC, "type"`,
    ...params
  );
}
