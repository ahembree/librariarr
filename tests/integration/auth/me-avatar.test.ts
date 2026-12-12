import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb } from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import { callRoute, expectJson, createTestUser } from "../../setup/test-helpers";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const mocks = vi.hoisted(() => ({ getPlexUser: vi.fn(), fetchAvatar: vi.fn() }));

vi.mock("@/lib/plex/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plex/auth")>()),
  getPlexUser: mocks.getPlexUser,
}));
vi.mock("@/lib/avatars/avatar-proxy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/avatars/avatar-proxy")>()),
  fetchAvatar: mocks.fetchAvatar,
}));

import { GET } from "@/app/api/auth/me/avatar/route";
import { appCache } from "@/lib/cache/memory-cache";

const WEBP = Buffer.from("RIFF0000WEBPVP8 ");

afterAll(async () => {
  await disconnectTestDb();
});

describe("GET /api/auth/me/avatar", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
    appCache.clear();
    mocks.getPlexUser.mockResolvedValue({ thumb: "https://plex.tv/users/abc/avatar?c=1" });
    mocks.fetchAvatar.mockResolvedValue(WEBP);
  });

  it("returns 401 without a session", async () => {
    await expectJson(await callRoute(GET), 401);
  });

  it("serves the linked Plex account's picture, asking plex.tv with the stored token", async () => {
    const user = await createTestUser({ plexToken: "stored-token" });
    setMockSession({ userId: user.id, isLoggedIn: true });

    const res = await callRoute(GET);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect(mocks.getPlexUser).toHaveBeenCalledWith("stored-token");
    expect(mocks.fetchAvatar).toHaveBeenCalledWith({ url: new URL("https://plex.tv/users/abc/avatar?c=1"), pinnedOrigin: null });
  });

  it("answers 404 for an admin with no Plex account", async () => {
    const user = await createTestUser({ plexId: null, plexToken: null });
    setMockSession({ userId: user.id, isLoggedIn: true });

    await expectJson(await callRoute(GET), 404);
    expect(mocks.getPlexUser).not.toHaveBeenCalled();
  });
});
