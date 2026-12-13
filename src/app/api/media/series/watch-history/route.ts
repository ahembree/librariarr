import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import {
  fetchPlayHistory,
  fetchPlayHistoryViewers,
  parsePlayHistoryQuery,
  resolveSeriesScopeItems,
} from "@/lib/media/play-history";
import { INT_MAX, INT_MIN } from "@/lib/filters/build-where";

/**
 * Per-play watch history scoped to one series (and optionally one season or a
 * single episode), for the watch-history section on the series/season/episode
 * detail pages.
 *
 * This route owns only the SCOPE RESOLUTION — which episodes belong to the
 * series being asked about. The row shape, ordering, paging and ownership
 * guard live in `src/lib/media/play-history.ts`, shared with the item-scoped
 * route that backs movies and tracks, so the two cannot drift into showing
 * different detail for the same underlying rows.
 *
 * Reads the stored `WatchHistory` table rather than the live server, because
 * this view needs the individual play events (who / when / which episode);
 * `/api/media/[id]/history` answers a different question — a per-user
 * aggregate for ONE item, fetched live.
 *
 * Every user's plays are included. `WatchHistory` is populated from the
 * server-wide, per-user `getDetailedWatchHistory()`, and nothing here filters
 * on `serverUsername` — `session.userId` is the Librariarr admin who owns the
 * server record, not a media-server account.
 */
export const GET = withSession(async (session, request: NextRequest) => {
  const { searchParams } = new URL(request.url);
  // `seriesKey` (series identity) is preferred; `parentTitle` is still accepted
  // for backward compatibility but is ambiguous across same-titled shows.
  const seriesKey = searchParams.get("seriesKey");
  const parentTitle = searchParams.get("parentTitle");
  if (!seriesKey && !parentTitle) {
    return NextResponse.json({ error: "seriesKey or parentTitle is required" }, { status: 400 });
  }

  const { page, limit, serverId, username, view, error } = parsePlayHistoryQuery(searchParams);
  if (error) return NextResponse.json({ error }, { status: 400 });
  // `view=users`: who watched — one entry per viewer — instead of the plays.
  const answer = (mediaItemIds: string[]) =>
    view === "users"
      ? fetchPlayHistoryViewers({ userId: session.userId, mediaItemIds, serverId, page, limit })
      : fetchPlayHistory({ userId: session.userId, mediaItemIds, serverId, username, page, limit });

  // A season/episode number of 0 is real (Specials, and some servers number a
  // pilot as episode 0), so parse explicitly rather than leaning on falsiness.
  const rawSeason = searchParams.get("seasonNumber");
  const seasonNumber = rawSeason != null && rawSeason !== "" ? parseInt(rawSeason) : null;
  if (seasonNumber != null && Number.isNaN(seasonNumber)) {
    return NextResponse.json({ error: "seasonNumber must be a number" }, { status: 400 });
  }
  const rawEpisode = searchParams.get("episodeNumber");
  const episodeNumber = rawEpisode != null && rawEpisode !== "" ? parseInt(rawEpisode) : null;
  if (episodeNumber != null && Number.isNaN(episodeNumber)) {
    return NextResponse.json({ error: "episodeNumber must be a number" }, { status: 400 });
  }
  // Bound for the `::int` casts below: out of the column's range a number
  // matches nothing (as on /api/media/series), where binding it would fail the
  // query with "integer out of range" — a 500 instead of an empty page.
  const outOfRange = (n: number | null) => n != null && (n < INT_MIN || n > INT_MAX);
  if (outOfRange(seasonNumber) || outOfRange(episodeNumber)) {
    return NextResponse.json(await answer([]));
  }

  // Resolve the episodes in scope FIRST (`resolveSeriesScopeItems`, shared
  // with the History page's scope), then read their plays: filtering by the
  // resolved ids lets the history query use WatchHistory(mediaItemId) instead
  // of joining and filtering MediaItem.
  const scopedItems = await resolveSeriesScopeItems({
    userId: session.userId,
    seriesKey,
    parentTitle,
    seasonNumber,
    episodeNumber,
  });

  return NextResponse.json(await answer(scopedItems.map((i) => i.id)));
});
