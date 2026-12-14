import { prisma } from "@/lib/db";
import type { DimensionMeta } from "@/lib/dashboard/custom-dimensions";
import { isPlayDimension } from "@/lib/dashboard/custom-dimensions";
import { excludedTypesSql, itemRestrictionSql } from "./breakdown";
import { PLAYS_FROM, bucketCaseSql, playLabelSql, playValueLabel, playWhereSql, type PlayFilter } from "./play-scope";

export type CrossTabRow = { dim1: string | null; dim2: string | null; type: string; _count: number };

/**
 * Compute a 2-D cross-tabulation of two dimensions over the given servers.
 * Shared by `GET /api/media/stats/cross-tab` and the AI analysis `get_cross_tab`
 * tool. Direct×direct runs in pure SQL; anything else fetches raw rows and
 * cross-tabulates in memory. Capped at `MAX_ROWS_PER_TYPE` result rows per type.
 */
export async function computeCrossTab(
  meta1: DimensionMeta,
  meta2: DimensionMeta,
  serverIds: string[],
  dedupEnabled: boolean,
  /** Count only these items (a user page's card); null or absent counts every item. */
  itemIds: readonly string[] | null = null,
  /** With a play dimension: which plays count (a user page's account, Tracearr only). */
  plays: PlayFilter = {},
): Promise<CrossTabRow[]> {
  // Either dimension read from each play: the cells count plays.
  if (isPlayDimension(meta1) || isPlayDimension(meta2)) return queryPlayCrossTab(meta1, meta2, serverIds, plays);

  // A type either dimension does not apply to (a track has no video codec)
  // would only add NULL cells, as in the single-dimension breakdown.
  const typeClause = excludedTypesSql(meta1, meta2);

  // Fast path: both dimensions are simple direct fields on MediaItem
  if (meta1.category === "direct" && meta2.category === "direct") {
    return queryDirectDirect(meta1.dbField, meta2.dbField, serverIds, dedupEnabled, typeClause, itemIds);
  }

  // General path: fetch raw items, resolve labels in JS, cross-tabulate
  return queryGeneral(meta1, meta2, serverIds, dedupEnabled, typeClause, itemIds);
}

/** Most cells returned for any one media type. */
export const MAX_ROWS_PER_TYPE = 2000;

/** Keep the first `MAX_ROWS_PER_TYPE` rows of each type from a sorted list. */
export function capPerType(rows: CrossTabRow[]): CrossTabRow[] {
  const seen = new Map<string, number>();
  return rows.filter((row) => {
    const n = (seen.get(row.type) ?? 0) + 1;
    seen.set(row.type, n);
    return n <= MAX_ROWS_PER_TYPE;
  });
}

// ── Direct × Direct (pure SQL) ─────────────────────────────────

async function queryDirectDirect(
  field1: string,
  field2: string,
  serverIds: string[],
  dedupEnabled: boolean,
  typeClause: string,
  itemIds: readonly string[] | null,
): Promise<CrossTabRow[]> {
  const dedupClause = dedupEnabled ? `AND mi."dedupCanonical" = true` : "";
  const params: unknown[] = [serverIds];
  const itemClause = itemRestrictionSql(itemIds, params);
  // Capped per TYPE, not overall: the card filters to one type after the
  // fact, so a global cap would let a large library's cells crowd a small
  // one's out entirely (a Music filter would then read "No data available").
  return prisma.$queryRawUnsafe<CrossTabRow[]>(
    `SELECT "dim1", "dim2", "type", "_count" FROM (
       SELECT mi."${field1}"::text AS "dim1", mi."${field2}"::text AS "dim2",
         mi.type::text AS "type", COUNT(*)::int AS "_count",
         ROW_NUMBER() OVER (PARTITION BY mi.type ORDER BY COUNT(*) DESC) AS "rank"
       FROM "MediaItem" mi
       JOIN "Library" l ON mi."libraryId" = l.id
       WHERE l."mediaServerId" = ANY($1)
         ${dedupClause}
         ${itemClause}
         ${typeClause}
       GROUP BY mi."${field1}", mi."${field2}", mi.type
     ) ranked
     WHERE "rank" <= ${MAX_ROWS_PER_TYPE}
     ORDER BY "_count" DESC`,
    ...params
  );
}

// ── Plays (pure SQL, labels in memory) ──────────────────────────

/**
 * One dimension of a play cross-tab as a SQL label (NULL for no value), with
 * the lateral join a JSON-array value needs. An item's field is read from the
 * played item (`mi`). Stream dimensions are refused before this
 * (`canCrossTabulate`): a play would count once per stream.
 */
function playCrossTabSql(meta: DimensionMeta, alias: string): { expr: string; join: string } {
  if (isPlayDimension(meta)) return { expr: playLabelSql(meta), join: "" };
  const col = `mi."${meta.dbField}"`;
  switch (meta.category) {
    case "json_unnest":
      return {
        expr: `${alias}.val`,
        join: `CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(${col}) = 'array' THEN ${col} ELSE '[]'::jsonb END) AS ${alias}(val)`,
      };
    case "numeric_bucket":
      return { expr: bucketCaseSql(col, meta.bucketConfig!.ranges), join: "" };
    case "date_bucket":
      return { expr: `TO_CHAR(${col}, '${meta.dateBucketGranularity === "year" ? "YYYY" : "YYYY-MM"}')`, join: "" };
    case "direct":
    case "value_map":
      return { expr: `${col}::text`, join: "" };
    default:
      throw new Error(`Cannot cross ${meta.id} with a play dimension`);
  }
}

/** A grouped value's display label: the null label for none, through the dimension's value map. */
function playCrossTabLabel(meta: DimensionMeta, value: string | null): string {
  if (isPlayDimension(meta)) return playValueLabel(meta, value);
  if (meta.category === "value_map") return meta.valueMapFn!(value);
  return value ?? meta.nullLabel;
}

/**
 * Plays per pair of values: grouped in SQL (one statement however many plays
 * there are), then labelled — value maps can merge groups — and capped per
 * type as the item cross-tab is.
 */
async function queryPlayCrossTab(
  meta1: DimensionMeta,
  meta2: DimensionMeta,
  serverIds: string[],
  plays: PlayFilter,
): Promise<CrossTabRow[]> {
  const d1 = playCrossTabSql(meta1, "j1");
  const d2 = playCrossTabSql(meta2, "j2");
  const params: unknown[] = [];
  const where = playWhereSql(serverIds, plays, params);
  // Types an item dimension does not apply to are left out, as in its own breakdown.
  const itemMetas = [meta1, meta2].filter((m) => !isPlayDimension(m));
  const typeClause = itemMetas.length > 0 ? excludedTypesSql(...itemMetas) : "";
  const rows = await prisma.$queryRawUnsafe<CrossTabRow[]>(
    `SELECT ${d1.expr} AS "dim1", ${d2.expr} AS "dim2", mi.type::text AS "type", COUNT(*)::int AS "_count"
     FROM ${PLAYS_FROM}
     ${d1.join}
     ${d2.join}
     WHERE ${where}
       ${typeClause}
     GROUP BY 1, 2, 3`,
    ...params,
  );

  const counts = new Map<string, CrossTabRow>();
  for (const row of rows) {
    const dim1 = playCrossTabLabel(meta1, row.dim1);
    const dim2 = playCrossTabLabel(meta2, row.dim2);
    const key = `${dim1}\0${dim2}\0${row.type}`;
    const cur = counts.get(key);
    if (cur) cur._count += row._count;
    else counts.set(key, { dim1, dim2, type: row.type, _count: row._count });
  }
  return capPerType([...counts.values()].sort((a, b) => b._count - a._count));
}

// ── General cross-tabulation (in-memory) ────────────────────────

interface RawItem {
  type: string;
  [key: string]: unknown;
}

async function queryGeneral(
  meta1: DimensionMeta,
  meta2: DimensionMeta,
  serverIds: string[],
  dedupEnabled: boolean,
  typeClause: string,
  itemIds: readonly string[] | null,
): Promise<CrossTabRow[]> {
  const items = await fetchItems(meta1, meta2, serverIds, dedupEnabled, typeClause, itemIds);

  // Cross-tabulate: for each item, resolve labels for both dimensions and count
  const countMap = new Map<string, number>();

  for (const item of items) {
    const labels1 = resolveValues(meta1, item);
    const labels2 = resolveValues(meta2, item);

    for (const l1 of labels1) {
      for (const l2 of labels2) {
        const key = `${l1}\0${l2}\0${item.type}`;
        countMap.set(key, (countMap.get(key) ?? 0) + 1);
      }
    }
  }

  const rows: CrossTabRow[] = [];
  for (const [key, count] of countMap) {
    const [dim1, dim2, type] = key.split("\0");
    rows.push({ dim1, dim2, type, _count: count });
  }

  rows.sort((a, b) => b._count - a._count);
  return capPerType(rows);
}

// ── Fetch raw items with both dimension fields ──────────────────

async function fetchItems(
  meta1: DimensionMeta,
  meta2: DimensionMeta,
  serverIds: string[],
  dedupEnabled: boolean,
  typeClause: string,
  itemIds: readonly string[] | null,
): Promise<RawItem[]> {
  // If either dimension is stream_group, we need a JOIN to MediaStream
  const streamMeta = meta1.category === "stream_group" ? meta1
    : meta2.category === "stream_group" ? meta2
    : null;

  if (streamMeta) {
    const otherMeta = streamMeta === meta1 ? meta2 : meta1;
    return fetchWithStreamJoin(streamMeta, otherMeta, streamMeta === meta1, serverIds, dedupEnabled, typeClause, itemIds);
  }

  // All other combos: select from MediaItem with both fields
  const fields = new Set(["type"]);
  addRequiredFields(meta1, fields);
  addRequiredFields(meta2, fields);

  const selectCols = [...fields].map((f) => `mi."${f}"`).join(", ");
  const dedupClause = dedupEnabled ? `AND mi."dedupCanonical" = true` : "";
  const params: unknown[] = [serverIds];
  const itemClause = itemRestrictionSql(itemIds, params);

  return prisma.$queryRawUnsafe<RawItem[]>(
    `SELECT ${selectCols}
     FROM "MediaItem" mi
     JOIN "Library" l ON mi."libraryId" = l.id
     WHERE l."mediaServerId" = ANY($1)
       ${dedupClause}
       ${itemClause}
       ${typeClause}`,
    ...params
  );
}

function addRequiredFields(meta: DimensionMeta, fields: Set<string>) {
  fields.add(meta.dbField);
  // json_unnest fields need the raw JSON column
  // numeric_bucket, direct, value_map, date_bucket all just need dbField
}

async function fetchWithStreamJoin(
  streamMeta: DimensionMeta,
  otherMeta: DimensionMeta,
  isStreamDim1: boolean,
  serverIds: string[],
  dedupEnabled: boolean,
  typeClause: string,
  itemIds: readonly string[] | null,
): Promise<RawItem[]> {
  const otherFields = new Set<string>();
  addRequiredFields(otherMeta, otherFields);

  const otherCols = [...otherFields].map((f) => `mi."${f}"`).join(", ");
  const streamCol = `ms."${streamMeta.streamField!}"`;
  const streamAlias = isStreamDim1 ? "dim1_stream" : "dim2_stream";
  const dedupClause = dedupEnabled ? `AND mi."dedupCanonical" = true` : "";
  const params: unknown[] = [serverIds, streamMeta.streamType!];
  const itemClause = itemRestrictionSql(itemIds, params);

  // DISTINCT per item: an item with two English audio tracks (main and
  // commentary) is one English item, as in the breakdown's
  // COUNT(DISTINCT mi.id) — not two.
  return prisma.$queryRawUnsafe<RawItem[]>(
    `SELECT DISTINCT mi.id, mi.type::text AS "type", ${otherCols},
       ${streamCol} AS "${streamAlias}"
     FROM "MediaStream" ms
     JOIN "MediaItem" mi ON ms."mediaItemId" = mi.id
     JOIN "Library" l ON mi."libraryId" = l.id
     WHERE l."mediaServerId" = ANY($1)
       AND ms."streamType" = $2
       ${dedupClause}
       ${itemClause}
       ${typeClause}`,
    ...params
  );
}

// ── Resolve display labels for a dimension ──────────────────────

function resolveValues(meta: DimensionMeta, item: RawItem): string[] {
  // For stream_group dimensions, the value was already fetched with a special alias
  if (meta.category === "stream_group") {
    const streamVal = item.dim1_stream ?? item.dim2_stream;
    const label = streamVal != null ? String(streamVal) : meta.nullLabel;
    return [label];
  }

  const raw = item[meta.dbField];

  switch (meta.category) {
    case "direct": {
      return [raw != null ? String(raw) : meta.nullLabel];
    }

    case "value_map": {
      const strVal = raw != null ? String(raw) : null;
      return [meta.valueMapFn!(strVal)];
    }

    case "json_unnest": {
      if (raw == null || !Array.isArray(raw)) return [];
      return (raw as string[]).map((v) => String(v));
    }

    case "numeric_bucket": {
      if (raw == null) return [meta.nullLabel];
      const num = Number(raw);
      if (isNaN(num)) return [meta.nullLabel];
      for (const [min, max, label] of meta.bucketConfig!.ranges) {
        if (min === null && max !== null && num < max) return [label];
        if (min !== null && max !== null && num >= min && num < max) return [label];
        if (min !== null && max === null && num >= min) return [label];
      }
      return [meta.nullLabel];
    }

    case "date_bucket": {
      if (raw == null) return [meta.nullLabel];
      const date = raw instanceof Date ? raw : new Date(String(raw));
      if (isNaN(date.getTime())) return [meta.nullLabel];
      // UTC, as the breakdown and timeline bucket the same column in SQL
      // (`TO_CHAR` of the stored timestamp, which Prisma hands back as UTC).
      // The process timezone (TZ=America/New_York on the Unraid template) would
      // put an item added in a month's first UTC hours in the previous month.
      if (meta.dateBucketGranularity === "year") {
        return [String(date.getUTCFullYear())];
      }
      const y = date.getUTCFullYear();
      const m = String(date.getUTCMonth() + 1).padStart(2, "0");
      return [`${y}-${m}`];
    }

    default:
      return [meta.nullLabel];
  }
}
