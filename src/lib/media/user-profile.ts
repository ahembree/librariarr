import { prisma } from "@/lib/db";
import { completedPlaySql } from "@/lib/media/watch-completion";
import { seriesTitleOf } from "@/lib/media/display-title";

/**
 * One media-server user's watch profile — an account name as plays record it
 * (`WatchHistory.serverUsername`), on every server of the admin's or on one.
 *
 * Counts every stored play, as the History page does (its "View All History"
 * link must agree with the figure beside it): this is engagement, like
 * `watch-analytics.ts`, and feeds nothing destructive. Only `completedPlays`
 * applies the shared completed-play predicate.
 */

/** How many entries each top list and each ranked breakdown holds. */
export const USER_PROFILE_TOP_LIMIT = 10;
/** How many calendar months the activity strip covers, the current one included. */
export const USER_PROFILE_ACTIVITY_MONTHS = 12;

export interface UserProfileServer {
  id: string;
  name: string;
  type: string;
  plays: number;
  firstPlayedAt: Date | null;
  lastPlayedAt: Date | null;
}

export interface UserProfileTopTitle {
  /** The copy most recently played: the detail page and poster to open (an episode or track for a show or artist). */
  mediaItemId: string;
  title: string;
  year: number | null;
  plays: number;
  /** Distinct episodes (shows) or tracks (artists) played; 1 for a movie. */
  items: number;
  lastPlayedAt: Date | null;
  /** The show's identity (`MediaItem.seriesKey`); null for movies and artists. */
  seriesKey: string | null;
}

export interface UserProfileBreakdownEntry {
  name: string;
  plays: number;
}

export interface UserProfile {
  username: string;
  /** Every server the account played on, most plays first — not only the one in scope. */
  servers: UserProfileServer[];
  totals: {
    plays: number;
    completedPlays: number;
    /** Distinct titles played (copies of one title on several servers count once). */
    items: number;
    movies: number;
    episodes: number;
    shows: number;
    tracks: number;
    artists: number;
    /**
     * Milliseconds: the watch time a Tracearr play records, else the runtime
     * of a completed native play (native history records no watch time).
     */
    watchTimeMs: number;
    firstPlayedAt: Date | null;
    lastPlayedAt: Date | null;
  };
  playsByType: { MOVIE: number; SERIES: number; MUSIC: number };
  /** Plays per calendar month (UTC), oldest first, `YYYY-MM`; months without a play are 0. */
  monthly: Array<{ month: string; plays: number }>;
  topMovies: UserProfileTopTitle[];
  topShows: UserProfileTopTitle[];
  topArtists: UserProfileTopTitle[];
  platforms: UserProfileBreakdownEntry[];
  devices: UserProfileBreakdownEntry[];
  /**
   * The stream decision of each play (`streamDecision()` in SQL, as the History
   * page's Stream column sorts it); `unknown` is every play recording none —
   * every native one.
   */
  streams: { directPlay: number; directStream: number; transcode: number; unknown: number };
}

/** `streamDecision()` (src/lib/media/stream-decision.ts) as one SQL label per play. */
const STREAM_DECISION_SQL = `CASE
    WHEN wh."isTranscode" IS NULL AND COALESCE(wh."videoDecision", '') = '' AND COALESCE(wh."audioDecision", '') = '' THEN 'unknown'
    WHEN wh."isTranscode" IS TRUE OR wh."videoDecision" = 'transcode' OR wh."audioDecision" = 'transcode' THEN 'transcode'
    WHEN wh."videoDecision" = 'copy' OR wh."audioDecision" = 'copy' THEN 'directStream'
    ELSE 'directPlay'
  END`;

/** One title however many servers hold a copy of it. */
const TITLE_IDENTITY_SQL = `COALESCE(mi."dedupKey", mi.id)`;

/** The value of `expr` on the group's most recently played row. */
function latest(expr: string): string {
  return `(ARRAY_AGG(${expr} ORDER BY wh."watchedAt" DESC NULLS LAST, wh.id DESC))[1]`;
}

interface Scope {
  where: string;
  params: unknown[];
}

function scopeOf(userId: string, username: string, serverId: string | null): Scope {
  const params: unknown[] = [userId, username];
  let where = `ms."userId" = $1 AND wh."serverUsername" = $2`;
  if (serverId) {
    params.push(serverId);
    where += ` AND wh."mediaServerId" = $3`;
  }
  return { where, params };
}

const FROM = `FROM "WatchHistory" wh
  JOIN "MediaServer" ms ON ms.id = wh."mediaServerId"`;
const FROM_ITEMS = `${FROM}
  JOIN "MediaItem" mi ON mi.id = wh."mediaItemId"`;

interface ServerRow {
  id: string;
  name: string;
  type: string;
  plays: number;
  firstPlayedAt: Date | null;
  lastPlayedAt: Date | null;
}

interface TotalsRow {
  plays: number;
  completedPlays: number;
  items: number;
  movies: number;
  episodes: number;
  shows: number;
  tracks: number;
  artists: number;
  watchTimeMs: bigint | number | null;
  moviePlays: number;
  seriesPlays: number;
  musicPlays: number;
}

interface TopRow {
  mediaItemId: string;
  title: string | null;
  episodeTitle: string | null;
  year: number | null;
  plays: number;
  items: number;
  lastPlayedAt: Date | null;
  seriesKey: string | null;
}

/** `YYYY-MM` of a UTC date. */
function monthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** The last `count` calendar months (UTC) ending with the one `now` falls in, oldest first. */
export function activityMonths(now: Date, count: number = USER_PROFILE_ACTIVITY_MONTHS): string[] {
  const months: string[] = [];
  for (let back = count - 1; back >= 0; back--) {
    months.push(monthKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1))));
  }
  return months;
}

async function loadTopTitles(scope: Scope, type: "MOVIE" | "SERIES" | "MUSIC"): Promise<UserProfileTopTitle[]> {
  // Movies group by title identity; shows by `seriesKey` (never the show's
  // name: two same-titled shows are two shows); artists by their normalised
  // name (`normalizeArtistTitle`: trimmed, lower-cased).
  const group =
    type === "MOVIE" ? TITLE_IDENTITY_SQL
      : type === "SERIES" ? `mi."seriesKey"`
        : `LOWER(TRIM(mi."parentTitle"))`;
  const title = type === "MOVIE" ? `mi.title` : `mi."parentTitle"`;
  const present =
    type === "MOVIE" ? "TRUE"
      : type === "SERIES" ? `mi."seriesKey" IS NOT NULL`
        : `NULLIF(TRIM(mi."parentTitle"), '') IS NOT NULL`;
  const n = scope.params.length;
  const rows = await prisma.$queryRawUnsafe<TopRow[]>(
    `SELECT ${latest("mi.id")} AS "mediaItemId",
       ${latest(title)} AS "title",
       ${type === "SERIES" ? latest("mi.title") : "NULL::text"} AS "episodeTitle",
       ${type === "MOVIE" ? latest("mi.year") : "NULL::int"} AS "year",
       COUNT(*)::int AS "plays",
       COUNT(DISTINCT ${TITLE_IDENTITY_SQL})::int AS "items",
       MAX(wh."watchedAt") AS "lastPlayedAt",
       ${type === "SERIES" ? `mi."seriesKey"` : "NULL::text"} AS "seriesKey"
     ${FROM_ITEMS}
     WHERE ${scope.where} AND mi.type = $${n + 1}::"LibraryType" AND ${present}
     GROUP BY ${group}
     ORDER BY "plays" DESC, "lastPlayedAt" DESC NULLS LAST, "mediaItemId" ASC
     LIMIT $${n + 2}`,
    ...scope.params,
    type,
    USER_PROFILE_TOP_LIMIT,
  );
  // A show is named as everywhere else (`seriesTitleOf`): its episode's
  // `parentTitle`, else the episode's own title, else "Unknown".
  return rows.map(({ episodeTitle, ...row }) => ({
    ...row,
    title: type === "SERIES" ? seriesTitleOf({ parentTitle: row.title, title: episodeTitle }) : row.title ?? "",
  }));
}

async function loadBreakdown(scope: Scope, column: "platform" | "deviceName"): Promise<UserProfileBreakdownEntry[]> {
  const n = scope.params.length;
  return prisma.$queryRawUnsafe<UserProfileBreakdownEntry[]>(
    `SELECT wh."${column}" AS "name", COUNT(*)::int AS "plays"
     ${FROM}
     WHERE ${scope.where} AND NULLIF(TRIM(wh."${column}"), '') IS NOT NULL
     GROUP BY wh."${column}"
     ORDER BY "plays" DESC, "name" ASC
     LIMIT $${n + 1}`,
    ...scope.params,
    USER_PROFILE_TOP_LIMIT,
  );
}

/**
 * The profile of `username` across the admin's servers (or `serverId` alone),
 * or null when the account has no play there — the user page's 404.
 */
export async function loadUserProfile(options: {
  userId: string;
  username: string;
  serverId?: string | null;
  now?: Date;
}): Promise<UserProfile | null> {
  const serverId = options.serverId ?? null;
  const scope = scopeOf(options.userId, options.username, serverId);
  // Every server the account played on, whatever the scope: the page offers
  // them as its server switch.
  const everywhere = scopeOf(options.userId, options.username, null);

  const servers = await prisma.$queryRawUnsafe<ServerRow[]>(
    `SELECT ms.id, ms.name, ms.type::text AS "type",
       COUNT(*)::int AS "plays",
       MIN(wh."watchedAt") AS "firstPlayedAt",
       MAX(wh."watchedAt") AS "lastPlayedAt"
     ${FROM}
     WHERE ${everywhere.where}
     GROUP BY ms.id, ms.name, ms.type
     ORDER BY "plays" DESC, ms.name ASC, ms.id ASC`,
    ...everywhere.params,
  );
  const inScope = serverId ? servers.filter((s) => s.id === serverId) : servers;
  if (inScope.length === 0) return null;

  const months = activityMonths(options.now ?? new Date());
  const since = new Date(`${months[0]}-01T00:00:00.000Z`);
  const n = scope.params.length;

  const [totalsRows, monthlyRows, streamRows, topMovies, topShows, topArtists, platforms, devices] = await Promise.all([
    prisma.$queryRawUnsafe<TotalsRow[]>(
      `SELECT COUNT(*)::int AS "plays",
         COUNT(*) FILTER (WHERE ${completedPlaySql("wh")})::int AS "completedPlays",
         COUNT(DISTINCT ${TITLE_IDENTITY_SQL})::int AS "items",
         COUNT(DISTINCT ${TITLE_IDENTITY_SQL}) FILTER (WHERE mi.type = 'MOVIE')::int AS "movies",
         COUNT(DISTINCT ${TITLE_IDENTITY_SQL}) FILTER (WHERE mi.type = 'SERIES')::int AS "episodes",
         COUNT(DISTINCT mi."seriesKey") FILTER (WHERE mi.type = 'SERIES')::int AS "shows",
         COUNT(DISTINCT ${TITLE_IDENTITY_SQL}) FILTER (WHERE mi.type = 'MUSIC')::int AS "tracks",
         COUNT(DISTINCT LOWER(TRIM(mi."parentTitle"))) FILTER (WHERE mi.type = 'MUSIC' AND NULLIF(TRIM(mi."parentTitle"), '') IS NOT NULL)::int AS "artists",
         SUM(COALESCE(wh."durationMs", CASE WHEN ${completedPlaySql("wh")} THEN mi.duration END))::bigint AS "watchTimeMs",
         COUNT(*) FILTER (WHERE mi.type = 'MOVIE')::int AS "moviePlays",
         COUNT(*) FILTER (WHERE mi.type = 'SERIES')::int AS "seriesPlays",
         COUNT(*) FILTER (WHERE mi.type = 'MUSIC')::int AS "musicPlays"
       ${FROM_ITEMS}
       WHERE ${scope.where}`,
      ...scope.params,
    ),
    prisma.$queryRawUnsafe<Array<{ month: string; plays: number }>>(
      `SELECT TO_CHAR(DATE_TRUNC('month', wh."watchedAt"), 'YYYY-MM') AS "month", COUNT(*)::int AS "plays"
       ${FROM}
       WHERE ${scope.where} AND wh."watchedAt" >= $${n + 1}
       GROUP BY 1`,
      ...scope.params,
      since,
    ),
    prisma.$queryRawUnsafe<Array<{ decision: keyof UserProfile["streams"]; plays: number }>>(
      `SELECT ${STREAM_DECISION_SQL} AS "decision", COUNT(*)::int AS "plays"
       ${FROM}
       WHERE ${scope.where}
       GROUP BY 1`,
      ...scope.params,
    ),
    loadTopTitles(scope, "MOVIE"),
    loadTopTitles(scope, "SERIES"),
    loadTopTitles(scope, "MUSIC"),
    loadBreakdown(scope, "platform"),
    loadBreakdown(scope, "deviceName"),
  ]);

  const t = totalsRows[0];
  const byMonth = new Map(monthlyRows.map((row) => [row.month, row.plays]));
  const streams: UserProfile["streams"] = { directPlay: 0, directStream: 0, transcode: 0, unknown: 0 };
  for (const row of streamRows) streams[row.decision] = row.plays;

  const firstPlayed = inScope.map((s) => s.firstPlayedAt).filter((d): d is Date => d != null);
  const lastPlayed = inScope.map((s) => s.lastPlayedAt).filter((d): d is Date => d != null);

  return {
    username: options.username,
    servers,
    totals: {
      plays: t.plays,
      completedPlays: t.completedPlays,
      items: t.items,
      movies: t.movies,
      episodes: t.episodes,
      shows: t.shows,
      tracks: t.tracks,
      artists: t.artists,
      watchTimeMs: Number(t.watchTimeMs ?? 0),
      firstPlayedAt: firstPlayed.length > 0 ? new Date(Math.min(...firstPlayed.map((d) => d.getTime()))) : null,
      lastPlayedAt: lastPlayed.length > 0 ? new Date(Math.max(...lastPlayed.map((d) => d.getTime()))) : null,
    },
    playsByType: { MOVIE: t.moviePlays, SERIES: t.seriesPlays, MUSIC: t.musicPlays },
    monthly: months.map((month) => ({ month, plays: byMonth.get(month) ?? 0 })),
    topMovies,
    topShows,
    topArtists,
    platforms,
    devices,
    streams,
  };
}
