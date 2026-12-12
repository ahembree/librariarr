import { describe, it, expect, beforeEach, vi } from "vitest";
import sharp from "sharp";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  listUserAvatars: vi.fn(),
  fetchImage: vi.fn(),
  fetchAvatar: vi.fn(),
  createClient: vi.fn(),
  storedToken: vi.fn(),
  pictures: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: { mediaServer: { findMany: mocks.findMany } } }));
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/media-server/factory", () => ({ createMediaServerClient: mocks.createClient }));
vi.mock("@/lib/plex/auth", () => ({ getStoredPlexToken: mocks.storedToken, getPlexAccountPictures: mocks.pictures }));
vi.mock("@/lib/avatars/avatar-proxy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/avatars/avatar-proxy")>()),
  fetchAvatar: mocks.fetchAvatar,
}));

import { getMediaServerUserAvatar } from "@/lib/media-server/user-avatars";
import { appCache } from "@/lib/cache/memory-cache";
import { AVATAR_MAX_BYTES, AVATAR_SIZE, sniffRasterImage } from "@/lib/avatars/avatar-proxy";

const PLEX = { id: "plex-1", type: "PLEX", url: "http://192.168.1.5:32400", accessToken: "t", tlsSkipVerify: false };
const JELLY = { id: "jf-1", type: "JELLYFIN", url: "http://192.168.1.6:8096", accessToken: "t", tlsSkipVerify: true };
const WEBP = Buffer.from("RIFF0000WEBPVP8 ");
let PNG: Buffer;

describe("getMediaServerUserAvatar", () => {
  beforeEach(async () => {
    appCache.clear();
    PNG ??= await sharp({ create: { width: 200, height: 200, channels: 3, background: "#336699" } }).png().toBuffer();
    mocks.createClient.mockImplementation(function () {
      return { listUserAvatars: mocks.listUserAvatars, fetchImage: mocks.fetchImage };
    });
    mocks.fetchImage.mockResolvedValue({ data: PNG, contentType: "image/png" });
    mocks.fetchAvatar.mockResolvedValue(WEBP);
    mocks.storedToken.mockResolvedValue(null);
    mocks.pictures.mockResolvedValue([]);
  });

  it("fetches a Jellyfin/Emby user's picture from that server through its own client", async () => {
    mocks.findMany.mockResolvedValue([JELLY]);
    mocks.listUserAvatars.mockResolvedValue([{ name: "Alice", avatar: "/Users/a1/Images/Primary?tag=x" }]);
    const out = await getMediaServerUserAvatar("admin-1", { name: "alice", serverId: "jf-1" });
    expect(out && sniffRasterImage(out)).toBe("webp");
    expect(mocks.createClient).toHaveBeenCalledWith("JELLYFIN", JELLY.url, "t", { skipTlsVerify: true });
    expect(mocks.fetchImage).toHaveBeenCalledWith("/Users/a1/Images/Primary?tag=x", { width: AVATAR_SIZE });
    expect(mocks.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "admin-1", enabled: true, id: "jf-1" } }),
    );
  });

  it("fetches a Plex account's plex.tv picture through the proxy's allowlist", async () => {
    mocks.findMany.mockResolvedValue([PLEX]);
    mocks.listUserAvatars.mockResolvedValue([{ name: "bob", avatar: "https://plex.tv/users/b/avatar?c=1" }]);
    expect(await getMediaServerUserAvatar("admin-1", { name: "bob" })).toBe(WEBP);
    expect(mocks.fetchAvatar).toHaveBeenCalledWith({ url: new URL("https://plex.tv/users/b/avatar?c=1"), pinnedOrigin: null });
    expect(mocks.fetchImage).not.toHaveBeenCalled();
  });

  it.each([
    ["a URL on a host that is not allowed", "http://10.0.0.1/avatar.png"],
    ["a protocol-relative path", "//evil.example/x.png"],
    ["a path that climbs out", "/Users/../../admin"],
    ["an encoded separator", "/Users/a%2f..%2fx"],
    ["something that is not a URL", "not a url"],
  ])("fetches nothing for %s", async (_label, avatar) => {
    mocks.findMany.mockResolvedValue([PLEX]);
    mocks.listUserAvatars.mockResolvedValue([{ name: "bob", avatar }]);
    expect(await getMediaServerUserAvatar("admin-1", { name: "bob" })).toBeNull();
    expect(mocks.fetchAvatar).not.toHaveBeenCalled();
    expect(mocks.fetchImage).not.toHaveBeenCalled();
  });

  it("asks each server in turn and uses the first that lists the user", async () => {
    mocks.findMany.mockResolvedValue([PLEX, JELLY]);
    mocks.listUserAvatars
      .mockResolvedValueOnce([{ name: "someone", avatar: "https://plex.tv/x" }])
      .mockResolvedValueOnce([{ name: "carol", avatar: "/Users/c3/Images/Primary" }]);
    expect(await getMediaServerUserAvatar("admin-1", { name: "carol" })).not.toBeNull();
    expect(mocks.fetchImage).toHaveBeenCalledWith("/Users/c3/Images/Primary", { width: AVATAR_SIZE });
  });

  it("reads each server's user list once an hour, not per avatar", async () => {
    mocks.findMany.mockResolvedValue([JELLY]);
    mocks.listUserAvatars.mockResolvedValue([
      { name: "alice", avatar: "/Users/a1/Images/Primary" },
      { name: "bob", avatar: "/Users/b2/Images/Primary" },
    ]);
    await getMediaServerUserAvatar("admin-1", { name: "alice", serverId: "jf-1" });
    await getMediaServerUserAvatar("admin-1", { name: "bob", serverId: "jf-1" });
    expect(mocks.listUserAvatars).toHaveBeenCalledTimes(1);
  });

  it("answers null for an unknown user, an oversized picture, and a server that fails", async () => {
    mocks.findMany.mockResolvedValue([JELLY]);
    mocks.listUserAvatars.mockResolvedValue([{ name: "alice", avatar: "/Users/a1/Images/Primary" }]);
    expect(await getMediaServerUserAvatar("admin-1", { name: "nobody" })).toBeNull();

    mocks.fetchImage.mockResolvedValueOnce({ data: Buffer.alloc(AVATAR_MAX_BYTES + 1), contentType: "image/png" });
    expect(await getMediaServerUserAvatar("admin-1", { name: "alice", serverId: "jf-1" })).toBeNull();

    appCache.clear();
    mocks.listUserAvatars.mockRejectedValue(new Error("unreachable"));
    expect(await getMediaServerUserAvatar("admin-1", { name: "alice", serverId: "jf-1" })).toBeNull();
  });

  it("matches a session's user by the server's own user id first (a Plex friendly name is not in /accounts)", async () => {
    mocks.findMany.mockResolvedValue([PLEX]);
    mocks.listUserAvatars.mockResolvedValue([{ id: "7", name: "bob_login", avatar: "https://plex.tv/users/b/avatar" }]);
    expect(await getMediaServerUserAvatar("admin-1", { name: "Bob Smith", serverId: "plex-1", userId: "7" })).toBe(WEBP);
    // Without a server the id means nothing, so only the name is tried.
    expect(await getMediaServerUserAvatar("admin-1", { name: "Bob Smith", userId: "7" })).toBeNull();
  });

  it("skips a server that cannot list its users, and does not ask it again for a while", async () => {
    mocks.findMany.mockResolvedValue([PLEX, JELLY]);
    mocks.listUserAvatars
      .mockRejectedValueOnce(new Error("unreachable"))
      .mockResolvedValueOnce([{ id: "c3", name: "carol", avatar: "/Users/c3/Images/Primary" }]);
    expect(await getMediaServerUserAvatar("admin-1", { name: "carol" })).not.toBeNull();
    mocks.listUserAvatars.mockClear();
    await getMediaServerUserAvatar("admin-1", { name: "dave" });
    // Plex is still remembered as failed; only the (cached) Jellyfin list is consulted.
    expect(mocks.listUserAvatars).not.toHaveBeenCalled();
  });

  it("fills in a Plex user /accounts lists without a picture from plex.tv, by id or any of their names", async () => {
    mocks.findMany.mockResolvedValue([PLEX]);
    mocks.listUserAvatars.mockResolvedValue([]);
    mocks.storedToken.mockResolvedValue("admin-token");
    mocks.pictures.mockResolvedValue([
      { id: "999", names: ["owner_login"], thumb: "https://plex.tv/users/o/avatar", owner: true },
      { id: "7", names: ["bob_login", "Bob Smith"], thumb: "https://plex.tv/users/b/avatar", owner: false },
    ]);
    expect(await getMediaServerUserAvatar("admin-1", { name: "Bob Smith" })).toBe(WEBP);
    expect(mocks.fetchAvatar).toHaveBeenLastCalledWith({ url: new URL("https://plex.tv/users/b/avatar"), pinnedOrigin: null });
    // The server lists its owner as account 1.
    expect(await getMediaServerUserAvatar("admin-1", { name: "Owner", serverId: "plex-1", userId: "1" })).toBe(WEBP);
    expect(mocks.fetchAvatar).toHaveBeenLastCalledWith({ url: new URL("https://plex.tv/users/o/avatar"), pinnedOrigin: null });
    expect(mocks.pictures).toHaveBeenCalledWith("admin-token");
  });

  it("keeps the picture the server listed over plex.tv's", async () => {
    mocks.findMany.mockResolvedValue([PLEX]);
    mocks.listUserAvatars.mockResolvedValue([{ id: "7", name: "bob", avatar: "https://plex.tv/users/server/avatar" }]);
    mocks.storedToken.mockResolvedValue("admin-token");
    mocks.pictures.mockResolvedValue([{ id: "7", names: ["bob"], thumb: "https://plex.tv/users/tv/avatar", owner: false }]);
    await getMediaServerUserAvatar("admin-1", { name: "bob" });
    expect(mocks.fetchAvatar).toHaveBeenCalledWith({ url: new URL("https://plex.tv/users/server/avatar"), pinnedOrigin: null });
  });

  it("does not ask plex.tv for a Jellyfin server", async () => {
    mocks.findMany.mockResolvedValue([JELLY]);
    mocks.listUserAvatars.mockResolvedValue([]);
    mocks.storedToken.mockResolvedValue("admin-token");
    await getMediaServerUserAvatar("admin-1", { name: "alice" });
    expect(mocks.pictures).not.toHaveBeenCalled();
  });

  it("asks plex.tv with the server's own token when no Plex account is linked, and says what it found", async () => {
    mocks.findMany.mockResolvedValue([PLEX]);
    mocks.listUserAvatars.mockResolvedValue([]);
    mocks.storedToken.mockResolvedValue(null);
    mocks.pictures.mockResolvedValue([{ id: "7", names: ["bob"], thumb: "https://plex.tv/users/b/avatar", owner: false }]);
    expect(await getMediaServerUserAvatar("admin-1", { name: "bob" })).toBe(WEBP);
    expect(mocks.pictures).toHaveBeenCalledWith("t");

    const { logger } = await import("@/lib/logger");
    expect(await getMediaServerUserAvatar("admin-1", { name: "nobody" })).toBeNull();
    expect(logger.debug).toHaveBeenLastCalledWith(
      "Avatar",
      'No picture listed for "nobody": server plex-1: 0 user(s) with a picture; plex.tv: 1 account(s) with a picture',
    );
  });
});
