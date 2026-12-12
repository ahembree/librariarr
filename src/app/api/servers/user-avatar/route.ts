import { NextRequest } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { avatarResponse } from "@/lib/avatars/avatar-response";
import { getMediaServerUserAvatar } from "@/lib/media-server/user-avatars";

const MAX_NAME_LENGTH = 256;
const MAX_ID_LENGTH = 64;

/**
 * A media-server user's avatar (Stream Manager, watch history, play history),
 * fetched and re-encoded on the server — see `src/lib/media-server/user-avatars.ts`.
 * `?name=` is the user as plays and sessions name them; `?serverId=` limits the
 * lookup to one of the admin's servers, and with it `?userId=` (the server's own
 * user id, as a session carries) is matched first. Every failure answers the same 404.
 */
export const GET = withSession(async (session, request: NextRequest) => {
  const params = request.nextUrl.searchParams;
  const name = params.get("name")?.trim() ?? "";
  const serverId = params.get("serverId") || undefined;
  const userId = params.get("userId") || undefined;
  if (
    !name ||
    name.length > MAX_NAME_LENGTH ||
    (serverId && serverId.length > MAX_ID_LENGTH) ||
    (userId && userId.length > MAX_ID_LENGTH)
  ) {
    return avatarResponse(null);
  }
  return avatarResponse(await getMediaServerUserAvatar(session.userId, { name, serverId, userId }));
});
