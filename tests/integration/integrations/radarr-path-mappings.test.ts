/**
 * `GET/PUT /api/integrations/radarr/[id]/path-mappings`: what the library
 * teaches about where a Radarr instance's root folders are on the media
 * servers, and the mappings set by hand (src/lib/lifecycle/path-mapping.ts).
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import {
  callRouteWithParams,
  expectJson,
  createTestUser,
  createTestServer,
  createTestLibrary,
  createTestMediaItem,
  createTestExternalId,
  createTestRadarrInstance,
  createTestRuleSet,
} from "../../setup/test-helpers";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const mockGetRootFolders = vi.hoisted(() => vi.fn());
vi.mock("@/lib/arr/radarr-client", () => ({
  RadarrClient: vi.fn().mockImplementation(function () {
    return { getRootFolders: mockGetRootFolders };
  }),
}));
const mockFetchArr = vi.hoisted(() => vi.fn());
vi.mock("@/lib/lifecycle/fetch-arr-metadata", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/lifecycle/fetch-arr-metadata")>();
  return { ...actual, fetchArrMetadataForPreview: mockFetchArr };
});

import { GET, PUT } from "@/app/api/integrations/radarr/[id]/path-mappings/route";

const prisma = getTestPrisma();
const url = (id: string) => `/api/integrations/radarr/${id}/path-mappings`;
const resolutionRule = [{ id: "g", condition: "AND", groups: [], rules: [{ id: "r", field: "resolution", operator: "equals", value: "4K", condition: "AND" }] }];
const titleRule = [{ id: "g", condition: "AND", groups: [], rules: [{ id: "r", field: "title", operator: "equals", value: "x", condition: "AND" }] }];

async function seed() {
  const user = await createTestUser();
  const server = await createTestServer(user.id, { name: "Server A" });
  const library = await createTestLibrary(server.id, { type: "MOVIE" });
  const item = await createTestMediaItem(library.id, { type: "MOVIE", title: "Movie 1" });
  await prisma.mediaItem.update({ where: { id: item.id }, data: { filePath: "/data/media/movies/Movie 1 (2020)/Movie 1 (2020).mkv" } });
  await createTestExternalId(item.id, "TMDB", "100");
  const radarr = await createTestRadarrInstance(user.id);
  setMockSession({ isLoggedIn: true, userId: user.id });
  return { user, server, radarr };
}

beforeEach(async () => {
  await cleanDatabase();
  clearMockSession();
  mockGetRootFolders.mockResolvedValue([{ id: 1, path: "/movies/" }]);
  mockFetchArr.mockResolvedValue({ "100": { path: "/movies/Movie 1 (2020)", filePath: "/movies/Movie 1 (2020)/Movie 1 (2020).mkv" } });
});

afterAll(async () => {
  await cleanDatabase();
  await disconnectTestDb();
});

describe("GET /api/integrations/radarr/[id]/path-mappings", () => {
  it("returns 401 without a session", async () => {
    await expectJson(await callRouteWithParams(GET, { id: "x" }, { url: url("x") }), 401);
  });

  it("returns 404 for an unknown instance", async () => {
    await seed();
    await expectJson(await callRouteWithParams(GET, { id: "missing" }, { url: url("missing") }), 404);
  });

  it("lists the root folders, the learned mappings with their server, and the stored ones", async () => {
    const { server, radarr } = await seed();
    await prisma.radarrInstance.update({ where: { id: radarr.id }, data: { pathMappings: [{ radarrRoot: "/movies4k", serverRoot: "/data/media/movies-4k" }] } });

    const body = await expectJson<Record<string, unknown>>(await callRouteWithParams(GET, { id: radarr.id }, { url: url(radarr.id) }), 200);

    expect(mockFetchArr).toHaveBeenCalledWith(expect.any(String), "MOVIE", undefined, radarr.id);
    expect(body).toEqual({
      overrides: [{ radarrRoot: "/movies4k", serverRoot: "/data/media/movies-4k" }],
      rootFolders: ["/movies"],
      rootFoldersError: null,
      learned: [{ serverId: server.id, serverName: "Server A", radarrRoot: "/movies", serverRoot: "/data/media/movies", votes: 1, agreeing: 1, status: "learned" }],
      learnError: null,
    });
  });

  it("still answers when Radarr cannot be read", async () => {
    const { radarr } = await seed();
    mockGetRootFolders.mockRejectedValue(new Error("Radarr unreachable"));
    mockFetchArr.mockRejectedValue(new Error("Radarr unreachable"));
    const body = await expectJson<{ rootFoldersError: string; learnError: string; learned: unknown[] }>(
      await callRouteWithParams(GET, { id: radarr.id }, { url: url(radarr.id) }),
      200,
    );
    expect(body.rootFoldersError).toContain("Radarr unreachable");
    expect(body.learnError).toContain("Radarr unreachable");
    expect(body.learned).toEqual([]);
  });
});

describe("PUT /api/integrations/radarr/[id]/path-mappings", () => {
  const put = (id: string, body: unknown) => callRouteWithParams(PUT, { id }, { url: url(id), method: "PUT", body });

  it("saves the mappings normalized, one per root folder, and holds the actions of the rule sets placed through them", async () => {
    const { user, radarr } = await seed();
    const versioned = await createTestRuleSet(user.id, { type: "MOVIE", rules: resolutionRule, arrInstanceId: radarr.id });
    const unaffected = await createTestRuleSet(user.id, { type: "MOVIE", rules: titleRule, arrInstanceId: radarr.id });

    const body = await expectJson<{ overrides: unknown; heldRuleSets: number }>(
      await put(radarr.id, {
        mappings: [
          { radarrRoot: "/movies/", serverRoot: "/old" },
          { radarrRoot: " /MOVIES ", serverRoot: "D:\\Media\\Movies\\" },
        ],
      }),
      200,
    );

    expect(body).toEqual({ overrides: [{ radarrRoot: "/MOVIES", serverRoot: "D:/Media/Movies" }], heldRuleSets: 1 });
    const stored = await prisma.radarrInstance.findUniqueOrThrow({ where: { id: radarr.id } });
    expect(stored.pathMappings).toEqual([{ radarrRoot: "/MOVIES", serverRoot: "D:/Media/Movies" }]);
    expect((await prisma.ruleSet.findUniqueOrThrow({ where: { id: versioned.id } })).actionsHeldSince).not.toBeNull();
    expect((await prisma.ruleSet.findUniqueOrThrow({ where: { id: unaffected.id } })).actionsHeldSince).toBeNull();
  });

  it("holds nothing when the mappings do not change", async () => {
    const { user, radarr } = await seed();
    await prisma.radarrInstance.update({ where: { id: radarr.id }, data: { pathMappings: [{ radarrRoot: "/movies", serverRoot: "/data" }] } });
    const ruleSet = await createTestRuleSet(user.id, { type: "MOVIE", rules: resolutionRule, arrInstanceId: radarr.id });
    const body = await expectJson<{ heldRuleSets: number }>(await put(radarr.id, { mappings: [{ radarrRoot: "/movies/", serverRoot: "/data" }] }), 200);
    expect(body.heldRuleSets).toBe(0);
    expect((await prisma.ruleSet.findUniqueOrThrow({ where: { id: ruleSet.id } })).actionsHeldSince).toBeNull();
  });

  it("clears the mappings with an empty list", async () => {
    const { radarr } = await seed();
    await prisma.radarrInstance.update({ where: { id: radarr.id }, data: { pathMappings: [{ radarrRoot: "/movies", serverRoot: "/data" }] } });
    await expectJson(await put(radarr.id, { mappings: [] }), 200);
    expect((await prisma.radarrInstance.findUniqueOrThrow({ where: { id: radarr.id } })).pathMappings).toEqual([]);
  });

  it("refuses a malformed body and an unknown instance", async () => {
    const { radarr } = await seed();
    await expectJson(await put(radarr.id, { mappings: [{ radarrRoot: "", serverRoot: "/x" }] }), 400);
    await expectJson(await put(radarr.id, { mappings: [{ radarrRoot: "/x".padEnd(2000, "x"), serverRoot: "/x" }] }), 400);
    await expectJson(await put("missing", { mappings: [] }), 404);
  });
});
