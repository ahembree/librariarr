import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb } from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import { callRoute, expectJson, createTestUser, createTestSeerrInstance } from "../../setup/test-helpers";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const mockGetRequests = vi.hoisted(() => vi.fn());
vi.mock("@/lib/seerr/seerr-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/seerr/seerr-client")>()),
  SeerrClient: vi.fn().mockImplementation(function () {
    return { getRequests: mockGetRequests, getUsers: vi.fn() };
  }),
}));

import { GET } from "@/app/api/users/requests/route";
import { invalidateSeerrCaches } from "@/lib/seerr/request-stats";

function request(
  id: number,
  requestedBy: { id: number; username: string; plexUsername?: string | null; jellyfinUsername?: string | null },
) {
  return {
    id,
    type: "movie",
    status: 2,
    media: { id, tmdbId: 1000 + id, tvdbId: null, status: 5, createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-01T00:00:00Z" },
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    requestedBy: {
      id: requestedBy.id,
      email: `${requestedBy.username}@example.com`,
      username: requestedBy.username,
      plexUsername: requestedBy.plexUsername ?? null,
      jellyfinUsername: requestedBy.jellyfinUsername ?? null,
    },
    modifiedBy: null,
    is4k: false,
    serverId: 0,
    profileId: 0,
    rootFolder: "/",
  };
}

function url(username?: string) {
  const qs = username == null ? "" : `?${new URLSearchParams({ username })}`;
  return `http://localhost/api/users/requests${qs}`;
}

interface Body {
  configured: boolean;
  partial: boolean;
  requesters: Array<{ userKey: string; seerrUsername: string; requestCount: number; movieCount: number }>;
}

describe("GET /api/users/requests", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
    invalidateSeerrCaches();
    mockGetRequests.mockResolvedValue({ pageInfo: { page: 1, pages: 1, results: 0 }, results: [] });
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  it("returns 401 without a session", async () => {
    expect(await expectJson(await callRoute(GET, { url: url("alice") }), 401)).toEqual({ error: "Unauthorized" });
  });

  it("requires a username", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    await expectJson(await callRoute(GET, { url: url() }), 400);
    await expectJson(await callRoute(GET, { url: url("a".repeat(257)) }), 400);
  });

  it("answers configured=false without a Seerr instance", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    const body = await expectJson<Body>(await callRoute(GET, { url: url("alice") }), 200);
    expect(body).toEqual({ configured: false, partial: false, requesters: [] });
    expect(mockGetRequests).not.toHaveBeenCalled();
  });

  it("answers the requesters whose media-server account is the user's", async () => {
    const user = await createTestUser();
    await createTestSeerrInstance(user.id);
    setMockSession({ userId: user.id, isLoggedIn: true });
    mockGetRequests.mockResolvedValue({
      pageInfo: { page: 1, pages: 1, results: 4 },
      results: [
        request(1, { id: 1, username: "Alice A", plexUsername: "alice" }),
        request(2, { id: 1, username: "Alice A", plexUsername: "alice" }),
        // A Jellyfin-linked Seerr account for the same media-server name.
        request(3, { id: 2, username: "alice-jf", jellyfinUsername: "alice" }),
        request(4, { id: 3, username: "bob", plexUsername: "bob" }),
      ],
    });

    const body = await expectJson<Body>(await callRoute(GET, { url: url("alice") }), 200);
    expect(body.configured).toBe(true);
    expect(body.partial).toBe(false);
    // Most requests first.
    expect(body.requesters.map((r) => [r.seerrUsername, r.requestCount, r.movieCount])).toEqual([
      ["Alice A", 2, 2],
      ["alice-jf", 1, 1],
    ]);

    const none = await expectJson<Body>(await callRoute(GET, { url: url("carol") }), 200);
    expect(none).toEqual({ configured: true, partial: false, requesters: [] });
  });

  it("matches the account name exactly", async () => {
    const user = await createTestUser();
    await createTestSeerrInstance(user.id);
    setMockSession({ userId: user.id, isLoggedIn: true });
    mockGetRequests.mockResolvedValue({
      pageInfo: { page: 1, pages: 1, results: 1 },
      results: [request(1, { id: 1, username: "Alice", plexUsername: "Alice" })],
    });
    const body = await expectJson<Body>(await callRoute(GET, { url: url("alice") }), 200);
    expect(body.requesters).toEqual([]);
  });
});
