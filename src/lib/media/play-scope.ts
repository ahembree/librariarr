import type { DimensionMeta } from "@/lib/dashboard/custom-dimensions";
import { escapeSqlLiteral } from "./sql-literal";

/**
 * The plays a custom card over a play dimension counts (`WatchHistory` rows,
 * aliased `wh` and joined to their item as `mi`): every stored play on the
 * servers in scope, as the user page's figures count them (engagement,
 * feeding nothing destructive, so not the completed-play predicate). A user
 * page narrows them to one account and its time filter; `tracearrOnly` leaves
 * out the plays a media server's own history recorded, which carry no stream
 * detail.
 */
export interface PlayFilter {
  /** One account's plays (`WatchHistory.serverUsername`, possibly empty); absent for everyone's. */
  username?: string | null;
  /** Plays from this instant on; absent for all time. */
  since?: Date | null;
  /** Only Tracearr's plays (`source` other than NATIVE). */
  tracearrOnly?: boolean;
}

/** The `source` stored on a play read from a media server's own history. */
export const NATIVE_PLAY_SOURCE = "NATIVE";

/** The stats routes' `source` parameter: "tracearr" keeps Tracearr's plays only. */
export function parsePlaySource(params: URLSearchParams): boolean | "invalid" {
  const source = params.get("source");
  if (source === null || source === "") return false;
  return source === "tracearr" ? true : "invalid";
}

/** The part of a cache key that tells Tracearr-only figures apart. */
export function playSourceCacheKey(tracearrOnly: boolean): string {
  return tracearrOnly ? ":source=tracearr" : "";
}

/**
 * The WHERE body selecting the plays in scope, with its values appended to
 * `params` (positional, so the caller may add more after it).
 */
export function playWhereSql(serverIds: string[], filter: PlayFilter, params: unknown[]): string {
  params.push(serverIds);
  let where = `wh."mediaServerId" = ANY($${params.length}::text[])`;
  if (filter.username !== undefined && filter.username !== null) {
    params.push(filter.username);
    where += ` AND wh."serverUsername" = $${params.length}`;
  }
  if (filter.since) {
    params.push(filter.since);
    where += ` AND wh."watchedAt" >= $${params.length}`;
  }
  if (filter.tracearrOnly) where += ` AND wh."source" <> '${NATIVE_PLAY_SOURCE}'`;
  return where;
}

/** `FROM` for a statement over plays: each joined to its item for the type and any item field. */
export const PLAYS_FROM = `"WatchHistory" wh JOIN "MediaItem" mi ON mi.id = wh."mediaItemId"`;

/**
 * A play dimension's label as SQL over `wh`: its own expression, else its
 * column bucketed by its ranges, else the column as text with a blank read as
 * no value. NULL stands for no value (the card shows the null label).
 */
export function playLabelSql(meta: DimensionMeta): string {
  if (meta.playSql) return meta.playSql;
  const col = meta.playColumn;
  if (!col) throw new Error(`Dimension ${meta.id} has no play column`);
  if (meta.bucketConfig) return bucketCaseSql(col, meta.bucketConfig.ranges);
  return `NULLIF(BTRIM(${col}::text), '')`;
}

/** A numeric column's bucket label as SQL, NULL when the column is (or fits no range). */
export function bucketCaseSql(col: string, ranges: [number | null, number | null, string][]): string {
  const branches: string[] = [];
  for (const [min, max, label] of ranges) {
    const safe = escapeSqlLiteral(label);
    if (min === null && max !== null) branches.push(`WHEN ${col} < ${max} THEN '${safe}'`);
    else if (min !== null && max !== null) branches.push(`WHEN ${col} >= ${min} AND ${col} < ${max} THEN '${safe}'`);
    else if (min !== null && max === null) branches.push(`WHEN ${col} >= ${min} THEN '${safe}'`);
  }
  return `CASE ${branches.join(" ")} END`;
}

/** A play dimension's display label for a value its SQL answered (NULL is the null label, through any value map). */
export function playValueLabel(meta: DimensionMeta, value: string | null): string {
  if (meta.valueMapFn) return meta.valueMapFn(value);
  return value ?? meta.nullLabel;
}
