import { prisma } from "@/lib/db";
import { appCache } from "@/lib/cache/memory-cache";
import { logger } from "@/lib/logger";
import { createMediaServerClient } from "@/lib/media-server/factory";
import { getPlexAccountPictures, getStoredPlexToken } from "@/lib/plex/auth";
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
/** A server whose user list could not be read is skipped this long, not asked on every avatar. */
const USER_LIST_FAILURE_TTL_MS = 5 * 60_000;

interface AvatarServer {
  id: string;
  type: "PLEX" | "JELLYFIN" | "EMBY";
  url: string;
  accessToken: string;
  tlsSkipVerify: boolean;
}

/** Plays and sessions name a user as the server does; compare ignoring case. */
const nameKey = (name: string) => name.trim().toLowerCase();

/** Who to look up: the name plays use, and optionally the server's own user id (a session's `userId`). */
export interface AvatarUser {
  name: string;
  /** Matched first, on `serverId` only: a Plex session names the user by a friendly name `/accounts` lacks. */
  userId?: string;
  serverId?: string;
}

/**
 * A media-server user's avatar as a small WebP, or null when there is none or it
 * cannot be fetched safely. The user is named as plays and sessions name them
 * (`serverUsername`, a session's `username`), or by `userId` on one server;
 * with `serverId` only that server is asked, otherwise every enabled server in
 * the order they were added (one that cannot answer is skipped).
 *
 * Nothing is taken from the request but the name: where the picture is comes
 * from the server's own user list (`listUserAvatars`). A path is fetched from
 * that server through its own client (pinned to its URL, as artwork is); an
 * absolute URL (Plex's plex.tv avatars) only through the avatar proxy's
 * allowlist and public-address check (`avatar-proxy.ts`).
 */
export function getMediaServerUserAvatar(ownerId: string, user: AvatarUser): Promise<Buffer | null> {
  const byId = user.serverId && user.userId ? `:id:${user.userId}` : "";
  return cachedAvatar(
    `${SERVER_USER_AVATAR_CACHE_PREFIX}${user.serverId ?? "*"}${byId}:${nameKey(user.name)}`,
    () => loadAvatar(ownerId, user),
  );
}

async function loadAvatar(ownerId: string, { name, userId, serverId }: AvatarUser): Promise<Buffer | null> {
  try {
    const servers: AvatarServer[] = await prisma.mediaServer.findMany({
      where: { userId: ownerId, enabled: true, ...(serverId ? { id: serverId } : {}) },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, type: true, url: true, accessToken: true, tlsSkipVerify: true },
    });
    const looked: string[] = [];
    for (const server of servers) {
      const users = await userAvatars(ownerId, server);
      if (!users) {
        looked.push(`server ${server.id}: user list unavailable`);
        continue;
      }
      const avatar = (serverId && userId ? users.byId.get(userId) : undefined) ?? users.byName.get(nameKey(name));
      if (avatar) return await fetchServerUserAvatar(server, avatar);
      looked.push(`server ${server.id}: ${users.summary}`);
    }
    // Debug only: most users with no picture simply have none.
    logger.debug(
      "Avatar",
      `No picture listed for "${name}"${userId ? ` (user id ${userId})` : ""}: ${looked.length ? looked.join("; ") : "no enabled server"}`,
    );
    return null;
  } catch (error) {
    // Every failure answers the route's one 404 (and is cached as one).
    logger.debug("MediaServer", "User avatar lookup failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

interface UserAvatarIndex {
  byName: Map<string, string>;
  byId: Map<string, string>;
  /** What the server (and plex.tv) listed, for the log line of a name that matched nothing. */
  summary: string;
}

/**
 * The server's users with a picture (name / id → where it is), cached an hour
 * per server and URL; null while the server cannot list them, remembered
 * for `USER_LIST_FAILURE_TTL_MS` so a dead server is not waited on per avatar.
 */
async function userAvatars(ownerId: string, server: AvatarServer): Promise<UserAvatarIndex | null> {
  const key = `${USER_LIST_CACHE_PREFIX}${server.id}:${server.url}`;
  if (appCache.get<true>(`${key}:failed`)) return null;
  try {
    return await appCache.getOrSet(key, async () => {
      const client = createMediaServerClient(server.type, server.url, server.accessToken, {
        skipTlsVerify: server.tlsSkipVerify,
      });
      const users = client.listUserAvatars ? await client.listUserAvatars() : [];
      const index: UserAvatarIndex = { byName: new Map(), byId: new Map(), summary: "" };
      for (const u of users) {
        if (!index.byName.has(nameKey(u.name))) index.byName.set(nameKey(u.name), u.avatar);
        if (u.id) index.byId.set(u.id, u.avatar);
      }
      index.summary = `${users.length} user(s) with a picture`;
      if (server.type === "PLEX") index.summary += `; plex.tv: ${await addPlexTvPictures(ownerId, server, index)}`;
      return index;
    }, USER_LIST_TTL_MS);
  } catch (error) {
    appCache.set(`${key}:failed`, true, USER_LIST_FAILURE_TTL_MS);
    logger.warn(
      "Avatar",
      `Could not list the users of server ${server.id} for avatars: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

/**
 * Fill in, from plex.tv, the users a Plex server's `/accounts` lists without a
 * picture (or not at all, under the names a play may carry): the token's own
 * account (`/accounts` id 1), friends (same id as `/accounts`) and Home users,
 * under each of their names. Never replaces a picture the server listed.
 *
 * The token is the admin's stored Plex token, else the server's own — a
 * plex.tv-issued token either way, sent only to plex.tv. Returns what it did,
 * for the log.
 */
async function addPlexTvPictures(ownerId: string, server: AvatarServer, index: UserAvatarIndex): Promise<string> {
  const token = (await getStoredPlexToken(ownerId).catch(() => null)) || server.accessToken;
  if (!token) return "no Plex token";
  const pictures = await getPlexAccountPictures(token);
  for (const pic of pictures) {
    for (const n of pic.names) if (!index.byName.has(nameKey(n))) index.byName.set(nameKey(n), pic.thumb);
    if (pic.id && !index.byId.has(pic.id)) index.byId.set(pic.id, pic.thumb);
    if (pic.owner && !index.byId.has("1")) index.byId.set("1", pic.thumb);
  }
  return `${pictures.length} account(s) with a picture`;
}

async function fetchServerUserAvatar(server: AvatarServer, avatar: string): Promise<Buffer | null> {
  if (avatar.startsWith("/")) {
    if (!isSafeServerPath(avatar)) return null;
    const client = createMediaServerClient(server.type, server.url, server.accessToken, {
      skipTlsVerify: server.tlsSkipVerify,
    });
    const image = await client.fetchImage(avatar, { width: AVATAR_SIZE });
    const webp = image.data.length <= AVATAR_MAX_BYTES ? await toAvatarWebp(image.data) : null;
    if (!webp) logger.warn("Avatar", `Avatar from server ${server.id} not usable (${image.contentType}, ${image.data.length} bytes)`);
    return webp;
  }
  let url: URL;
  try {
    url = new URL(avatar);
  } catch {
    return null;
  }
  if (!isAllowedAvatarHostUrl(url)) {
    logger.warn("Avatar", `Avatar on ${url.protocol}//${url.host} not fetched: not an allowed avatar host`);
    return null;
  }
  return fetchAvatar({ url, pinnedOrigin: null });
}
