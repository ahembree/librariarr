import { appCache } from "@/lib/cache/memory-cache";
import { logger } from "@/lib/logger";
import { withTimeout } from "@/lib/api/bounded";
import { cachedAvatar } from "@/lib/avatars/cached-avatar";
import { AVATAR_TIMEOUT_MS, fetchAvatar, isAllowedAvatarHostUrl } from "@/lib/avatars/avatar-proxy";
import { getPlexUser, getStoredPlexToken } from "@/lib/plex/auth";

/** The one admin's account picture (single-user app: one key). */
export const ACCOUNT_AVATAR_CACHE_KEY = "account-avatar";

/** Drop the cached account picture — after the admin's Plex account is linked or changes. */
export function invalidateAccountAvatar(): void {
  appCache.invalidate(ACCOUNT_AVATAR_CACHE_KEY);
}

/**
 * The admin's Plex account picture as a small WebP, or null (no Plex account
 * linked, plex.tv unreachable, or the picture not on an allowed avatar host).
 * The stored token goes only to plex.tv, as the sign-in flows send it; the
 * picture itself is fetched without it, through the avatar proxy's allowlist
 * and public-address check (`src/lib/avatars/avatar-proxy.ts`).
 */
export function getAccountAvatar(userId: string): Promise<Buffer | null> {
  return cachedAvatar(ACCOUNT_AVATAR_CACHE_KEY, async () => {
    try {
      const token = await getStoredPlexToken(userId);
      if (!token) return null;
      const account = await withTimeout(getPlexUser(token), AVATAR_TIMEOUT_MS);
      if (!account?.thumb) return null;
      let url: URL;
      try {
        url = new URL(account.thumb);
      } catch {
        return null;
      }
      return isAllowedAvatarHostUrl(url) ? await fetchAvatar({ url, pinnedOrigin: null }) : null;
    } catch (error) {
      logger.debug("Plex", "Account avatar lookup failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  });
}
