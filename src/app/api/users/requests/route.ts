import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { MAX_PLAY_HISTORY_USERNAME_LENGTH } from "@/lib/media/play-history";
import { USER_NAME_PARAM } from "@/lib/media/user-url";
import { getSeerrRequestStats } from "@/lib/seerr/request-stats";

/**
 * `GET /api/users/requests?username=<account>` — the Seerr requesters whose
 * media-server account (`seerrMediaUsername`) is this user's, with their
 * request counts: `{ configured, partial, requesters }`.
 *
 * Read from the same cached walk as the dashboard's request card, so the two
 * agree; each requester's own requests are `/api/seerr/users/[userKey]/requests`.
 * Usually one requester; Seerr can hold two accounts linked to one media-server
 * account, and both are answered, most requests first.
 */
export const GET = withSession(async (session, request: NextRequest) => {
  const username = new URL(request.url).searchParams.get(USER_NAME_PARAM);
  if (!username) {
    return NextResponse.json({ error: `${USER_NAME_PARAM} is required` }, { status: 400 });
  }
  if (username.length > MAX_PLAY_HISTORY_USERNAME_LENGTH) {
    return NextResponse.json(
      { error: `${USER_NAME_PARAM} must be at most ${MAX_PLAY_HISTORY_USERNAME_LENGTH} characters` },
      { status: 400 },
    );
  }

  const stats = await getSeerrRequestStats(session.userId);
  const requesters = stats.users
    .filter((u) => u.mediaUsername === username)
    .map((u) => ({
      userKey: u.userKey,
      seerrUsername: u.seerrUsername,
      avatar: u.avatar,
      requestCount: u.requestCount,
      movieCount: u.movieCount,
      seriesCount: u.seriesCount,
      distinctSeriesCount: u.distinctSeriesCount,
      moviesWatched: u.moviesWatched,
      seriesWithAnyEpisodeWatched: u.seriesWithAnyEpisodeWatched,
      episodesWatched: u.episodesWatched,
      episodesAvailable: u.episodesAvailable,
    }));
  return NextResponse.json({ configured: stats.configured, partial: stats.partial, requesters });
});
