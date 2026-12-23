/**
 * The requester criteria: a title's plays read against whoever requested it in
 * Seerr, resolved per item, so a rule names nobody.
 *
 *  - Watched by Requester (`seerrRequesterWatched`, boolean): true when every
 *    requester has a counted play of the title, false when none of them has.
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
 * A request is for a TITLE, not for one server's copy of it, so the plays are
 * those of every copy on every server (`attachTitlePlays`, title-plays.ts),
 * unlike Watched By User, which reads the item's own. An action through an Arr
 * app takes the title from every server too: judged on one copy, a movie its
 * requester watched on another server would read as never watched. A show is
 * read likewise: a play of any episode any server holds.
 *
 * All FAIL CLOSED where the answer is not known: the reader says so
 * (`known: false`) and the rule matches nothing, `negate` aside. "NOT Watched
 * by Requester" must not select what a requester may well have watched. So it
 * is not known for:
 *  - a title nobody (still) requests, or a record whose plays were not loaded;
 *  - a requester with no play, where they may have one we cannot see: a copy is
 *    on a server their account is not known on (`accountsOn`) or whose play
 *    history is not established (`TitleServer.established`; the evaluability
 *    guard answers only for the servers a rule set covers), or a play of the
 *    title was filed under no known name (`isUnattributed`);
 *  - Last Played by Others, where the latest such play has no date, may be a
 *    requester's own, or may be missing from such a history.
 *
 * Client-safe (no Prisma, no server imports).
 */

export const REQUESTER_WATCHED_FIELD = "seerrRequesterWatched";
export const OTHERS_LAST_PLAYED_FIELD = "seerrOthersLastPlayedAt";
export const REQUESTER_EPISODE_PERCENT_FIELD = "seerrRequesterEpisodePercentage";

/** Which servers an account Seerr links is one of: Plex's, or Jellyfin's and Emby's. */
export type SeerrAccountKind = "plex" | "jellyfin";

export interface SeerrAccount {
  kind: SeerrAccountKind;
  name: string;
}

/** One person who requested a title. */
export interface SeerrRequester {
  /** The requester's identity (`seerrRequesterKey`), as in `requestedBy`. */
  name: string;
  /** Every media-server account Seerr links to them; empty for a local Seerr user. */
  accounts: SeerrAccount[];
}

/** A server holding a copy of a title. */
export interface TitleServer {
  id: string;
  /** `MediaServer.type`. */
  type: string;
  /** Whether its play history is complete, as `checkWatchHistoryCompleteness` judges it. */
  established: boolean;
  /** Every username with a play on the server, lowercased. */
  users: ReadonlySet<string>;
}

/** One user's counted plays of one copy of a title. */
export interface TitlePlay {
  /** Lowercased `WatchHistory.serverUsername`. */
  user: string;
  /** Their latest dated play (ISO), or null when none of them has a date. */
  at: string | null;
  /** Whether any of them has no date. */
  undated: boolean;
  server: TitleServer;
}

/** The plays of every copy of a title, and the servers holding one. */
export interface TitlePlays {
  servers: TitleServer[];
  plays: TitlePlay[];
}

// Symbol keys, from the global registry so every bundle's copy of this module
// reads the same ones: they survive a spread (the engines copy records) and
// are left out of JSON, so no stored match or response carries who watched.
const TITLE_PLAYS = Symbol.for("librariarr.conditions.titlePlays");
const SHOW_PLAYS = Symbol.for("librariarr.conditions.showPlays");
const EPISODE_PLAYS = Symbol.for("librariarr.conditions.episodePlays");

type WithPlays = { [TITLE_PLAYS]?: TitlePlays; [SHOW_PLAYS]?: TitlePlays; [EPISODE_PLAYS]?: readonly TitlePlays[] };

/**
 * Set the plays an item's requester criteria read (in place). `show`: for an
 * episode, those of every episode of its show on any server, which a record
 * built for the show reads (`showPlaysOf`).
 */
export function setTitlePlays(item: object, plays: TitlePlays, show?: TitlePlays): void {
  (item as WithPlays)[TITLE_PLAYS] = plays;
  if (show) (item as WithPlays)[SHOW_PLAYS] = show;
}

/**
 * What a show's record carries of its episodes' plays, to spread onto it: the
 * plays of any episode (one only another server holds included), and each of
 * these episodes' own for the percentage. Overwrites
 * what the record copied from its representative episode. Empty when the plays
 * were not loaded.
 */
export function showPlaysOf(episodes: readonly object[]): object {
  const each: TitlePlays[] = [];
  const sources = new Set<TitlePlays>();
  for (const episode of episodes as readonly WithPlays[]) {
    const plays = episode[TITLE_PLAYS];
    if (!plays) return {};
    each.push(plays);
    sources.add(episode[SHOW_PLAYS] ?? plays);
  }
  const all: TitlePlays = {
    servers: [...new Set([...sources].flatMap((p) => p.servers))],
    plays: [...sources].flatMap((p) => p.plays),
  };
  return { [TITLE_PLAYS]: all, [EPISODE_PLAYS]: each };
}

/** The part of a show's plays an episode judged on its own carries beside its own (the percentage's). */
export function episodePlaysOfShow(show: object): object {
  const each = (show as WithPlays)[EPISODE_PLAYS];
  return each ? { [EPISODE_PLAYS]: each } : {};
}

/** A requester criterion's value for an item, or that it cannot be told. */
export type RequesterWatchValue<T> = { known: true; value: T } | { known: false };

const UNKNOWN = { known: false } as const;

/** Whether a field is one of the requester criteria. */
export function isRequesterWatchField(field: string): boolean {
  return field === REQUESTER_WATCHED_FIELD || field === OTHERS_LAST_PLAYED_FIELD || field === REQUESTER_EPISODE_PERCENT_FIELD;
}

/**
 * The names (lowercased) a requester's plays on a server are under, or none
 * when they are not known there. The accounts Seerr links for that kind of
 * server answer; without one, an account of the other kind does where somebody
 * of that name plays on the server.
 */
function accountsOn(requester: SeerrRequester, server: TitleServer): string[] {
  const kind: SeerrAccountKind = server.type === "PLEX" ? "plex" : "jellyfin";
  const own = requester.accounts.filter((a) => a.kind === kind).map((a) => a.name.toLowerCase());
  if (own.length > 0) return own;
  return requester.accounts.map((a) => a.name.toLowerCase()).filter((name) => server.users.has(name));
}

/**
 * Whether a play was stored under no known name: both history imports file one
 * whose account they cannot resolve as "Unknown". It may be anybody's.
 */
function isUnattributed(play: TitlePlay): boolean {
  return play.user === "" || play.user === "unknown";
}

function isPlayOf(requester: SeerrRequester, play: TitlePlay): boolean {
  return !isUnattributed(play) && accountsOn(requester, play.server).includes(play.user);
}

/** Whether one requester has watched a title, or null when that cannot be told. */
function hasWatched(requester: SeerrRequester, { servers, plays }: TitlePlays): boolean | null {
  if (plays.some((play) => isPlayOf(requester, play))) return true;
  if (plays.some(isUnattributed)) return null;
  return servers.length > 0 && servers.every((s) => s.established && accountsOn(requester, s).length > 0) ? false : null;
}

/** Whether the requesters have watched the title: all of them (true) or none (false). */
export function requesterWatchedOf(
  item: object,
  requesters: readonly SeerrRequester[] | undefined,
): RequesterWatchValue<boolean> {
  const plays = (item as WithPlays)[TITLE_PLAYS];
  if (!plays || !requesters?.length) return UNKNOWN;
  const answers = new Set(requesters.map((r) => hasWatched(r, plays)));
  const [answer] = answers;
  return answers.size === 1 && answer !== null ? { known: true, value: answer } : UNKNOWN;
}

/** When anyone but the requesters last played the title, as an ISO string, or null when nobody else has. */
export function othersLastPlayedOf(
  item: object,
  requesters: readonly SeerrRequester[] | undefined,
): RequesterWatchValue<string | null> {
  const title = (item as WithPlays)[TITLE_PLAYS];
  if (!title || !requesters?.length) return UNKNOWN;
  if (title.servers.some((server) => !server.established)) return UNKNOWN;
  // ISO strings of one form (`Date.toISOString`) order as their dates.
  let latest: string | null = null;
  const maybeOthers: TitlePlay[] = [];
  for (const play of title.plays) {
    if (requesters.some((r) => isPlayOf(r, play))) continue;
    if (isUnattributed(play) || requesters.some((r) => accountsOn(r, play.server).length === 0)) {
      maybeOthers.push(play);
      continue;
    }
    // Somebody else's play with no date may be the latest one.
    if (play.undated || play.at === null) return UNKNOWN;
    if (latest === null || play.at > latest) latest = play.at;
  }
  // A play that may be a requester's own matters only where it would be the latest.
  const settled = latest;
  if (maybeOthers.some((p) => p.undated || p.at === null || settled === null || p.at > settled)) return UNKNOWN;
  return { known: true, value: latest };
}

// A show's percentages are read once per episode where its episodes are judged
// one by one: worked out once per show and requesters.
const percentages = new WeakMap<readonly TitlePlays[], WeakMap<readonly SeerrRequester[], RequesterWatchValue<number[]>>>();

/**
 * The share of a show's episodes each requester has watched, 0–100, one per
 * requester. Unknown on a record that carries no show aggregates.
 */
export function requesterEpisodePercentagesOf(
  item: object,
  requesters: readonly SeerrRequester[] | undefined,
): RequesterWatchValue<number[]> {
  const episodes = (item as WithPlays)[EPISODE_PLAYS];
  if (!episodes?.length || !requesters?.length) return UNKNOWN;
  let perShow = percentages.get(episodes);
  if (!perShow) percentages.set(episodes, (perShow = new WeakMap()));
  let result = perShow.get(requesters);
  if (!result) perShow.set(requesters, (result = computePercentages(episodes, requesters)));
  return result;
}

function computePercentages(episodes: readonly TitlePlays[], requesters: readonly SeerrRequester[]): RequesterWatchValue<number[]> {
  const value: number[] = [];
  for (const requester of requesters) {
    let watched = 0;
    for (const episode of episodes) {
      const answer = hasWatched(requester, episode);
      if (answer === null) return UNKNOWN;
      if (answer) watched++;
    }
    value.push((watched / episodes.length) * 100);
  }
  return { known: true, value };
}

/** Any requester criterion's value for an item; the percentage has one per requester. */
export function requesterWatchValueOf(
  field: string,
  item: object,
  requesters: readonly SeerrRequester[] | undefined,
): RequesterWatchValue<boolean | string | number[] | null> {
  if (field === REQUESTER_WATCHED_FIELD) return requesterWatchedOf(item, requesters);
  if (field === REQUESTER_EPISODE_PERCENT_FIELD) return requesterEpisodePercentagesOf(item, requesters);
  return othersLastPlayedOf(item, requesters);
}
