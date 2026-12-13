import { prisma } from "@/lib/db";

/**
 * A user page's custom cards count what one media-server account played: the
 * items with a stored play under that account name (`WatchHistory
 * .serverUsername`), on the servers in scope, since the page's time filter.
 * Every stored play counts, as the user profile's figures do (engagement,
 * feeding nothing destructive), and a play belongs to the copy that was
 * played, so these cards never apply cross-server dedup.
 */
export interface PlayedByFilter {
  /** The account name as plays record it (may be empty). */
  username: string;
  /** Count only plays from this instant on; null for all time. */
  since: Date | null;
}

/**
 * The `user` / `since` parameters of a custom stats route: null when the
 * request names no user, "invalid" when `since` is not a date.
 */
export function parsePlayedBy(params: URLSearchParams): PlayedByFilter | null | "invalid" {
  if (!params.has("user")) return null;
  const username = params.get("user") ?? "";
  const rawSince = params.get("since");
  if (!rawSince) return { username, since: null };
  // ISO 8601 only, as `/api/media/history` takes it: `Date` reads "0" or
  // "June 1" as some local instant, and the two would filter differently.
  if (!ISO_DATE_TIME.test(rawSince)) return "invalid";
  const since = new Date(rawSince);
  return Number.isNaN(since.getTime()) ? "invalid" : { username, since };
}

/** An ISO 8601 date or date-time: the only `since` the history and stats routes take. */
export const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** The part of a cache key that tells one user's (and range's) figures from another's, or "" for the library's. */
export function playedByCacheKey(filter: PlayedByFilter | null): string {
  return filter ? `:user=${JSON.stringify([filter.username, filter.since?.toISOString() ?? null])}` : "";
}

/**
 * The ids of the items the account played on `serverIds` (the caller's own
 * servers) since `filter.since` — one array, sent to the statistics as a
 * single `= ANY($n)` parameter however many items it holds.
 */
export async function userPlayedItemIds(
  userId: string,
  filter: PlayedByFilter,
  serverIds: string[],
): Promise<string[]> {
  if (serverIds.length === 0) return [];
  const params: unknown[] = [userId, filter.username, serverIds];
  let sinceClause = "";
  if (filter.since) {
    params.push(filter.since);
    sinceClause = `AND wh."watchedAt" >= $${params.length}`;
  }
  const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
    `SELECT DISTINCT wh."mediaItemId" AS id
     FROM "WatchHistory" wh
     JOIN "MediaServer" ms ON ms.id = wh."mediaServerId"
     WHERE ms."userId" = $1
       AND wh."serverUsername" = $2
       AND wh."mediaServerId" = ANY($3::text[])
       ${sinceClause}`,
    ...params,
  );
  return rows.map((r) => r.id);
}
