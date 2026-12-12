import { prisma } from "@/lib/db";
import { cachedAvatar } from "@/lib/avatars/cached-avatar";
import { logger } from "@/lib/logger";
import { fetchAvatar, resolveAvatarSource } from "@/lib/avatars/avatar-proxy";
import {
  getSeerrAvatarSource,
  getSeerrRequestStats,
  USER_AVATAR_CACHE_PREFIX,
} from "@/lib/seerr/request-stats";

/**
 * A Seerr requester's avatar as a small WebP, or null when there is none or it
 * cannot be fetched safely. The address is never taken from the request: it is
 * the one Seerr reported for `userKey` (the stats card's identity), resolved
 * against the instance it came from — see `avatar-proxy.ts` for what is fetched.
 */
export function getSeerrUserAvatar(userId: string, userKey: string): Promise<Buffer | null> {
  return cachedAvatar(`${USER_AVATAR_CACHE_PREFIX}${userKey}`, () => loadAvatar(userId, userKey));
}

async function loadAvatar(userId: string, userKey: string): Promise<Buffer | null> {
  try {
    let source = getSeerrAvatarSource(userKey);
    if (!source) {
      // Not seen since the sources were last dropped: the stats (computing
      // them records the sources) carry the user's avatar and its instance.
      const user = (await getSeerrRequestStats(userId)).users.find((u) => u.userKey === userKey);
      source =
        user?.avatar && user.avatarInstanceId ? { avatar: user.avatar, instanceId: user.avatarInstanceId } : undefined;
    }
    if (!source) return null;

    const instance = await prisma.seerrInstance.findFirst({
      where: { id: source.instanceId, userId, enabled: true },
      select: { url: true, externalUrl: true },
    });
    if (!instance) return null;

    const resolved = resolveAvatarSource(source.avatar, instance);
    if (!resolved) {
      logger.warn("Seerr", `Avatar for ${userKey} not fetched: its address is not on the Seerr instance or an allowed avatar host (${avatarHostOf(source.avatar)})`);
      return null;
    }
    return await fetchAvatar(resolved);
  } catch (error) {
    // Every failure answers the route's one 404 (and is cached as one).
    logger.warn("Seerr", "Avatar lookup failed", { userKey, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** The host an avatar value names, for a log line (never its path or query). */
function avatarHostOf(avatar: string): string {
  if (avatar.startsWith("/") && !avatar.startsWith("//")) return "a path";
  try {
    const url = new URL(avatar.startsWith("//") ? `https:${avatar}` : avatar);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "unparseable";
  }
}
