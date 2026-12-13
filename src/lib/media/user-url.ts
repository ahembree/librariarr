/**
 * Links to a media-server user — an account name as plays and sessions record
 * it (`WatchHistory.serverUsername`). Client-safe.
 *
 * The name travels in the query string, not a path segment: an account name
 * may hold a `/` or a `%`, and a path segment would have to survive Next.js'
 * own decoding of it.
 */

/** The query parameter a user page and the History page read the account name from. */
export const USER_NAME_PARAM = "username";
/** The query parameter that limits either page to one media server. */
export const USER_SERVER_PARAM = "serverId";
/** The query parameter that limits the user page to a recent stretch of time. */
export const USER_RANGE_PARAM = "range";

/** The time filter's choices, shortest first; "all" is every play. */
export const USER_RANGES = [
  { key: "7d", days: 7, label: "7 Days", phrase: "the last 7 days" },
  { key: "30d", days: 30, label: "30 Days", phrase: "the last 30 days" },
  { key: "90d", days: 90, label: "90 Days", phrase: "the last 90 days" },
  { key: "1y", days: 365, label: "1 Year", phrase: "the last year" },
  { key: "all", days: null, label: "All Time", phrase: null },
] as const;

export type UserRange = (typeof USER_RANGES)[number]["key"];

/** A `range` param as a known range, or null for anything else (absent reads as "all"). */
export function parseUserRange(value: string | null | undefined): UserRange | null {
  if (value == null || value === "") return "all";
  return USER_RANGES.find((r) => r.key === value)?.key ?? null;
}

/** How many days back the range reaches, or null for all time. */
export function userRangeDays(range: UserRange): number | null {
  return USER_RANGES.find((r) => r.key === range)?.days ?? null;
}

/**
 * The first instant the range includes, or null for all time: UTC midnight
 * `days - 1` days before `now`'s, so "7 Days" is today and the six before it —
 * whole days, as the activity chart draws them.
 */
export function userRangeSince(range: UserRange, now: Date): Date | null {
  const days = userRangeDays(range);
  if (days == null) return null;
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1)));
}

function userQuery(username: string, serverId?: string | null, range?: UserRange): string {
  const params = new URLSearchParams({ [USER_NAME_PARAM]: username });
  if (serverId) params.set(USER_SERVER_PARAM, serverId);
  if (range && range !== "all") params.set(USER_RANGE_PARAM, range);
  return params.toString();
}

/**
 * The user's page (`/library/user`), or null for an empty account name — a
 * play can be stored under one, but there is nothing to name a page by, and
 * the History page's user filter cannot select it.
 */
export function mediaUserUrl(username: string, serverId?: string | null, range?: UserRange): string | null {
  if (!username) return null;
  return `/library/user?${userQuery(username, serverId, range)}`;
}

/** The History page showing only this user's plays (on one server when `serverId` is given). */
export function mediaUserHistoryUrl(username: string, serverId?: string | null): string | null {
  if (!username) return null;
  return `/library/history?${userQuery(username, serverId)}`;
}
