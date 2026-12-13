import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { prisma } from "@/lib/db";
import { MAX_PLAY_HISTORY_USERNAME_LENGTH } from "@/lib/media/play-history";
import { loadUserProfile } from "@/lib/media/user-profile";
import { USER_NAME_PARAM, USER_RANGE_PARAM, USER_RANGES, USER_SERVER_PARAM, parseUserRange } from "@/lib/media/user-url";

const NOT_FOUND = { error: "Not found" };

/**
 * `GET /api/users/profile?username=<account>[&serverId=<id>][&range=7d|30d|90d|1y|all]` — one
 * media-server user's watch profile (`loadUserProfile`): totals, monthly
 * activity, top titles, platforms, devices and stream decisions, over every
 * server of the admin's or the one named, and over the plays of the `range`
 * (`userRangeSince`; all of them when absent).
 *
 * A user is an account name as plays record it, so an account with no play on
 * the admin's servers (or on the server named) is a 404, as is a server that
 * is not the admin's.
 */
export const GET = withSession(async (session, request: NextRequest) => {
  const searchParams = new URL(request.url).searchParams;
  const username = searchParams.get(USER_NAME_PARAM);
  const serverId = searchParams.get(USER_SERVER_PARAM) || null;
  const range = parseUserRange(searchParams.get(USER_RANGE_PARAM));
  if (!range) {
    return NextResponse.json(
      { error: `${USER_RANGE_PARAM} must be one of ${USER_RANGES.map((r) => r.key).join(", ")}` },
      { status: 400 },
    );
  }
  if (!username) {
    return NextResponse.json({ error: `${USER_NAME_PARAM} is required` }, { status: 400 });
  }
  if (username.length > MAX_PLAY_HISTORY_USERNAME_LENGTH) {
    return NextResponse.json(
      { error: `${USER_NAME_PARAM} must be at most ${MAX_PLAY_HISTORY_USERNAME_LENGTH} characters` },
      { status: 400 },
    );
  }
  if (serverId) {
    const server = await prisma.mediaServer.findFirst({
      where: { id: serverId, userId: session.userId },
      select: { id: true },
    });
    if (!server) return NextResponse.json(NOT_FOUND, { status: 404 });
  }

  const profile = await loadUserProfile({ userId: session.userId, username, serverId, range });
  if (!profile) return NextResponse.json(NOT_FOUND, { status: 404 });
  return NextResponse.json({ profile });
});
