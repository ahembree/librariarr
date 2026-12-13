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

function userQuery(username: string, serverId?: string | null): string {
  const params = new URLSearchParams({ [USER_NAME_PARAM]: username });
  if (serverId) params.set(USER_SERVER_PARAM, serverId);
  return params.toString();
}

/**
 * The user's page (`/library/user`), or null for an empty account name — a
 * play can be stored under one, but there is nothing to name a page by, and
 * the History page's user filter cannot select it.
 */
export function mediaUserUrl(username: string, serverId?: string | null): string | null {
  if (!username) return null;
  return `/library/user?${userQuery(username, serverId)}`;
}

/** The History page showing only this user's plays (on one server when `serverId` is given). */
export function mediaUserHistoryUrl(username: string, serverId?: string | null): string | null {
  if (!username) return null;
  return `/library/history?${userQuery(username, serverId)}`;
}
