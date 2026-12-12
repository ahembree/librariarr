import { prisma } from "@/lib/db";
import { appCache } from "@/lib/cache/memory-cache";
import { logger } from "@/lib/logger";
import { fetchAvatar, resolveAvatarSource } from "@/lib/seerr/avatar-proxy";
import { getSeerrRequestStats, USER_AVATAR_CACHE_PREFIX } from "@/lib/seerr/request-stats";

/** A fetched avatar is kept an hour; a failure ten minutes, so a dead host is not asked on every load. */
const AVATAR_TTL_MS = 60 * 60_000;
const AVATAR_FAILURE_TTL_MS = 10 * 60_000;

interface CachedAvatar {
  data: Buffer | null;
}

/**
 * A Seerr requester's avatar as a small WebP, or null when there is none or it
 * cannot be fetched safely. The address is never taken from the request: it is
 * the one Seerr reported for `userKey` (the stats card's identity), resolved
 * against the instance it came from — see `avatar-proxy.ts` for what is fetched.
 */
export async function getSeerrUserAvatar(userId: string, userKey: string): Promise<Buffer | null> {
  const key = `${USER_AVATAR_CACHE_PREFIX}${userKey}`;
  const result = await appCache.getOrSet<CachedAvatar>(
    key,
    async () => ({ data: await loadAvatar(userId, userKey) }),
    AVATAR_TTL_MS,
    { shouldCache: (r) => r.data !== null },
  );
  if (result.data === null && appCache.get(key) === undefined) {
    appCache.set(key, result, AVATAR_FAILURE_TTL_MS);
  }
  return result.data;
}

async function loadAvatar(userId: string, userKey: string): Promise<Buffer | null> {
  const stats = await getSeerrRequestStats(userId);
  const user = stats.users.find((u) => u.userKey === userKey);
  if (!user?.avatar || !user.avatarInstanceId) return null;

  const instance = await prisma.seerrInstance.findFirst({
    where: { id: user.avatarInstanceId, userId, enabled: true },
    select: { url: true, externalUrl: true },
  });
  if (!instance) return null;

  const source = resolveAvatarSource(user.avatar, instance);
  if (!source) {
    logger.debug("Seerr", "Avatar address refused", { userKey });
    return null;
  }
  const data = await fetchAvatar(source);
  if (!data) logger.debug("Seerr", "Avatar could not be fetched", { userKey, host: source.url.host });
  return data;
}
