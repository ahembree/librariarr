/**
 * The requester criteria: a title's plays read against whoever requested it in
 * Seerr, resolved per item, so a rule names nobody.
 *
 *  - Watched by Requester (`seerrRequesterWatched`, boolean): true when every
 *    requester has a counted play of the item, false when none of them has.
 *    With several requesters of whom only some have, it is neither: "watched"
 *    must not select what one requester is still waiting to see, nor "not
 *    watched" what another has seen.
 *  - Last Played by Others (`seerrOthersLastPlayedAt`, date): the latest
 *    counted play by any account that is not one of its requesters. Empty when
 *    nobody else has played it.
 *  - Requester Watched Episode % (`seerrRequesterEpisodePercentage`, number):
 *    the share of a show's episodes its requester has a counted play of. A
 *    series aggregate, so it has a value only on a show's record (or an episode
 *    carrying its show's aggregates). With several requesters each has their
 *    own, and a comparison answers only when it answers alike for all of them.
 *
 * All take the requesters from the item's Seerr record
 * (`SeerrMetadata.requesters`, each with the media-server account their plays
 * are recorded under) and the plays from the item's own `watchHistory` rows
 * (loaded filtered by `COMPLETED_PLAY_FILTER`), or, on a group record (a show),
 * from `watchedByUsers` and `USER_LAST_PLAYED_MAP`: the plays of any member, as
 * for Watched By User; the percentage reads `USER_WATCHED_EPISODES_MAP` over
 * `availableEpisodeCount`. Accounts compare without regard to case.
 *
 * All FAIL CLOSED where the answer is not known: the reader says so
 * (`known: false`) and the rule matches nothing, `negate` aside. That is an
 * item nobody requested, a record whose plays were not loaded, a title only
 * some of its requesters watched, and an answer that turns on a requester whose
 * media-server account Seerr does not know (a local Seerr user): "NOT Watched
 * by Requester" must not select what such a requester may well have watched.
 *
 * Client-safe (no Prisma, no server imports).
 */
import { USER_LAST_PLAYED_MAP, USER_WATCHED_EPISODES_MAP, latestPlayByUser, type UserPlayRow } from "./user-last-played";

export const REQUESTER_WATCHED_FIELD = "seerrRequesterWatched";
export const OTHERS_LAST_PLAYED_FIELD = "seerrOthersLastPlayedAt";
export const REQUESTER_EPISODE_PERCENT_FIELD = "seerrRequesterEpisodePercentage";

/** One person who requested a title. */
export interface SeerrRequester {
  /** The requester's identity (`seerrRequesterKey`), as in `requestedBy`. */
  name: string;
  /** The media-server account their plays are under (`seerrMediaUsername`); null when Seerr knows none. */
  account: string | null;
}

/** A requester criterion's value for an item, or that it cannot be told. */
export type RequesterWatchValue<T> = { known: true; value: T } | { known: false };

const UNKNOWN = { known: false } as const;

/** Whether a field is one of the requester criteria. */
export function isRequesterWatchField(field: string): boolean {
  return field === REQUESTER_WATCHED_FIELD || field === OTHERS_LAST_PLAYED_FIELD || field === REQUESTER_EPISODE_PERCENT_FIELD;
}

/**
 * Every account with a counted play of the item, lowercased, with its latest
 * dated one (null when none of its plays has a date), or null when the record
 * carries no plays to read.
 */
function playsByAccount(item: Record<string, unknown>): Map<string, string | null> | null {
  let names: string[];
  let latest: Record<string, unknown>;
  if (Array.isArray(item.watchedByUsers)) {
    names = item.watchedByUsers as string[];
    latest = (item[USER_LAST_PLAYED_MAP] as Record<string, unknown> | undefined) ?? {};
  } else if (Array.isArray(item.watchHistory)) {
    const rows = item.watchHistory as UserPlayRow[];
    names = rows.map((row) => row.serverUsername ?? "");
    latest = latestPlayByUser(rows);
  } else {
    return null;
  }
  const plays = new Map<string, string | null>();
  for (const name of names) {
    const key = name.toLowerCase();
    if (!key) continue;
    const date = Object.hasOwn(latest, key) ? latest[key] : null;
    plays.set(key, typeof date === "string" ? date : null);
  }
  return plays;
}

/** Whether the requesters have watched the item: all of them (true) or none (false). */
export function requesterWatchedOf(
  item: Record<string, unknown>,
  requesters: readonly SeerrRequester[] | undefined,
): RequesterWatchValue<boolean> {
  const plays = playsByAccount(item);
  if (!plays || !requesters?.length) return UNKNOWN;
  // A requester with no known account may or may not have watched it.
  if (requesters.some((r) => !r.account)) return UNKNOWN;
  const watched = requesters.filter((r) => plays.has(r.account!.toLowerCase())).length;
  if (watched === requesters.length) return { known: true, value: true };
  return watched === 0 ? { known: true, value: false } : UNKNOWN;
}

/** When anyone but the requesters last played the item, as an ISO string, or null when nobody else has. */
export function othersLastPlayedOf(
  item: Record<string, unknown>,
  requesters: readonly SeerrRequester[] | undefined,
): RequesterWatchValue<string | null> {
  const plays = playsByAccount(item);
  if (!plays || !requesters?.length) return UNKNOWN;
  const accounts = new Set(requesters.map((r) => r.account?.toLowerCase()));
  const others = [...plays].filter(([account]) => !accounts.has(account));
  if (others.length === 0) return { known: true, value: null };
  // Any of these accounts could be the requester Seerr knows no account for.
  if (requesters.some((r) => !r.account)) return UNKNOWN;
  // ISO strings of one form (`latestPlayByUser`) order as their dates.
  const dates = others.map(([, date]) => date).filter((date): date is string => date !== null).sort();
  // Someone else played it, but no play says when: not "never".
  return dates.length > 0 ? { known: true, value: dates[dates.length - 1] } : UNKNOWN;
}

/**
 * The share of a show's episodes each requester has watched, 0–100, one per
 * requester. Unknown on a record that carries no show aggregates.
 */
export function requesterEpisodePercentagesOf(
  item: Record<string, unknown>,
  requesters: readonly SeerrRequester[] | undefined,
): RequesterWatchValue<number[]> {
  const counts = item[USER_WATCHED_EPISODES_MAP];
  const total = item.availableEpisodeCount;
  if (!counts || typeof counts !== "object" || typeof total !== "number" || total <= 0) return UNKNOWN;
  if (!requesters?.length || requesters.some((r) => !r.account)) return UNKNOWN;
  return {
    known: true,
    value: requesters.map((r) => {
      const account = r.account!.toLowerCase();
      const watched = Object.hasOwn(counts, account) ? Number((counts as Record<string, unknown>)[account]) : 0;
      return (watched / total) * 100;
    }),
  };
}

/** Any requester criterion's value for an item; the percentage has one per requester. */
export function requesterWatchValueOf(
  field: string,
  item: Record<string, unknown>,
  requesters: readonly SeerrRequester[] | undefined,
): RequesterWatchValue<boolean | string | number[] | null> {
  if (field === REQUESTER_WATCHED_FIELD) return requesterWatchedOf(item, requesters);
  if (field === REQUESTER_EPISODE_PERCENT_FIELD) return requesterEpisodePercentagesOf(item, requesters);
  return othersLastPlayedOf(item, requesters);
}
