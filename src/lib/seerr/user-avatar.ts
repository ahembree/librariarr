import { prisma } from "@/lib/db";
import { appCache } from "@/lib/cache/memory-cache";
import { logger } from "@/lib/logger";
import { fetchAvatar, resolveAvatarSource } from "@/lib/seerr/avatar-proxy";
import {
  getSeerrAvatarSource,
  getSeerrRequestStats,
  USER_AVATAR_CACHE_PREFIX,
} from "@/lib/seerr/request-stats";

/** A fetched avatar is kept an hour; a failure ten minutes, so a dead host is not asked on every load. */
const AVATAR_TTL_MS = 60 * 60_000;
const AVATAR_FAILURE_TTL_MS = 10 * 60_000;

interface CachedAvatar {
  data: Buffer | null;
  fetchedAt: number;
}

/**
 * A Seerr requester's avatar as a small WebP, or null when there is none or it
 * cannot be fetched safely. The address is never taken from the request: it is
 * the one Seerr reported for `userKey` (the stats card's identity), resolved
 * against the instance it came from — see `avatar-proxy.ts` for what is fetched.
 *
 * Successes and failures are cached through the same single-flight `getOrSet`,
 * so `invalidateSeerrCaches()` during a fetch keeps either out of the cache; a
 * failure older than `AVATAR_FAILURE_TTL_MS` is dropped and fetched again.
 */
export async function getSeerrUserAvatar(userId: string, userKey: string): Promise<Buffer | null> {
  const key = `${USER_AVATAR_CACHE_PREFIX}${userKey}`;
  const read = () =>
    appCache.getOrSet<CachedAvatar>(
      key,
      async () => ({ data: await loadAvatar(userId, userKey), fetchedAt: Date.now() }),
      AVATAR_TTL_MS,
    );
  let result = await read();
  if (result.data === null && Date.now() - result.fetchedAt > AVATAR_FAILURE_TTL_MS) {
    appCache.invalidate(key);
    result = await read();
  }
  return result.data;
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
      logger.debug("Seerr", "Avatar address refused", { userKey });
      return null;
    }
    const data = await fetchAvatar(resolved);
    if (!data) logger.debug("Seerr", "Avatar could not be fetched", { userKey, host: resolved.url.host });
    return data;
  } catch (error) {
    // Every failure answers the route's one 404 (and is cached as one).
    logger.warn("Seerr", "Avatar lookup failed", { userKey, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}
