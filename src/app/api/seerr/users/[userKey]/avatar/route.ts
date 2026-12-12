import { NextRequest } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { avatarResponse } from "@/lib/avatars/avatar-response";
import { getSeerrUserAvatar } from "@/lib/seerr/user-avatar";

/**
 * A Seerr requester's avatar, fetched and re-encoded on the server
 * (`src/lib/avatars/avatar-proxy.ts`). Every failure answers the same 404.
 */
export const GET = withSession(async (
  session,
  _request: NextRequest,
  { params }: { params: Promise<{ userKey: string }> }
) => {
  // Already decoded by Next.js (see the sibling requests route).
  const { userKey } = await params;
  return avatarResponse(await getSeerrUserAvatar(session.userId, userKey));
});
