import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import sharp from "sharp";
import { cleanDatabase, disconnectTestDb } from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import { callRoute, expectJson, createTestUser, createTestServer } from "../../setup/test-helpers";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const mocks = vi.hoisted(() => ({
  users: new Map<string, { id?: string; name: string; avatar: string }[]>(),
  fetchImage: vi.fn(),
  fetchAvatar: vi.fn(),
  clientUrls: [] as string[],
}));

vi.mock("@/lib/media-server/factory", () => ({
  createMediaServerClient: vi.fn().mockImplementation(function (_type: string, url: string) {
    mocks.clientUrls.push(url);
    return {
      listUserAvatars: async () => mocks.users.get(url) ?? [],
      fetchImage: mocks.fetchImage,
    };
  }),
}));

vi.mock("@/lib/plex/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plex/auth")>()),
  getPlexAccountPictures: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/lib/avatars/avatar-proxy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/avatars/avatar-proxy")>()),
  fetchAvatar: mocks.fetchAvatar,
}));

import { GET } from "@/app/api/servers/user-avatar/route";
import { appCache } from "@/lib/cache/memory-cache";

let PNG: Buffer;
const JF_URL = "http://192.168.1.6:8096";
const PLEX_URL = "http://192.168.1.5:32400";

beforeAll(async () => {
  PNG = await sharp({ create: { width: 96, height: 96, channels: 3, background: "#806040" } }).png().toBuffer();
});

afterAll(async () => {
  await disconnectTestDb();
});

const get = (searchParams: Record<string, string>) =>
  callRoute(GET, { url: "/api/servers/user-avatar", searchParams });

async function signIn() {
  const user = await createTestUser();
  setMockSession({ userId: user.id, isLoggedIn: true });
  return user;
}

describe("GET /api/servers/user-avatar", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
    appCache.clear();
    mocks.users.clear();
    mocks.clientUrls.length = 0;
    mocks.fetchImage.mockResolvedValue({ data: PNG, contentType: "image/png" });
    mocks.fetchAvatar.mockResolvedValue(await sharp(PNG).webp().toBuffer());
  });

  it("returns 401 without a session", async () => {
    await expectJson(await get({ name: "alice" }), 401);
  });

  it("serves a Jellyfin user's picture from that server as WebP", async () => {
    const user = await signIn();
    const server = await createTestServer(user.id, { type: "JELLYFIN", url: JF_URL });
    mocks.users.set(JF_URL, [{ name: "alice", avatar: "/Users/a1/Images/Primary?tag=x" }]);

    const res = await get({ name: "Alice", serverId: server.id });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(mocks.fetchImage).toHaveBeenCalledWith("/Users/a1/Images/Primary?tag=x", expect.anything());
  });

  it("serves a Plex account's plex.tv picture through the proxy, found by name across servers", async () => {
    const user = await signIn();
    await createTestServer(user.id, { type: "PLEX", url: PLEX_URL });
    mocks.users.set(PLEX_URL, [{ name: "bob", avatar: "https://plex.tv/users/b/avatar?c=1" }]);

    expect((await get({ name: "bob" })).status).toBe(200);
    expect(mocks.fetchAvatar).toHaveBeenCalledWith({ url: new URL("https://plex.tv/users/b/avatar?c=1"), pinnedOrigin: null });
  });

  it("finds a Plex session's user by account id when the session shows a friendly name", async () => {
    const user = await signIn();
    const server = await createTestServer(user.id, { type: "PLEX", url: PLEX_URL });
    mocks.users.set(PLEX_URL, [{ id: "7", name: "bob", avatar: "https://plex.tv/users/b/avatar?c=1" }]);

    expect((await get({ name: "Bob Smith", serverId: server.id, userId: "7" })).status).toBe(200);
    await expectJson(await get({ name: "Bob Smith", serverId: server.id, userId: "x".repeat(65) }), 404);
  });

  it("refuses a picture a server points at another host", async () => {
    const user = await signIn();
    await createTestServer(user.id, { type: "PLEX", url: PLEX_URL });
    mocks.users.set(PLEX_URL, [{ name: "bob", avatar: "http://10.0.0.9/secret.png" }]);

    await expectJson(await get({ name: "bob" }), 404);
    expect(mocks.fetchAvatar).not.toHaveBeenCalled();
    expect(mocks.fetchImage).not.toHaveBeenCalled();
  });

  it("asks no disabled server and no server outside the session's", async () => {
    const user = await signIn();
    await createTestServer(user.id, { type: "JELLYFIN", url: JF_URL, enabled: false });
    mocks.users.set(JF_URL, [{ name: "alice", avatar: "/Users/a1/Images/Primary" }]);

    await expectJson(await get({ name: "alice" }), 404);
    await expectJson(await get({ name: "alice", serverId: "not-a-server" }), 404);
    expect(mocks.clientUrls).toEqual([]);
  });

  it("answers 404 for a missing or oversized name without asking a server", async () => {
    const user = await signIn();
    await createTestServer(user.id, { type: "JELLYFIN", url: JF_URL });

    await expectJson(await get({}), 404);
    await expectJson(await get({ name: "   " }), 404);
    await expectJson(await get({ name: "a".repeat(257) }), 404);
    expect(mocks.clientUrls).toEqual([]);
  });
});
