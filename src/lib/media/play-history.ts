import { prisma } from "@/lib/db";
import { clampSkip, parsePage } from "@/lib/api/pagination";
import type { Prisma } from "@/generated/prisma/client";

/**
 * The shared shape of a per-play watch-history row — the `select` and the
 * serializer, used by every route that returns individual play events.
 *
 * Two routes do: the series-scoped one (a show, season or single episode) and
 * the item-scoped one (a movie, a track, or any single item). They differ only
 * in how they resolve WHICH `MediaItem`s are in scope; what a play looks like
 * once resolved is identical, so it is written once — a column added to one
 * and not the other would show the enriched detail on series pages and
 * silently omit it on movies.
 *
 * Not to be confused with `/api/media/[id]/history`, which answers a different
 * question: a per-user AGGREGATE for one item (username, play count, last
 * played), fetched live from the media server, with no per-play timestamps and
 * none of the Tracearr detail. It cannot be reused here.
 */

/** Page size bounds — mirrors /api/media/history so every play list behaves alike. */
const DEFAULT_PLAY_LIMIT = 50;
const MAX_PLAY_LIMIT = 200;

/**
 * Every column a play row exposes.
 *
 * A row's `source` says where it came from: `NATIVE` (the media-server scan,
 * which knows only who/when/what) or `TRACEARR` (an imported play event, which
 * additionally carries completion, transcode decisions and full stream
 * fidelity). Every Tracearr column is nullable and null on a native row, so
 * they are selected unconditionally and the UI renders each only when present
 * rather than as empty placeholders.
 */
const PLAY_HISTORY_SELECT = {
  id: true,
  serverUsername: true,
  watchedAt: true,
  deviceName: true,
  platform: true,
  source: true,
  sourceEventId: true,
  referenceId: true,
  watched: true,
  percentComplete: true,
  state: true,
  progressMs: true,
  durationMs: true,
  totalDurationMs: true,
  segmentCount: true,
  stoppedAt: true,
  player: true,
  product: true,
  isTranscode: true,
  videoDecision: true,
  audioDecision: true,
  bitrate: true,
  resolution: true,
  sourceVideoCodec: true,
  sourceAudioCodec: true,
  streamVideoCodec: true,
  streamAudioCodec: true,
  transcodeInfo: true,
  subtitleInfo: true,
  streamQuality: true,
  mediaItem: {
    select: {
      id: true,
      title: true,
      type: true,
      parentTitle: true,
      seasonNumber: true,
      episodeNumber: true,
    },
  },
  mediaServer: { select: { id: true, name: true, type: true } },
} satisfies Prisma.WatchHistorySelect;

type PlayRow = Prisma.WatchHistoryGetPayload<{ select: typeof PLAY_HISTORY_SELECT }>;

/** Serialize one play row for the wire (Dates → ISO, relations flattened). */
function serializePlayRow(row: PlayRow) {
  return {
    id: row.id,
    serverUsername: row.serverUsername,
    watchedAt: row.watchedAt?.toISOString() ?? null,
    deviceName: row.deviceName,
    platform: row.platform,
    source: row.source,
    sourceEventId: row.sourceEventId,
    referenceId: row.referenceId,
    watched: row.watched,
    percentComplete: row.percentComplete,
    state: row.state,
    progressMs: row.progressMs,
    durationMs: row.durationMs,
    totalDurationMs: row.totalDurationMs,
    segmentCount: row.segmentCount,
    stoppedAt: row.stoppedAt?.toISOString() ?? null,
    player: row.player,
    product: row.product,
    isTranscode: row.isTranscode,
    videoDecision: row.videoDecision,
    audioDecision: row.audioDecision,
    bitrate: row.bitrate,
    resolution: row.resolution,
    sourceVideoCodec: row.sourceVideoCodec,
    sourceAudioCodec: row.sourceAudioCodec,
    streamVideoCodec: row.streamVideoCodec,
    streamAudioCodec: row.streamAudioCodec,
    // Passed through verbatim. These are `Prisma.JsonValue`s — Tracearr's own
    // nested objects, stored as-is so the UI gets the full stream fidelity
    // without a scalar column per field. The UI reads them structurally;
    // nothing here reshapes or validates them.
    transcodeInfo: row.transcodeInfo,
    subtitleInfo: row.subtitleInfo,
    streamQuality: row.streamQuality,
    mediaItem: {
      id: row.mediaItem.id,
      title: row.mediaItem.title,
      type: row.mediaItem.type,
      parentTitle: row.mediaItem.parentTitle,
      seasonNumber: row.mediaItem.seasonNumber,
      episodeNumber: row.mediaItem.episodeNumber,
    },
    server: {
      id: row.mediaServer.id,
      name: row.mediaServer.name,
      type: row.mediaServer.type,
    },
  };
}

/**
 * Fetch one page of plays for an already-resolved set of media items.
 *
 * Callers resolve scope themselves — the series route by series identity, the
 * item route by id — and both must have applied their own ownership guard to
 * that resolution. The `mediaServer` filter below re-applies ownership anyway,
 * so a caller that resolved ids loosely still cannot read another owner's
 * plays.
 *
 * Dedup is deliberately NOT applied. A `WatchHistory` row is a real play event
 * recorded against the copy that was actually played; filtering to
 * `dedupCanonical` would silently drop every play that happened on a
 * non-canonical server. Each row carries its server so a multi-server library
 * stays legible.
 *
 * A `watched: false` row is returned like any other — this is display data, and
 * a partial play is a real play. Only the watch-state reconcile
 * (`src/lib/sync/watch-reconcile.ts`) cares about the completion threshold.
 */
export async function fetchPlayHistory(options: {
  userId: string;
  mediaItemIds: string[];
  serverId?: string | null;
  /** Only this media-server account's plays (exact match). */
  username?: string | null;
  page: number;
  limit: number;
}) {
  const { userId, mediaItemIds, serverId, username, page, limit } = options;

  if (mediaItemIds.length === 0) {
    return { items: [], pagination: { page, limit, hasMore: false, totalCount: 0 } };
  }

  // The page's play ids and the total in SQL, the item ids as one array
  // parameter: a show's episodes can outnumber the bind parameters one
  // statement takes, which a Prisma `in` list with `orderBy`/`take` or a
  // `count` refuses (P2029). The page's rows are then read by id.
  const params: unknown[] = [];
  const where = playScopeSql({ userId, mediaItemIds, serverId, username }, params);
  const pageParams = [...params, limit + 1, clampSkip((page - 1) * limit)];
  const [pageIds, counted] = await Promise.all([
    prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT wh.id FROM "WatchHistory" wh
         JOIN "MediaServer" ms ON ms.id = wh."mediaServerId"
        WHERE ${where}
        -- Newest play first. A unique tiebreaker after the user-visible sort
        -- keeps the order total, so paging can't duplicate or drop rows in a tie block.
        ORDER BY wh."watchedAt" DESC NULLS LAST, wh.id ASC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      ...pageParams,
    ),
    prisma.$queryRawUnsafe<Array<{ count: number }>>(
      `SELECT COUNT(*)::int AS count FROM "WatchHistory" wh
         JOIN "MediaServer" ms ON ms.id = wh."mediaServerId"
        WHERE ${where}`,
      ...params,
    ),
  ]);

  const hasMore = pageIds.length > limit;
  if (hasMore) pageIds.pop();
  const ids = pageIds.map((r) => r.id);
  const found = ids.length > 0
    ? await prisma.watchHistory.findMany({ where: { id: { in: ids } }, select: PLAY_HISTORY_SELECT })
    : [];
  const byId = new Map(found.map((row) => [row.id, row]));
  const rows = ids.flatMap((id) => byId.get(id) ?? []);

  return {
    items: rows.map(serializePlayRow),
    pagination: { page, limit, hasMore, totalCount: counted[0]?.count ?? 0 },
  };
}

/**
 * The WHERE body of the plays in scope (`wh` joined to its server as `ms`),
 * its values appended to `params`: the items as one array parameter, the
 * ownership guard (only history recorded on this user's servers), and the
 * optional server and account (exact match, an empty name included).
 */
function playScopeSql(
  scope: { userId: string; mediaItemIds: string[]; serverId?: string | null; username?: string | null },
  params: unknown[],
): string {
  params.push(scope.mediaItemIds, scope.userId);
  let where = `wh."mediaItemId" = ANY($1::text[]) AND ms."userId" = $2`;
  if (scope.serverId) {
    params.push(scope.serverId);
    where += ` AND wh."mediaServerId" = $${params.length}`;
  }
  if (scope.username != null) {
    params.push(scope.username);
    where += ` AND wh."serverUsername" = $${params.length}`;
  }
  return where;
}

/**
 * The plays in scope grouped by viewer: one entry per media-server account on
 * each server (the same name on two servers may be two people, so a viewer is
 * the pair), with their play count and latest play — what the detail pages
 * list before a viewer is expanded into their plays (`fetchPlayHistory` with
 * `username` and `serverId`).
 *
 * Every play counts, partial ones included, as in the per-play list: this is
 * display data, not the completed-play predicate's business.
 */
export async function fetchPlayHistoryViewers(options: {
  userId: string;
  mediaItemIds: string[];
  serverId?: string | null;
  page: number;
  limit: number;
}) {
  const { userId, mediaItemIds, serverId, page, limit } = options;
  if (mediaItemIds.length === 0) {
    return { viewers: [], totalPlays: 0, pagination: { page, limit, hasMore: false, totalCount: 0 } };
  }

  // Grouped in SQL with the item ids as one array parameter: a Prisma
  // `groupBy` would bind every id and refuse a long show (P2029).
  const params: unknown[] = [];
  const where = playScopeSql({ userId, mediaItemIds, serverId }, params);
  const rawGroups = await prisma.$queryRawUnsafe<
    Array<{ serverUsername: string; mediaServerId: string; plays: number; lastWatchedAt: Date | null }>
  >(
    `SELECT wh."serverUsername", wh."mediaServerId", COUNT(*)::int AS plays, MAX(wh."watchedAt") AS "lastWatchedAt"
       FROM "WatchHistory" wh
       JOIN "MediaServer" ms ON ms.id = wh."mediaServerId"
      WHERE ${where}
      GROUP BY wh."serverUsername", wh."mediaServerId"`,
    ...params,
  );
  const groups = rawGroups.map((g) => ({
    serverUsername: g.serverUsername,
    mediaServerId: g.mediaServerId,
    _count: { _all: g.plays },
    _max: { watchedAt: g.lastWatchedAt },
  }));

  const servers = await prisma.mediaServer.findMany({
    where: { id: { in: [...new Set(groups.map((g) => g.mediaServerId))] }, userId },
    select: { id: true, name: true, type: true },
  });
  const serverById = new Map(servers.map((s) => [s.id, s]));

  const viewers = groups
    .filter((g) => serverById.has(g.mediaServerId))
    .map((g) => ({
      username: g.serverUsername,
      server: serverById.get(g.mediaServerId)!,
      playCount: g._count._all,
      lastWatchedAt: g._max.watchedAt?.toISOString() ?? null,
    }))
    // Most recent viewer first; a viewer with no dated play last; then by
    // name and server so the order is total.
    .sort(
      (a, b) =>
        (b.lastWatchedAt ?? "").localeCompare(a.lastWatchedAt ?? "") ||
        a.username.localeCompare(b.username) ||
        a.server.id.localeCompare(b.server.id),
    );

  // Paged like the plays: a server shared with many accounts can have a long
  // list of viewers for a popular show. `totalCount` counts viewers;
  // `totalPlays` the plays across all of them.
  const start = clampSkip((page - 1) * limit);
  return {
    viewers: viewers.slice(start, start + limit),
    totalPlays: viewers.reduce((sum, v) => sum + v.playCount, 0),
    pagination: { page, limit, hasMore: start + limit < viewers.length, totalCount: viewers.length },
  };
}

/** The longest `username` a play list accepts — far past any media-server account name. */
export const MAX_PLAY_HISTORY_USERNAME_LENGTH = 256;

/**
 * Parse and clamp the shared query params: `page`, `limit`, `serverId`,
 * `username` (one viewer's plays; may be empty) and `view` (`users` for the
 * viewers instead of the plays, paged by the same `page`/`limit`). `error` is set, a message for a 400, when one of them
 * cannot be answered.
 */
export function parsePlayHistoryQuery(searchParams: URLSearchParams) {
  const paging = parsePlayHistoryPaging(searchParams);
  const username = searchParams.get("username");
  const view = searchParams.get("view") ?? "plays";
  let error: string | null = null;
  if (view !== "plays" && view !== "users") error = "view must be plays or users";
  // An empty name is a real value: a play can be stored under one, and its
  // viewer must still expand into their plays.
  else if (username != null && username.length > MAX_PLAY_HISTORY_USERNAME_LENGTH) {
    error = `username must be at most ${MAX_PLAY_HISTORY_USERNAME_LENGTH} characters`;
  }
  return { ...paging, username, view: view as "plays" | "users", error };
}

/** Parse and clamp the shared `page`/`limit`/`serverId` query params. */
export function parsePlayHistoryPaging(searchParams: URLSearchParams) {
  const page = parsePage(searchParams);
  const rawLimit = parseInt(searchParams.get("limit") ?? String(DEFAULT_PLAY_LIMIT));
  // Floor at 1 and cap — a negative/zero limit would produce LIMIT 0 or a
  // negative OFFSET (Postgres rejects a negative OFFSET → 500).
  const limit = Math.max(
    1,
    Math.min(Number.isNaN(rawLimit) ? DEFAULT_PLAY_LIMIT : rawLimit, MAX_PLAY_LIMIT),
  );
  return { page, limit, serverId: searchParams.get("serverId") };
}

/**
 * The episodes of one show in scope, keyed by series identity: `seriesKey`, or
 * the legacy `parentTitle` matched case- and space-insensitively when no key is
 * given. Shared by `/api/media/series/watch-history` and the History page's
 * scope on `/api/media/history`, so the two always list the same plays.
 *
 * - `seasonNumber` narrows to a season. Season 0 without an episode takes the
 *   episodes with no season too, as the season listings group them under
 *   Specials (`COALESCE("seasonNumber", 0)`) and the season page lists them.
 * - `episodeNumber` narrows to one episode of that season; given without a
 *   season it is the episode the server stored with NO season, never episode N
 *   of every season (an episode page for such an episode passes no season).
 *
 * The same show on two servers merges (its episodes share a seriesKey); two
 * shows sharing a title stay apart. Each row carries its `parentTitle`, the
 * show's name for a caller that labels the scope.
 */
export async function resolveSeriesScopeItems(options: {
  userId: string;
  seriesKey: string | null;
  parentTitle: string | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
}): Promise<Array<{ id: string; parentTitle: string | null }>> {
  const { userId, seriesKey, parentTitle, seasonNumber, episodeNumber } = options;
  return prisma.$queryRaw<Array<{ id: string; parentTitle: string | null }>>`
    SELECT mi."id", mi."parentTitle"
    FROM "MediaItem" mi
    JOIN "Library" l ON l."id" = mi."libraryId"
    JOIN "MediaServer" ms ON ms."id" = l."mediaServerId"
    WHERE ms."userId" = ${userId}
      AND mi."type" = 'SERIES'::"LibraryType"
      AND (
        (${seriesKey}::text IS NOT NULL AND mi."seriesKey" = ${seriesKey}::text)
        OR (${seriesKey}::text IS NULL AND mi."parentTitle" IS NOT NULL
            AND LOWER(TRIM(mi."parentTitle")) = LOWER(TRIM(${parentTitle}::text)))
      )
      AND (
        (${seasonNumber}::int IS NULL AND (${episodeNumber}::int IS NULL OR mi."seasonNumber" IS NULL))
        OR mi."seasonNumber" = ${seasonNumber}::int
        OR (${seasonNumber}::int = 0 AND ${episodeNumber}::int IS NULL AND mi."seasonNumber" IS NULL)
      )
      AND (${episodeNumber}::int IS NULL OR mi."episodeNumber" = ${episodeNumber}::int)
  `;
}
