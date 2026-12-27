import { prisma } from "@/lib/db";
import type { DimensionMeta } from "@/lib/dashboard/custom-dimensions";
import { isPlayDimension, PLAY_DATE_DIMENSION } from "@/lib/dashboard/custom-dimensions";
import { excludedTypesSql, itemRestrictionSql } from "./breakdown";
import { PLAYS_FROM, playLabelSql, playWhereSql, type PlayFilter } from "./play-scope";
import { escapeSqlLiteral } from "./sql-literal";
import { appCache } from "@/lib/cache/memory-cache";
import { PLAUSIBLE_PLAY_FLOOR } from "./user-profile";

export const ALLOWED_DATE_COLUMNS = new Set(["addedAt", "lastPlayedAt", "originallyAvailableAt"]);
/** The date field of a timeline of plays (`WatchHistory.watchedAt`), which counts plays (`count` only). */
export const PLAY_DATE_FIELD = PLAY_DATE_DIMENSION;
export const VALID_BINS = new Set(["day", "week", "month", "quarter", "year"]);
// What each bucket aggregates: item count, or total file size in bytes.
export const VALID_MEASURES = new Set(["count", "size"]);
// The library types a timeline can be narrowed to (`LibraryType`).
export const VALID_TYPES = new Set(["MOVIE", "SERIES", "MUSIC"]);

export interface TimelinePoint {
  date: string;
  total: number;
  breakdown?: Record<string, number>;
}

function aggregateExpr(measure: string): string {
  // float8 keeps byte sums JSON-serializable (BigInt sums would need
  // string conversion); precision loss is irrelevant at display scale.
  return measure === "size"
    ? `COALESCE(SUM(COALESCE(mi."totalFileSize", mi."fileSize")), 0)::float8`
    : `COUNT(*)::int`;
}

function dateBucketExpr(col: string, bin: string): string {
  switch (bin) {
    case "day":
      return `TO_CHAR(${col}, 'YYYY-MM-DD')`;
    case "week":
      return `TO_CHAR(date_trunc('week', ${col}), 'YYYY-MM-DD')`;
    case "month":
      return `TO_CHAR(${col}, 'YYYY-MM')`;
    case "quarter":
      return `TO_CHAR(${col}, 'YYYY') || '-Q' || EXTRACT(QUARTER FROM ${col})::int`;
    case "year":
      return `TO_CHAR(${col}, 'YYYY')`;
    default:
      return `TO_CHAR(${col}, 'YYYY-MM')`;
  }
}

// Build a SQL expression that maps a dimension's raw DB value to a display label.
// Reuses the same bucketing/mapping patterns from the custom stats route.
function breakdownExpr(meta: DimensionMeta): string | null {
  const col = `mi."${meta.dbField}"`;
  switch (meta.category) {
    case "direct":
      return `COALESCE(${col}::text, '${escapeSqlLiteral(meta.nullLabel)}')`;
    case "value_map":
      // Value mapping is done post-query in code, so just return the raw column
      return `COALESCE(${col}::text, '${escapeSqlLiteral(meta.nullLabel)}')`;
    case "numeric_bucket": {
      if (!meta.bucketConfig) return null;
      const branches: string[] = [`WHEN ${col} IS NULL THEN '${escapeSqlLiteral(meta.nullLabel)}'`];
      for (const [min, max, label] of meta.bucketConfig.ranges) {
        const safe = escapeSqlLiteral(label);
        if (min === null && max !== null) {
          branches.push(`WHEN ${col} < ${max} THEN '${safe}'`);
        } else if (min !== null && max !== null) {
          branches.push(`WHEN ${col} >= ${min} AND ${col} < ${max} THEN '${safe}'`);
        } else if (min !== null && max === null) {
          branches.push(`WHEN ${col} >= ${min} THEN '${safe}'`);
        }
      }
      return `CASE ${branches.join(" ")} END`;
    }
    default:
      // json_unnest, stream_group, date_bucket not supported as breakdown
      return null;
  }
}

// ── Gap filling ─────────────────────────────────────────────────

/** Parse a bucket label back to a Date for iteration */
function parseBucketDate(label: string, bin: string): Date | null {
  switch (bin) {
    case "day":
    case "week": {
      // YYYY-MM-DD
      const [y, m, d] = label.split("-").map(Number);
      if (!y || !m || !d) return null;
      return new Date(y, m - 1, d);
    }
    case "month": {
      // YYYY-MM
      const [y, m] = label.split("-").map(Number);
      if (!y || !m) return null;
      return new Date(y, m - 1, 1);
    }
    case "quarter": {
      // YYYY-Q1..Q4
      const match = label.match(/^(\d{4})-Q(\d)$/);
      if (!match) return null;
      const y = Number(match[1]);
      const q = Number(match[2]);
      return new Date(y, (q - 1) * 3, 1);
    }
    case "year": {
      const y = Number(label);
      if (!y) return null;
      return new Date(y, 0, 1);
    }
    default:
      return null;
  }
}

/** Advance a Date by one bin step */
function advanceBucket(d: Date, bin: string): Date {
  const next = new Date(d);
  switch (bin) {
    case "day":
      next.setDate(next.getDate() + 1);
      break;
    case "week":
      next.setDate(next.getDate() + 7);
      break;
    case "month":
      next.setMonth(next.getMonth() + 1);
      break;
    case "quarter":
      next.setMonth(next.getMonth() + 3);
      break;
    case "year":
      next.setFullYear(next.getFullYear() + 1);
      break;
  }
  return next;
}

/** Format a Date back to its bucket label */
function formatBucket(d: Date, bin: string): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  switch (bin) {
    case "day":
    case "week":
      return `${y}-${m}-${day}`;
    case "month":
      return `${y}-${m}`;
    case "quarter":
      return `${y}-Q${Math.floor(d.getMonth() / 3) + 1}`;
    case "year":
      return String(y);
    default:
      return `${y}-${m}`;
  }
}

/** Most buckets gap-filling will produce; a wider range is returned unfilled. */
const MAX_FILLED_BUCKETS = 5000;

/** Fill gaps in a points array so every bucket between min and max is present */
function fillGaps(points: TimelinePoint[], bin: string, series: string[]): TimelinePoint[] {
  // Ensure all series keys exist (some points may lack certain series)
  if (series.length > 0) {
    for (const point of points) {
      if (!point.breakdown) continue;
      for (const s of series) {
        if (!(s in point.breakdown)) point.breakdown[s] = 0;
      }
    }
  }

  if (points.length < 2) return points;

  const firstDate = parseBucketDate(points[0].date, bin);
  const lastDate = parseBucketDate(points[points.length - 1].date, bin);
  if (!firstDate || !lastDate) return points;

  const existing = new Map(points.map((p) => [p.date, p]));
  const emptyBreakdown = series.length > 0
    ? Object.fromEntries(series.map((s) => [s, 0]))
    : undefined;

  const filled: TimelinePoint[] = [];
  let matched = 0;
  let cursor = firstDate;

  while (cursor <= lastDate) {
    // Too many buckets to fill (Release Date by day across decades — the
    // dialog offers Day for every date field): return the real points as they
    // are. Stopping the walk at the limit and returning only what it had
    // walked would silently drop every point after it — the most recent data
    // first.
    if (filled.length >= MAX_FILLED_BUCKETS) return points;
    const label = formatBucket(cursor, bin);
    const point = existing.get(label);
    if (point) {
      matched++;
      filled.push(point);
    } else {
      filled.push({ date: label, total: 0, ...(emptyBreakdown ? { breakdown: { ...emptyBreakdown } } : {}) });
    }
    cursor = advanceBucket(cursor, bin);
  }

  // A label the walk cannot reproduce (a year below 100, which `new Date`
  // reads as 19xx) would otherwise vanish behind zero buckets.
  return matched === points.length ? filled : points;
}

/**
 * Compute a binned time series over one of the date columns. Shared by
 * `GET /api/media/stats/timeline` and the AI analysis `get_timeline` tool.
 * Supports an optional breakdown dimension with top-N + "Other" rollup and
 * gap-filling between the first and last bucket.
 */
export async function computeTimeline(params: {
  dateField: string;
  bin: string;
  measure: string;
  breakdownMeta: DimensionMeta | null;
  serverIds: string[];
  typeFilter: string | null;
  topN: number | null;
  dedupEnabled: boolean;
  /** Count only these items (a user page's card); null or absent counts every item. */
  itemIds?: readonly string[] | null;
  /** A timeline of plays (`PLAY_DATE_FIELD`): which plays count. */
  plays?: PlayFilter;
}): Promise<{ points: TimelinePoint[]; series: string[] }> {
  const { dateField, bin, measure, breakdownMeta, serverIds, typeFilter, topN, dedupEnabled, itemIds } = params;
  // A timeline of plays buckets each play by its date and counts plays (a
  // play's breakdown is read from the play, an item's from the item played);
  // one of items buckets items by one of their dates.
  const ofPlays = dateField === PLAY_DATE_FIELD;
  const col = ofPlays ? `wh."watchedAt"` : `mi."${dateField}"`;
  const bucketExpr = dateBucketExpr(col, bin);
  const aggExpr = ofPlays ? `COUNT(*)::int` : aggregateExpr(measure);

  const queryParams: unknown[] = [];
  let from: string;
  let where: string;
  if (ofPlays) {
    from = PLAYS_FROM;
    where = playWhereSql(serverIds, params.plays ?? {}, queryParams);
  } else {
    from = `"MediaItem" mi JOIN "Library" l ON mi."libraryId" = l.id`;
    queryParams.push(serverIds);
    where = `l."mediaServerId" = ANY($1)`;
    if (dedupEnabled) where += ` AND mi."dedupCanonical" = true`;
    const itemClause = itemRestrictionSql(itemIds, queryParams);
    if (itemClause) where += ` ${itemClause}`;
  }
  // The type is a bound parameter, not a literal: it arrives from a query
  // string, and quote-doubling is only an escape while the server keeps
  // standard_conforming_strings on.
  if (typeFilter) {
    queryParams.push(typeFilter);
    where += ` AND mi.type = $${queryParams.length}::"LibraryType"`;
  }
  if (ofPlays) {
    // A placeholder play date (the epoch, year 1) would stretch the timeline
    // over decades of empty buckets: such plays are not drawn, as on the user
    // page's Activity chart.
    queryParams.push(PLAUSIBLE_PLAY_FLOOR);
    where += ` AND ${col} >= $${queryParams.length}`;
  } else {
    where += ` AND ${col} IS NOT NULL`;
  }

  // The breakdown's expression: a play's value only on a timeline of plays.
  // None (json_unnest, stream_group, a date) falls back to the plain timeline.
  const bExpr = !breakdownMeta
    ? null
    : isPlayDimension(breakdownMeta)
      ? ofPlays && breakdownMeta.category === "play"
        ? `COALESCE(${playLabelSql(breakdownMeta)}, '${escapeSqlLiteral(breakdownMeta.nullLabel)}')`
        : null
      : breakdownExpr(breakdownMeta);

  if (!breakdownMeta || !bExpr) {
    const rows = await prisma.$queryRawUnsafe<{ date: string; total: number }[]>(
      `SELECT ${bucketExpr} AS "date", ${aggExpr} AS "total"
       FROM ${from}
       WHERE ${where}
       GROUP BY "date"
       ORDER BY "date" ASC`,
      ...queryParams,
    );

    const points = rows.map((r) => ({ date: r.date, total: r.total }));
    return { points: fillGaps(points, bin, []), series: [] };
  }

  // Query with breakdown. Types the dimension does not apply to (a track has
  // no resolution) are left out, as in the breakdown card, rather than charted
  // as one large "Unknown" series.
  const rows = await prisma.$queryRawUnsafe<{ date: string; bk: string; cnt: number }[]>(
    `SELECT ${bucketExpr} AS "date", ${bExpr} AS "bk", ${aggExpr} AS "cnt"
     FROM ${from}
     WHERE ${where}
       ${excludedTypesSql(breakdownMeta)}
     GROUP BY "date", "bk"
     ORDER BY "date" ASC`,
    ...queryParams,
  );

  // Apply value mapping if needed (Streamed Resolution among the play values)
  const mapFn = breakdownMeta.category === "value_map" || breakdownMeta.category === "play" ? breakdownMeta.valueMapFn : null;

  // Aggregate into points and determine top series
  const seriesTotals = new Map<string, number>();
  const dateMap = new Map<string, Map<string, number>>();

  for (const row of rows) {
    const label = mapFn ? mapFn(row.bk === breakdownMeta.nullLabel ? null : row.bk) : row.bk;
    seriesTotals.set(label, (seriesTotals.get(label) ?? 0) + row.cnt);

    let dateEntry = dateMap.get(row.date);
    if (!dateEntry) {
      dateEntry = new Map<string, number>();
      dateMap.set(row.date, dateEntry);
    }
    dateEntry.set(label, (dateEntry.get(label) ?? 0) + row.cnt);
  }

  // Pick top N series by total count
  let series = [...seriesTotals.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([label]) => label);

  if (topN !== null && series.length > topN) {
    const topSet = new Set(series.slice(0, topN));
    const newSeries = series.slice(0, topN);

    // Re-aggregate: non-top series become "Other"
    for (const [date, breakdowns] of dateMap) {
      let otherCount = 0;
      for (const [label, count] of breakdowns) {
        if (!topSet.has(label)) {
          otherCount += count;
          breakdowns.delete(label);
        }
      }
      if (otherCount > 0) {
        breakdowns.set("Other", (breakdowns.get("Other") ?? 0) + otherCount);
      }
      dateMap.set(date, breakdowns);
    }
    newSeries.push("Other");
    series = newSeries;
  }

  // Build points
  const seriesSet = new Set(series);
  const points: TimelinePoint[] = [];
  for (const [date, breakdowns] of dateMap) {
    const breakdown: Record<string, number> = {};
    let total = 0;
    for (const [label, count] of breakdowns) {
      if (seriesSet.has(label)) {
        breakdown[label] = count;
        total += count;
      }
    }
    points.push({ date, total, breakdown });
  }

  return { points: fillGaps(points, bin, series), series };
}

type TimelineParams = Parameters<typeof computeTimeline>[0];

/**
 * `computeTimeline` behind the 60s `timeline:` cache, keyed on every input
 * (and dropped by `invalidateMediaCaches()`). Shared by the timeline route and
 * the dashboard's sparkline route, so the two answer a tile's question from
 * one cached figure.
 */
export function getTimelineCached(
  params: Omit<TimelineParams, "itemIds"> & {
    breakdownDim?: string | null;
    /**
     * A user page's card: the items to count, read on a cache miss, and the
     * key part (`playedByCacheKey`) telling that account's figures apart.
     */
    items?: { key: string; load: () => Promise<readonly string[]> };
    /** With `plays`: the key part telling those plays' figures apart (account, range, source). */
    playsKey?: string;
  },
): Promise<{ points: TimelinePoint[]; series: string[] }> {
  const { breakdownDim, items, playsKey, ...timeline } = params;
  const cacheKey = `timeline:${timeline.dateField}:${timeline.bin}:${timeline.measure}:${breakdownDim ?? ""}:${timeline.typeFilter ?? ""}:${timeline.topN ?? ""}:${[...timeline.serverIds].sort().join(",")}:${timeline.dedupEnabled ? "dedup" : "raw"}${items?.key ?? ""}${playsKey ?? ""}`;
  return appCache.getOrSet(
    cacheKey,
    async () => computeTimeline({ ...timeline, itemIds: items ? await items.load() : null }),
    60_000,
  );
}
