import { prisma } from "@/lib/db";
import {
  SeerrClient,
  seerrMediaUsername,
  seerrRequesterKey,
  type SeerrRequest,
} from "@/lib/seerr/seerr-client";
import { walkSeerrRequests } from "@/lib/seerr/request-walk";
import {
  countShowEpisodes,
  loadLocalShows,
  type SeerrShowRef,
} from "@/lib/seerr/library-match";
import { appCache } from "@/lib/cache/memory-cache";
import { INTEGRATIONS_HEALTH_CACHE_KEY } from "@/lib/cache/invalidate";
import { invalidateSeerrMetadataCache } from "@/lib/lifecycle/fetch-seerr-metadata";
import { completedPlaySql } from "@/lib/media/watch-completion";
import { logger } from "@/lib/logger";

/** One account's completed play of one title, by the title's dedupKey. */
export interface CompletedPlayPair {
  serverUsername: string;
  dedupKey: string;
}

/**
 * Which of `usernames` completed a play of an item whose `dedupKey` is in
 * `dedupKeys`: one row per (account, dedupKey), so every copy of a title on
 * every server counts. Shared by the request stats and the requester
 * drill-down, which must agree.
 *
 * Raw SQL with the keys as ONE array parameter (`= ANY($1::text[])`): the list
 * is every requested episode of every requested show, as long as the library.
 * As a Prisma `in` inside the WatchHistory -> MediaItem relation filter it goes
 * out as ~32,766 bind parameters per statement, and under some planner
 * statistics Postgres compares every row against that whole list. The
 * completed-play predicate is the shared one (`completedPlaySql`).
 */
export async function completedPlaysByDedupKey(options: {
  dedupKeys: string[];
  usernames: string[];
  type?: "MOVIE" | "SERIES";
  episodesOnly?: boolean;
}): Promise<CompletedPlayPair[]> {
  const { dedupKeys, usernames, type, episodesOnly } = options;
  if (dedupKeys.length === 0 || usernames.length === 0) return [];
  const params: unknown[] = [dedupKeys, usernames];
  const conditions = [
    `mi."dedupKey" = ANY($1::text[])`,
    `wh."serverUsername" = ANY($2::text[])`,
    completedPlaySql("wh"),
  ];
  if (type) {
    params.push(type);
    conditions.push(`mi."type" = $${params.length}::"LibraryType"`);
  }
  if (episodesOnly) conditions.push(`mi."episodeNumber" IS NOT NULL`);
  return prisma.$queryRawUnsafe<CompletedPlayPair[]>(
    `SELECT DISTINCT wh."serverUsername" AS "serverUsername", mi."dedupKey" AS "dedupKey"
       FROM "WatchHistory" wh
       JOIN "MediaItem" mi ON mi."id" = wh."mediaItemId"
      WHERE ${conditions.join(" AND ")}`,
    ...params,
  );
}

const STATS_TTL_MS = 60_000;
const STATS_CACHE_KEY = "seerr-request-stats";
/** The per-requester drill-down (`/api/seerr/users/[userKey]/requests`) caches under this prefix. */
export const USER_REQUESTS_CACHE_PREFIX = "seerr-user-requests:";
/** Each requester's proxied avatar (`/api/seerr/users/[userKey]/avatar`) caches under this prefix. */
export const USER_AVATAR_CACHE_PREFIX = "seerr-avatar:";
const AVATAR_SOURCES_CACHE_KEY = "seerr-avatar-sources";
const AVATAR_SOURCES_TTL_MS = 60 * 60_000;

export interface SeerrAvatarSource {
  avatar: string;
  instanceId: string;
}

/**
 * Where each requester's avatar comes from, as the last stats computations
 * found it. Kept apart from the stats (one entry, an hour, merged across
 * computations, partial ones included) so an avatar request does not have to
 * recompute the whole stats — which a partial result, never cached, would make
 * it do every time.
 */
export function getSeerrAvatarSource(userKey: string): SeerrAvatarSource | undefined {
  return appCache.get<Map<string, SeerrAvatarSource>>(AVATAR_SOURCES_CACHE_KEY)?.get(userKey);
}

function rememberAvatarSources(users: SeerrUserRequestStats[]): void {
  const sources = new Map(appCache.get<Map<string, SeerrAvatarSource>>(AVATAR_SOURCES_CACHE_KEY) ?? []);
  for (const u of users) {
    if (u.avatar && u.avatarInstanceId) sources.set(u.userKey, { avatar: u.avatar, instanceId: u.avatarInstanceId });
  }
  appCache.set(AVATAR_SOURCES_CACHE_KEY, sources, AVATAR_SOURCES_TTL_MS);
}

export interface SeerrUserRequestStats {
  /** Stable identity key — see `seerrRequesterKey`. */
  userKey: string;
  seerrUsername: string;
  plexUsername: string | null;
  /** The media-server account name watch history is matched on (`seerrMediaUsername`); null when Seerr knows none. */
  mediaUsername: string | null;
  avatar: string | null;
  /** The instance `avatar` came from — a relative avatar path is fetched from it (`/api/seerr/users/[userKey]/avatar`). */
  avatarInstanceId: string | null;
  requestCount: number;
  movieCount: number;
  /** TV REQUESTS — Seerr creates one per later batch of seasons, so not shows. */
  seriesCount: number;
  /** Distinct shows those TV requests are for (the unit `seriesWithAnyEpisodeWatched` counts in). */
  distinctSeriesCount: number;
  /** Movie REQUESTS whose movie the user watched (same unit as `movieCount`). */
  moviesWatched: number;
  seriesWithAnyEpisodeWatched: number;
  episodesWatched: number;
  episodesAvailable: number;
  /** False when the user has no media-server account name (no watch correlation possible). */
  correlatable: boolean;
}

interface SeerrRequestStatsResult {
  configured: boolean;
  /**
   * True when at least one instance's request list could not be read in full
   * (unreachable, a page failed, the listing shifted mid-walk). The counts then
   * cover only what was read, and the result is not cached.
   */
  partial: boolean;
  users: SeerrUserRequestStats[];
  totals: {
    requestCount: number;
    movieCount: number;
    seriesCount: number;
    moviesWatched: number;
    episodesWatched: number;
    episodesAvailable: number;
  };
}

interface UserAccumulator {
  seerrUsername: string;
  plexUsername: string | null;
  /** Account name watch history is matched on — see `seerrMediaUsername`. */
  mediaUsername: string | null;
  avatar: string | null;
  avatarInstanceId: string | null;
  total: number;
  movies: number;
  series: number;
  /** tmdbId → number of movie requests for it (HD + 4K, several instances). */
  movieRequestsByTmdb: Map<number, number>;
  seriesRefs: SeerrShowRef[];
}

export async function getSeerrRequestStats(
  userId: string
): Promise<SeerrRequestStatsResult> {
  // Never cache a truncated walk — the next load retries it.
  return appCache.getOrSet(STATS_CACHE_KEY, () => computeSeerrRequestStats(userId), STATS_TTL_MS, {
    shouldCache: (result) => !result.partial,
  });
}

/**
 * Drop every cached Seerr-derived answer. Called by the Seerr instance
 * create/update/delete routes, so removing or disabling an instance doesn't
 * leave the dashboard card, the drill-down, the integration health banner and
 * the rule editor's previews reporting it for another minute.
 */
export function invalidateSeerrCaches(): void {
  appCache.invalidate(STATS_CACHE_KEY);
  appCache.invalidatePrefix(USER_REQUESTS_CACHE_PREFIX);
  appCache.invalidatePrefix(USER_AVATAR_CACHE_PREFIX);
  appCache.invalidate(AVATAR_SOURCES_CACHE_KEY);
  appCache.invalidate(INTEGRATIONS_HEALTH_CACHE_KEY);
  invalidateSeerrMetadataCache();
}

async function computeSeerrRequestStats(
  userId: string
): Promise<SeerrRequestStatsResult> {
  const instances = await prisma.seerrInstance.findMany({
    where: { userId, enabled: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  if (instances.length === 0) {
    return {
      configured: false,
      partial: false,
      users: [],
      totals: {
        requestCount: 0,
        movieCount: 0,
        seriesCount: 0,
        moviesWatched: 0,
        episodesWatched: 0,
        episodesAvailable: 0,
      },
    };
  }

  const accumulators = new Map<string, UserAccumulator>();
  let partial = false;

  // Every instance is walked at once — one that is down must not hold back
  // the others — and fails fast: this is the dashboard, and a failed walk is
  // never cached, so a dead instance's retry budget would be paid on every
  // load. Results are then folded in instance order, so which requester's
  // name and avatar a row shows does not depend on which walk finished first.
  const walks = await Promise.all(
    instances.map(async (instance) => {
      const client = new SeerrClient(instance.url, instance.apiKey);
      // Buffer per instance: a walk that fails partway contributes nothing
      // rather than an arbitrary prefix of its requests.
      const requests: SeerrRequest[] = [];
      try {
        await walkSeerrRequests(
          client,
          { instanceName: instance.name, failFast: true },
          (req) => requests.push(req),
        );
        return { instanceId: instance.id, requests };
      } catch (error) {
        logger.warn(
          "Seerr",
          `Failed to fetch requests from ${instance.name} for stats`,
          { error: error instanceof Error ? error.message : String(error) }
        );
        return null;
      }
    }),
  );

  for (const walk of walks) {
    if (!walk) {
      partial = true;
      continue;
    }
    const { instanceId, requests } = walk;
    for (const req of requests) {
      const requester = req.requestedBy;
      const key = seerrRequesterKey(requester);
      if (!requester || !key) continue;
      let acc = accumulators.get(key);
      if (!acc) {
        acc = {
          seerrUsername:
            requester.username || requester.plexUsername || requester.jellyfinUsername || requester.email,
          plexUsername: requester.plexUsername ?? null,
          mediaUsername: seerrMediaUsername(requester),
          avatar: requester.avatar || null,
          avatarInstanceId: requester.avatar ? instanceId : null,
          total: 0,
          movies: 0,
          series: 0,
          movieRequestsByTmdb: new Map(),
          seriesRefs: [],
        };
        accumulators.set(key, acc);
      }
      // A requester keyed by its plexUsername shares it with every requester
      // folded into this key, so adopting a later one is unambiguous — and
      // makes correlation independent of which instance/request came first.
      if (acc.plexUsername == null && requester.plexUsername) acc.plexUsername = requester.plexUsername;
      if (acc.mediaUsername == null) acc.mediaUsername = seerrMediaUsername(requester);
      if (acc.avatar == null && requester.avatar) {
        acc.avatar = requester.avatar;
        acc.avatarInstanceId = instanceId;
      }
      acc.total++;
      if (req.type === "movie") {
        acc.movies++;
        const tmdb = req.media?.tmdbId;
        if (tmdb) acc.movieRequestsByTmdb.set(tmdb, (acc.movieRequestsByTmdb.get(tmdb) ?? 0) + 1);
      } else if (req.type === "tv") {
        acc.series++;
        if (req.media?.tvdbId || req.media?.tmdbId) {
          acc.seriesRefs.push({ tvdbId: req.media.tvdbId, tmdbId: req.media.tmdbId });
        }
      }
    }
  }

  const watchMaps = await buildWatchMaps(userId, accumulators);

  const users: SeerrUserRequestStats[] = [];
  for (const [userKey, acc] of accumulators.entries()) {
    const correlatable = acc.mediaUsername != null;
    let moviesWatched = 0;
    let seriesWithAnyEpisodeWatched = 0;
    let episodesWatched = 0;
    let episodesAvailable = 0;

    if (correlatable) {
      // Counted per REQUEST, like the denominator (`movieCount`) and like the
      // drill-down: counting distinct watched movies over every request made
      // an HD + 4K request for one watched film read 50%.
      const movieKeys = watchMaps.watchedMoviesByUser.get(acc.mediaUsername!) ?? new Set<number>();
      for (const [tmdb, n] of acc.movieRequestsByTmdb) {
        if (movieKeys.has(tmdb)) moviesWatched += n;
      }

      // Each show counts once however many requests (season batches, HD/4K,
      // several instances) point at it.
      const seriesWatch = watchMaps.watchedEpisodesByUser.get(acc.mediaUsername!);
      const seen = new Set<string>();
      for (const ref of acc.seriesRefs) {
        const show = watchMaps.shows.resolve(ref);
        if (!show || seen.has(show.seriesKey)) continue;
        seen.add(show.seriesKey);
        episodesAvailable += countShowEpisodes(show);
        const watchedSet = seriesWatch?.get(show.seriesKey);
        if (watchedSet && watchedSet.size > 0) {
          seriesWithAnyEpisodeWatched++;
          episodesWatched += watchedSet.size;
        }
      }
    }

    users.push({
      userKey,
      seerrUsername: acc.seerrUsername,
      plexUsername: acc.plexUsername,
      mediaUsername: acc.mediaUsername,
      avatar: acc.avatar,
      avatarInstanceId: acc.avatarInstanceId,
      requestCount: acc.total,
      movieCount: acc.movies,
      seriesCount: acc.series,
      distinctSeriesCount: new Set(
        acc.seriesRefs.map((r) => (r.tmdbId ? `tmdb:${r.tmdbId}` : `tvdb:${r.tvdbId}`)),
      ).size,
      moviesWatched,
      seriesWithAnyEpisodeWatched,
      episodesWatched,
      episodesAvailable,
      correlatable,
    });
  }

  users.sort((a, b) => b.requestCount - a.requestCount || a.seerrUsername.localeCompare(b.seerrUsername));
  rememberAvatarSources(users);

  const totals = users.reduce(
    (acc, u) => {
      acc.requestCount += u.requestCount;
      acc.movieCount += u.movieCount;
      acc.seriesCount += u.seriesCount;
      acc.moviesWatched += u.moviesWatched;
      acc.episodesWatched += u.episodesWatched;
      acc.episodesAvailable += u.episodesAvailable;
      return acc;
    },
    {
      requestCount: 0,
      movieCount: 0,
      seriesCount: 0,
      moviesWatched: 0,
      episodesWatched: 0,
      episodesAvailable: 0,
    }
  );

  return { configured: true, partial, users, totals };
}

interface WatchMaps {
  /** media username → set of TMDB IDs the user has watched. */
  watchedMoviesByUser: Map<string, Set<number>>;
  /** media username → (show seriesKey → set of canonical episode dedupKeys watched). */
  watchedEpisodesByUser: Map<string, Map<string, Set<string>>>;
  /** The requested shows present in the library. */
  shows: Awaited<ReturnType<typeof loadLocalShows>>;
}

async function buildWatchMaps(
  userId: string,
  accumulators: Map<string, UserAccumulator>
): Promise<WatchMaps> {
  const tmdbIds = new Set<string>();
  const showRefs: SeerrShowRef[] = [];
  const usernames = new Set<string>();
  for (const acc of accumulators.values()) {
    for (const id of acc.movieRequestsByTmdb.keys()) tmdbIds.add(String(id));
    showRefs.push(...acc.seriesRefs);
    if (acc.mediaUsername) usernames.add(acc.mediaUsername);
  }

  const empty: WatchMaps = {
    watchedMoviesByUser: new Map(),
    watchedEpisodesByUser: new Map(),
    shows: await loadLocalShows([], []),
  };

  if (usernames.size === 0 || (tmdbIds.size === 0 && showRefs.length === 0)) {
    return empty;
  }

  const servers = await prisma.mediaServer.findMany({
    where: { userId, enabled: true },
    select: { id: true },
  });
  const serverIds = servers.map((s) => s.id);
  if (serverIds.length === 0) return empty;

  // Canonical movies the user owns, keyed by tmdbId → set of dedupKeys.
  const movieMap = new Map<number, Set<string>>();
  if (tmdbIds.size > 0) {
    const movies = await prisma.mediaItem.findMany({
      where: {
        type: "MOVIE",
        dedupCanonical: true,
        library: { mediaServerId: { in: serverIds } },
        externalIds: { some: { source: "TMDB", externalId: { in: Array.from(tmdbIds) } } },
      },
      select: {
        dedupKey: true,
        externalIds: { where: { source: "TMDB" }, select: { externalId: true } },
      },
    });
    for (const m of movies) {
      const tmdbStr = m.externalIds[0]?.externalId;
      if (!tmdbStr || !m.dedupKey) continue;
      const tmdb = Number(tmdbStr);
      if (!Number.isFinite(tmdb)) continue;
      let set = movieMap.get(tmdb);
      if (!set) {
        set = new Set();
        movieMap.set(tmdb, set);
      }
      set.add(m.dedupKey);
    }
  }

  const shows = await loadLocalShows(serverIds, showRefs);

  // Build watch maps via WatchHistory rows for usernames of interest.
  const usernameList = Array.from(usernames);
  const watchedMoviesByUser = new Map<string, Set<number>>();
  const watchedEpisodesByUser = new Map<string, Map<string, Set<string>>>();

  // Watch history for movies — match by either canonical mediaItemId OR same dedupKey
  // (handles the case where the user watched on a non-canonical copy on another server).
  //
  // Both queries below filter to completed plays. The whole point of this stat
  // is "did the requester actually watch what they asked for" — a Tracearr row
  // with `watched = false` is someone starting it and giving up, which is the
  // opposite answer, and counting it would report a request as satisfied when
  // it demonstrably was not. Native rows carry a null `watched` and still
  // count under the shared predicate.
  if (movieMap.size > 0) {
    const movieDedupKeys = new Set<string>();
    const tmdbByDedupKey = new Map<string, number>();
    for (const [tmdb, set] of movieMap.entries()) {
      for (const k of set) {
        movieDedupKeys.add(k);
        tmdbByDedupKey.set(k, tmdb);
      }
    }
    const rows = await completedPlaysByDedupKey({
      dedupKeys: Array.from(movieDedupKeys),
      usernames: usernameList,
      type: "MOVIE",
    });
    for (const row of rows) {
      const dk = row.dedupKey;
      const tmdb = tmdbByDedupKey.get(dk);
      if (tmdb == null) continue;
      let set = watchedMoviesByUser.get(row.serverUsername);
      if (!set) {
        set = new Set();
        watchedMoviesByUser.set(row.serverUsername, set);
      }
      set.add(tmdb);
    }
  }

  if (shows.shows.size > 0) {
    const showByDedupKey = new Map<string, string>();
    for (const show of shows.shows.values()) {
      for (const ep of show.episodes) if (ep.dedupKey) showByDedupKey.set(ep.dedupKey, show.seriesKey);
    }
    const rows = showByDedupKey.size === 0 ? [] : await completedPlaysByDedupKey({
      dedupKeys: Array.from(showByDedupKey.keys()),
      usernames: usernameList,
      type: "SERIES",
      episodesOnly: true,
    });
    for (const row of rows) {
      const dk = row.dedupKey;
      const seriesKey = showByDedupKey.get(dk);
      if (seriesKey == null) continue;
      let perUser = watchedEpisodesByUser.get(row.serverUsername);
      if (!perUser) {
        perUser = new Map();
        watchedEpisodesByUser.set(row.serverUsername, perUser);
      }
      let perSeries = perUser.get(seriesKey);
      if (!perSeries) {
        perSeries = new Set();
        perUser.set(seriesKey, perSeries);
      }
      perSeries.add(dk);
    }
  }

  return { watchedMoviesByUser, watchedEpisodesByUser, shows };
}
