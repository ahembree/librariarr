import { withSession } from "@/lib/auth/with-session";
import { avatarResponse } from "@/lib/avatars/avatar-response";
import { getAccountAvatar } from "@/lib/plex/account-avatar";

/** The admin's Plex account picture for the sidebar, or the avatar proxies' one 404. */
export const GET = withSession(async (session) => avatarResponse(await getAccountAvatar(session.userId)));
