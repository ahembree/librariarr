import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb } from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import {
  callRoute,
  expectJson,
  createTestUser,
  createTestServer,
  createTestLibrary,
  createTestMediaItem,
} from "../../setup/test-helpers";

// Redirect prisma to test database
vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { mockCheckForUpdate } = vi.hoisted(() => ({ mockCheckForUpdate: vi.fn() }));
vi.mock("@/lib/version/update-checker", () => ({ checkForUpdate: mockCheckForUpdate }));

const UPDATE = {
  currentVersion: "1.0.0",
  latestVersion: "1.1.0",
  updateAvailable: true,
  releaseUrl: "https://github.com/ahembree/librariarr/releases/tag/v1.1.0",
  releaseName: "v1.1.0",
  checkedAt: "2026-01-01T00:00:00.000Z",
};

// Import route handler AFTER mocks
import { GET } from "@/app/api/system/info/route";

describe("GET /api/system/info", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
    vi.clearAllMocks();
    mockCheckForUpdate.mockResolvedValue(UPDATE);
    vi.stubEnv("NEXT_PUBLIC_APP_VERSION", "1.0.0");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  it("returns 401 without auth", async () => {
    const response = await callRoute(GET, { url: "/api/system/info" });
    const body = await expectJson<{ error: string }>(response, 401);
    expect(body.error).toBe("Unauthorized");
  });

  it("returns system info with version and stats", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });

    const response = await callRoute(GET, { url: "/api/system/info" });
    const body = await expectJson<{
      appVersion: string;
      latestMigration: string;
      databaseSize: string;
      stats: {
        mediaItems: number;
        enabledLibraries: number;
        totalLibraries: number;
        servers: number;
      };
      secretEncryption: { mode: string; unreadable: boolean };
    }>(response, 200);

    // Stored credentials are encrypted at rest, and none is unreadable.
    expect(body.secretEncryption).toEqual({ mode: "active", unreadable: false });
    expect(body.appVersion).toBe("1.0.0");
    // The test database is built with `prisma db push`, which records no migrations.
    expect(body.latestMigration).toBe("N/A (db push)");
    expect(body.databaseSize).toMatch(/^\d+ (bytes|kB|MB|GB)$/);
    expect(body.stats.mediaItems).toBe(0);
    expect(body.stats.enabledLibraries).toBe(0);
    expect(body.stats.totalLibraries).toBe(0);
    expect(body.stats.servers).toBe(0);
  });

  it("returns correct counts with data", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    const library1 = await createTestLibrary(server.id, { title: "Movies", enabled: true });
    await createTestLibrary(server.id, { title: "TV Shows", enabled: false });
    await createTestMediaItem(library1.id, { title: "Test Movie 1" });
    await createTestMediaItem(library1.id, { title: "Test Movie 2" });
    setMockSession({ userId: user.id, isLoggedIn: true });

    const response = await callRoute(GET, { url: "/api/system/info" });
    const body = await expectJson<{
      stats: {
        mediaItems: number;
        enabledLibraries: number;
        totalLibraries: number;
        servers: number;
      };
    }>(response, 200);

    expect(body.stats.mediaItems).toBe(2);
    expect(body.stats.enabledLibraries).toBe(1);
    expect(body.stats.totalLibraries).toBe(2);
    expect(body.stats.servers).toBe(1);
  });

  it("includes the GitHub release check by default", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });

    const response = await callRoute(GET, { url: "/api/system/info" });
    const body = await expectJson<{ updateInfo?: typeof UPDATE }>(response, 200);

    expect(mockCheckForUpdate).toHaveBeenCalledTimes(1);
    expect(body.updateInfo).toEqual(UPDATE);
  });

  it("leaves the GitHub release check out with updateCheck=false", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    // A lookup that never answers: the response must not wait for it.
    mockCheckForUpdate.mockReturnValue(new Promise(() => {}));

    const response = await callRoute(GET, { url: "/api/system/info?updateCheck=false" });
    const body = await expectJson<{ appVersion: string; updateInfo?: unknown }>(response, 200);

    expect(mockCheckForUpdate).not.toHaveBeenCalled();
    expect(body.appVersion).toBe("1.0.0");
    expect(body).not.toHaveProperty("updateInfo");
  });

  it("returns database size as a string", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });

    const response = await callRoute(GET, { url: "/api/system/info" });
    const body = await expectJson<{ databaseSize: string }>(response, 200);

    // pg_size_pretty returns strings like "8192 kB" or "7 MB"
    expect(body.databaseSize).toMatch(/^\d+ (bytes|kB|MB|GB)$/);
  });
});
