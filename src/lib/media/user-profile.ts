import { prisma } from "@/lib/db";
import { completedPlaySql } from "@/lib/media/watch-completion";
import { seriesTitleOf } from "@/lib/media/display-title";
import { userRangeDays, userRangeSince, type UserRange } from "@/lib/media/user-url";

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
/** The width of one activity point: a day, a week (from Monday) or a calendar month. */
export type ActivityUnit = "day" | "week" | "month";

/** One activity point: its first day, its plays, and those plays per media type. */
export interface UserProfileActivityBucket {
  start: string;
  plays: number;
  byType: { MOVIE: number; SERIES: number; MUSIC: number };
}

/**
 * The earliest play date the profile believes. Media servers sometimes store
 * a placeholder (the Unix epoch, year 1) for a play's date; taken as the first
 * play, one such row stretched All Time's chart over decades of empty months
 * (or thousands of buckets) and named that date as the first play. Such plays
 * still count in the totals.
 */
export const PLAUSIBLE_PLAY_FLOOR = new Date("2000-01-01T00:00:00.000Z");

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
  /** The range the figures cover ("all" for every play). */
  range: UserRange;
  /** The server the figures cover, or null for every server. */
  serverId: string | null;
  /** The range's first instant, or null for all time. */
  since: Date | null;
  /**
   * Plays per day, week (from Monday) or calendar month, all in UTC, oldest
   * first; `start` is the bucket's first day (`YYYY-MM-DD`). A bucket without
   * a play is 0. The buckets span the range (for all time, from the first
   * plausible play in scope). `byType` splits `plays` per media type.
   */
  activity: { unit: ActivityUnit; buckets: UserProfileActivityBucket[] };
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

function scopeOf(userId: string, username: string, serverId: string | null, since: Date | null = null): Scope {
  const params: unknown[] = [userId, username];
  let where = `ms."userId" = $1 AND wh."serverUsername" = $2`;
  if (serverId) {
    params.push(serverId);
    where += ` AND wh."mediaServerId" = $${params.length}`;
  }
  if (since) {
    params.push(since);
    where += ` AND wh."watchedAt" >= $${params.length}`;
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

/** `YYYY-MM-DD` of a UTC date. */
function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** The first instant of the UTC day, week (from Monday, as Postgres' `date_trunc('week')`) or month holding `date`. */
export function truncateTo(unit: ActivityUnit, date: Date): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth();
  const d = date.getUTCDate();
  if (unit === "month") return new Date(Date.UTC(y, m, 1));
  if (unit === "week") return new Date(Date.UTC(y, m, d - ((date.getUTCDay() + 6) % 7)));
  return new Date(Date.UTC(y, m, d));
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The point width for a span of days: a day up to a month, a week up to a
 * year, a month beyond — so the line keeps a readable number of points
 * (7–31 days, 5–53 weeks, then months) whatever the span.
 */
export function activityUnitFor(spanDays: number): ActivityUnit {
  if (spanDays <= 31) return "day";
  return spanDays <= 366 ? "week" : "month";
}

/**
 * Where a range's figures start: its first day (`userRangeSince`), moved back
 * to the start of the week or month holding it when the range is drawn in
 * weeks or months, so the chart's first point is a whole one rather than a
 * few days of it (which read as a drop in activity). Null for all time.
 */
export function rangeStart(range: UserRange, now: Date): Date | null {
  const since = userRangeSince(range, now);
  const days = userRangeDays(range);
  return since && days != null ? truncateTo(activityUnitFor(days), since) : null;
}

/**
 * The activity buckets' first days (`YYYY-MM-DD`), oldest first: from the one
 * holding the range's first day to the one holding `now`. All time starts at
 * `firstPlayedAt` (the account's first play in scope; `now` when none has a
 * date), so it covers the whole history, at the width its span calls for.
 */
export function activityBuckets(
  range: UserRange,
  now: Date,
  firstPlayedAt: Date | null = null,
): { unit: ActivityUnit; starts: string[] } {
  const since = rangeStart(range, now) ?? (firstPlayedAt && firstPlayedAt < now ? firstPlayedAt : now);
  const spanDays = userRangeDays(range) ?? Math.floor((now.getTime() - since.getTime()) / DAY_MS) + 1;
  const unit = activityUnitFor(spanDays);
  const starts: string[] = [];
  const last = truncateTo(unit, now).getTime();
  for (let at = truncateTo(unit, since); at.getTime() <= last; ) {
    starts.push(dayKey(at));
    at = unit === "month"
      ? new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1))
      : new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + (unit === "week" ? 7 : 1)));
  }
  return { unit, starts };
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
  /** Only the plays of a recent stretch (`userRangeSince`); "all" or absent is every play. */
  range?: UserRange;
  now?: Date;
}): Promise<UserProfile | null> {
  const serverId = options.serverId ?? null;
  const range = options.range ?? "all";
  const now = options.now ?? new Date();
  const since = rangeStart(range, now);
  // Every figure counts only the range's plays; whether the account exists,
  // its first and last play and the server switch's servers do not.
  const scope = scopeOf(options.userId, options.username, serverId, since);
  // Every server the account played on, whatever the scope: the page offers
  // them as its server switch.
  const everywhere = scopeOf(options.userId, options.username, null);

  const servers = await prisma.$queryRawUnsafe<ServerRow[]>(
    `SELECT ms.id, ms.name, ms.type::text AS "type",
       COUNT(*) FILTER (WHERE $3::timestamp IS NULL OR wh."watchedAt" >= $3::timestamp)::int AS "plays",
       MIN(wh."watchedAt") FILTER (WHERE wh."watchedAt" >= $4::timestamp) AS "firstPlayedAt",
       MAX(wh."watchedAt") AS "lastPlayedAt"
     ${FROM}
     WHERE ${everywhere.where}
     GROUP BY ms.id, ms.name, ms.type
     ORDER BY COUNT(*) DESC, ms.name ASC, ms.id ASC`,
    ...everywhere.params,
    since,
    PLAUSIBLE_PLAY_FLOOR,
  );
  const inScope = serverId ? servers.filter((s) => s.id === serverId) : servers;
  if (inScope.length === 0) return null;

  const firstPlayed = inScope.map((s) => s.firstPlayedAt).filter((d): d is Date => d != null);
  const lastPlayed = inScope.map((s) => s.lastPlayedAt).filter((d): d is Date => d != null);
  const firstPlayedAt = firstPlayed.length > 0 ? new Date(Math.min(...firstPlayed.map((d) => d.getTime()))) : null;
  const lastPlayedAt = lastPlayed.length > 0 ? new Date(Math.max(...lastPlayed.map((d) => d.getTime()))) : null;
  const buckets = activityBuckets(range, now, firstPlayedAt);

  const [totalsRows, activityRows, streamRows, topMovies, topShows, topArtists, platforms, devices] = await Promise.all([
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
    prisma.$queryRawUnsafe<Array<{ start: string; type: "MOVIE" | "SERIES" | "MUSIC"; plays: number }>>(
      `SELECT TO_CHAR(DATE_TRUNC('${buckets.unit}', wh."watchedAt"), 'YYYY-MM-DD') AS "start",
         mi.type::text AS "type", COUNT(*)::int AS "plays"
       ${FROM_ITEMS}
       WHERE ${scope.where} AND wh."watchedAt" IS NOT NULL
       GROUP BY 1, 2`,
      ...scope.params,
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
  const byStart = new Map<string, UserProfileActivityBucket>(
    buckets.starts.map((start) => [start, { start, plays: 0, byType: { MOVIE: 0, SERIES: 0, MUSIC: 0 } }]),
  );
  for (const row of activityRows) {
    const bucket = byStart.get(row.start);
    // A play before the first bucket (dated before the plausible floor) is not drawn.
    if (!bucket) continue;
    bucket.plays += row.plays;
    bucket.byType[row.type] += row.plays;
  }
  const streams: UserProfile["streams"] = { directPlay: 0, directStream: 0, transcode: 0, unknown: 0 };
  for (const row of streamRows) streams[row.decision] = row.plays;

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
      firstPlayedAt,
      lastPlayedAt,
    },
    playsByType: { MOVIE: t.moviePlays, SERIES: t.seriesPlays, MUSIC: t.musicPlays },
    range,
    serverId,
    since,
    activity: { unit: buckets.unit, buckets: [...byStart.values()] },
    topMovies,
    topShows,
    topArtists,
    platforms,
    devices,
    streams,
  };
}
