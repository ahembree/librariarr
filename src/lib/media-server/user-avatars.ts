import { prisma } from "@/lib/db";
import { appCache } from "@/lib/cache/memory-cache";
import { logger } from "@/lib/logger";
import { createMediaServerClient } from "@/lib/media-server/factory";
import { cachedAvatar } from "@/lib/avatars/cached-avatar";
import {
  AVATAR_MAX_BYTES,
  AVATAR_SIZE,
  fetchAvatar,
  isAllowedAvatarHostUrl,
  isSafeServerPath,
  toAvatarWebp,
} from "@/lib/avatars/avatar-proxy";

/** Each media-server user's proxied avatar caches under this prefix. */
export const SERVER_USER_AVATAR_CACHE_PREFIX = "server-user-avatar:";
const USER_LIST_CACHE_PREFIX = "server-user-avatar-list:";
const USER_LIST_TTL_MS = 60 * 60_000;

interface AvatarServer {
  id: string;
  type: "PLEX" | "JELLYFIN" | "EMBY";
  url: string;
  accessToken: string;
  tlsSkipVerify: boolean;
}

/** Plays and sessions name a user as the server does; compare ignoring case. */
const nameKey = (name: string) => name.trim().toLowerCase();

/**
 * A media-server user's avatar as a small WebP, or null when there is none or it
 * cannot be fetched safely. The user is named as plays and sessions name them
 * (`serverUsername`, a session's `username`); with `serverId` only that server
 * is asked, otherwise every enabled server in the order they were added.
 *
 * Nothing is taken from the request but the name: where the picture is comes
 * from the server's own user list (`listUserAvatars`). A path is fetched from
 * that server through its own client (pinned to its URL, as artwork is); an
 * absolute URL (Plex's plex.tv avatars) only through the avatar proxy's
 * allowlist and public-address check (`avatar-proxy.ts`).
 */
export function getMediaServerUserAvatar(
  userId: string,
  name: string,
  serverId?: string,
): Promise<Buffer | null> {
  return cachedAvatar(`${SERVER_USER_AVATAR_CACHE_PREFIX}${serverId ?? "*"}:${nameKey(name)}`, () =>
    loadAvatar(userId, name, serverId),
  );
}

async function loadAvatar(userId: string, name: string, serverId?: string): Promise<Buffer | null> {
  try {
    const servers: AvatarServer[] = await prisma.mediaServer.findMany({
      where: { userId, enabled: true, ...(serverId ? { id: serverId } : {}) },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, type: true, url: true, accessToken: true, tlsSkipVerify: true },
    });
    for (const server of servers) {
      const avatar = (await userAvatars(server)).get(nameKey(name));
      if (avatar) return await fetchServerUserAvatar(server, avatar);
    }
    return null;
  } catch (error) {
    // Every failure answers the route's one 404 (and is cached as one).
    logger.debug("MediaServer", "User avatar lookup failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** The server's users with a picture, name → where it is; cached an hour per server and URL. */
async function userAvatars(server: AvatarServer): Promise<Map<string, string>> {
  return appCache.getOrSet(`${USER_LIST_CACHE_PREFIX}${server.id}:${server.url}`, async () => {
    const client = createMediaServerClient(server.type, server.url, server.accessToken, {
      skipTlsVerify: server.tlsSkipVerify,
    });
    const users = client.listUserAvatars ? await client.listUserAvatars() : [];
    const map = new Map<string, string>();
    for (const u of users) if (!map.has(nameKey(u.name))) map.set(nameKey(u.name), u.avatar);
    return map;
  }, USER_LIST_TTL_MS);
}

async function fetchServerUserAvatar(server: AvatarServer, avatar: string): Promise<Buffer | null> {
  if (avatar.startsWith("/")) {
    if (!isSafeServerPath(avatar)) return null;
    const client = createMediaServerClient(server.type, server.url, server.accessToken, {
      skipTlsVerify: server.tlsSkipVerify,
    });
    const image = await client.fetchImage(avatar, { width: AVATAR_SIZE });
    return image.data.length <= AVATAR_MAX_BYTES ? toAvatarWebp(image.data) : null;
  }
  let url: URL;
  try {
    url = new URL(avatar);
  } catch {
    return null;
  }
  return isAllowedAvatarHostUrl(url) ? fetchAvatar({ url, pinnedOrigin: null }) : null;
}
