import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import {
  callRoute,
  expectJson,
  expectStreamResult,
  createTestUser,
  createTestServer,
  createTestLibrary,
  createTestMediaItem,
  createTestExternalId,
  createTestRadarrInstance,
  createTestSonarrInstance,
  createTestLidarrInstance,
} from "../../setup/test-helpers";
import type { QueryResult } from "@/lib/query/query-engine";
import { MAX_QUERY_ACTION_ITEMS } from "@/lib/query/constants";
import { appCache } from "@/lib/cache/memory-cache";

// Critical: redirect prisma to test database
vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});

// Suppress logger DB writes
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Mock the query engine — the route uses it for re-validation + series grouping.
vi.mock("@/lib/query/query-engine", () => ({
  executeQuery: vi.fn(),
}));

// Mock executeAction to avoid real Arr API calls (keep normalizeTitle/extractActionError real).
// The no-op still echoes the action type as its in-flight sub-step, so the
// per-item progress reporting in executeActionsForItems is exercised end-to-end.
vi.mock("@/lib/lifecycle/actions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/lifecycle/actions")>();
  return {
    ...actual,
    executeAction: vi.fn(async (action: { actionType: string }, onStep?: (step: string) => void) => {
      onStep?.(action.actionType);
    }),
  };
});

// Import AFTER mocks
import { POST } from "@/app/api/query/actions/route";
import { executeQuery } from "@/lib/query/query-engine";
import { executeAction } from "@/lib/lifecycle/actions";

const mockedExecuteQuery = vi.mocked(executeQuery);
const mockedExecuteAction = vi.mocked(executeAction);

function queryResult(items: Array<Record<string, unknown>>): QueryResult {
  return { items, pagination: { page: 1, limit: 0, hasMore: false, total: items.length } };
}

const BASE_QUERY = {
  mediaTypes: [],
  serverIds: [],
  groups: [],
  sortBy: "title",
  sortOrder: "asc" as const,
  includeEpisodes: false,
};

describe("POST /api/query/actions", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
    vi.clearAllMocks();
    // clearAllMocks keeps implementations: without these a test's
    // mockResolvedValue / mockImplementation would answer the next test's
    // re-query. mockReset restores executeAction's no-op echo above.
    mockedExecuteQuery.mockReset();
    mockedExecuteAction.mockReset();
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  it("returns 401 without auth", async () => {
    const response = await callRoute(POST, {
      method: "POST",
      body: { query: BASE_QUERY, mediaItemIds: ["x"], actionType: "DELETE_RADARR" },
    });
    await expectJson(response, 401);
  });

  it("rejects a single request larger than the per-request item cap", async () => {
    // The client chunks big selections into batches that stay within this cap;
    // the server still enforces it as a safety bound (each item drives its own
    // *arr calls), so an oversized single request is rejected before any work.
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const radarr = await createTestRadarrInstance(user.id);
    const tooMany = Array.from({ length: MAX_QUERY_ACTION_ITEMS + 1 }, (_, i) => `id-${i}`);

    const response = await callRoute(POST, {
      method: "POST",
      body: {
        query: BASE_QUERY,
        mediaItemIds: tooMany,
        actionType: "DELETE_RADARR",
        arrInstanceId: radarr.id,
      },
    });

    const body = await expectJson<{ error: string }>(response, 400);
    expect(body.error).toBe("Validation failed");
    // Rejected up front — the safety re-query must not run for an oversized batch.
    expect(mockedExecuteQuery).not.toHaveBeenCalled();
  });

  it("memoizes the safety re-query across batches sharing a runId", async () => {
    appCache.clear();
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "MOVIE" });
    const m1 = await createTestMediaItem(library.id, { type: "MOVIE", title: "A" });
    const m2 = await createTestMediaItem(library.id, { type: "MOVIE", title: "B" });
    await createTestExternalId(m1.id, "TMDB", "111");
    await createTestExternalId(m2.id, "TMDB", "222");
    const radarr = await createTestRadarrInstance(user.id);

    // Both movies are live-matching; each "batch" acts on one of them.
    mockedExecuteQuery.mockResolvedValue(
      queryResult([
        { id: m1.id, type: "MOVIE", title: "A", parentTitle: null },
        { id: m2.id, type: "MOVIE", title: "B", parentTitle: null },
      ]),
    );

    const runId = "run-memo-test";
    const batch = (id: string) =>
      callRoute(POST, {
        method: "POST",
        body: { query: BASE_QUERY, mediaItemIds: [id], runId, actionType: "DELETE_RADARR", arrInstanceId: radarr.id },
      });

    const { result: b1 } = await expectStreamResult<{ executed: number }>(await batch(m1.id));
    const { result: b2 } = await expectStreamResult<{ executed: number }>(await batch(m2.id));

    expect(b1.executed).toBe(1);
    expect(b2.executed).toBe(1);
    // The whole-library safety re-query ran ONCE for the run, not once per batch.
    expect(mockedExecuteQuery).toHaveBeenCalledTimes(1);
  });

  it("never acts on one Arr record twice in a run, even across batches", async () => {
    // Two servers' copies of a movie (one TMDB id) sent in different batches:
    // the second batch must not re-send the delete the first already made.
    appCache.clear();
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const libA = await createTestLibrary((await createTestServer(user.id, { name: "A" })).id, { type: "MOVIE" });
    const libB = await createTestLibrary((await createTestServer(user.id, { name: "B" })).id, { type: "MOVIE" });
    const copyA = await createTestMediaItem(libA.id, { type: "MOVIE", title: "Same" });
    const copyB = await createTestMediaItem(libB.id, { type: "MOVIE", title: "Same" });
    await createTestExternalId(copyA.id, "TMDB", "777");
    await createTestExternalId(copyB.id, "TMDB", "777");
    const radarr = await createTestRadarrInstance(user.id);
    mockedExecuteQuery.mockResolvedValue(
      queryResult([
        { id: copyA.id, type: "MOVIE", title: "Same", parentTitle: null },
        { id: copyB.id, type: "MOVIE", title: "Same", parentTitle: null },
      ]),
    );
    const batch = (id: string) =>
      callRoute(POST, {
        method: "POST",
        body: { query: BASE_QUERY, mediaItemIds: [id], runId: "run-dedup", actionType: "DELETE_RADARR", arrInstanceId: radarr.id },
      });

    const { result: b1 } = await expectStreamResult<{ executed: number; skipped: number }>(await batch(copyA.id));
    const { result: b2 } = await expectStreamResult<{ executed: number; skipped: number }>(await batch(copyB.id));

    expect(b1.executed).toBe(1);
    expect(b2).toMatchObject({ executed: 0, skipped: 1 });
    expect(mockedExecuteAction).toHaveBeenCalledTimes(1);
  });

  it("lets a member-scoped file delete act in every batch of a run", async () => {
    // File deletes act on each batch's own tracks, so a split artist is fine.
    appCache.clear();
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const lib = await createTestLibrary((await createTestServer(user.id)).id, { type: "MUSIC" });
    const t1 = await createTestMediaItem(lib.id, { type: "MUSIC", title: "One", parentTitle: "Artist" });
    const t2 = await createTestMediaItem(lib.id, { type: "MUSIC", title: "Two", parentTitle: "Artist" });
    await createTestExternalId(t1.id, "MUSICBRAINZ", "mbid-1");
    await createTestExternalId(t2.id, "MUSICBRAINZ", "mbid-1");
    const lidarr = await createTestLidarrInstance(user.id);
    mockedExecuteQuery.mockResolvedValue(
      queryResult([
        { id: t1.id, type: "MUSIC", title: "One", parentTitle: "Artist" },
        { id: t2.id, type: "MUSIC", title: "Two", parentTitle: "Artist" },
      ]),
    );
    const batch = (id: string) =>
      callRoute(POST, {
        method: "POST",
        body: { query: BASE_QUERY, mediaItemIds: [id], runId: "run-files", actionType: "DELETE_FILES_LIDARR", arrInstanceId: lidarr.id },
      });

    await expectStreamResult(await batch(t1.id));
    await expectStreamResult(await batch(t2.id));
    expect(mockedExecuteAction).toHaveBeenCalledTimes(2);
  });

  it("refuses tag changes on an action that deletes the whole Arr record", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const radarr = await createTestRadarrInstance(user.id);
    const response = await callRoute(POST, {
      method: "POST",
      body: { query: BASE_QUERY, mediaItemIds: ["x"], actionType: "DELETE_RADARR", arrInstanceId: radarr.id, addArrTags: ["gone"] },
    });
    const body = await expectJson<{ error: string }>(response, 400);
    expect(body.error).toContain("deletes the whole Arr record");
    expect(mockedExecuteQuery).not.toHaveBeenCalled();
  });

  it("runs tag changes alongside a file-only delete, whose Arr record stays", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const lib = await createTestLibrary((await createTestServer(user.id)).id, { type: "MOVIE" });
    const m = await createTestMediaItem(lib.id, { type: "MOVIE", title: "Keep Record" });
    await createTestExternalId(m.id, "TMDB", "888");
    const radarr = await createTestRadarrInstance(user.id);
    mockedExecuteQuery.mockResolvedValue(queryResult([{ id: m.id, type: "MOVIE", title: "Keep Record", parentTitle: null }]));
    const response = await callRoute(POST, {
      method: "POST",
      body: { query: BASE_QUERY, mediaItemIds: [m.id], actionType: "DELETE_FILES_RADARR", arrInstanceId: radarr.id, addArrTags: ["redownload"] },
    });
    const { result } = await expectStreamResult<{ executed: number }>(response);
    expect(result.executed).toBe(1);
    expect(mockedExecuteAction.mock.calls[0][0]).toMatchObject({ actionType: "DELETE_FILES_RADARR", addArrTags: ["redownload"] });
  });

  it("re-runs the safety query per request when no runId is shared", async () => {
    appCache.clear();
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "MOVIE" });
    const m1 = await createTestMediaItem(library.id, { type: "MOVIE", title: "A" });
    const m2 = await createTestMediaItem(library.id, { type: "MOVIE", title: "B" });
    await createTestExternalId(m1.id, "TMDB", "111");
    await createTestExternalId(m2.id, "TMDB", "222");
    const radarr = await createTestRadarrInstance(user.id);
    mockedExecuteQuery.mockResolvedValue(
      queryResult([
        { id: m1.id, type: "MOVIE", title: "A", parentTitle: null },
        { id: m2.id, type: "MOVIE", title: "B", parentTitle: null },
      ]),
    );

    const req = (id: string) =>
      callRoute(POST, {
        method: "POST",
        body: { query: BASE_QUERY, mediaItemIds: [id], actionType: "DELETE_RADARR", arrInstanceId: radarr.id },
      });
    await expectStreamResult(await req(m1.id));
    await expectStreamResult(await req(m2.id));

    // No shared runId → no memoization → the re-query runs for each request.
    expect(mockedExecuteQuery).toHaveBeenCalledTimes(2);
  });

  it("executes a movie delete and records an ad-hoc COMPLETED action", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const server = await createTestServer(user.id);
    const library = await createTestLibrary(server.id, { type: "MOVIE" });
    const movie = await createTestMediaItem(library.id, { type: "MOVIE", title: "Dune" });
    await createTestExternalId(movie.id, "TMDB", "12345");
    const radarr = await createTestRadarrInstance(user.id);

    mockedExecuteQuery.mockResolvedValue(queryResult([{ id: movie.id, type: "MOVIE", title: "Dune", parentTitle: null }]));

    const response = await callRoute(POST, {
      method: "POST",
      body: {
        query: BASE_QUERY,
        mediaItemIds: [movie.id],
        actionType: "DELETE_RADARR",
        arrInstanceId: radarr.id,
      },
    });

    const { result: body } = await expectStreamResult<{ executed: number; failed: number; skipped: number }>(response);
    expect(body).toMatchObject({ executed: 1, failed: 0, skipped: 0 });
    expect(mockedExecuteAction).toHaveBeenCalledTimes(1);

    const prisma = getTestPrisma();
    const actions = await prisma.lifecycleAction.findMany({ where: { userId: user.id } });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      status: "COMPLETED",
      mediaItemId: movie.id,
      ruleSetId: null,
      ruleSetName: "Ad-hoc query action",
      ruleSetType: "MOVIE",
      actionType: "DELETE_RADARR",
      arrInstanceId: radarr.id,
      // The movie's own file (the factory's 1 GiB) is what the delete freed.
      deletedBytes: BigInt(1073741824),
    });
  });

  it("skips a movie whose copy on another server carries a lifecycle exception", async () => {
    // One Radarr record backs both copies — excluding either protects both.
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const movie = await createTestMediaItem((await createTestLibrary((await createTestServer(user.id)).id, { type: "MOVIE" })).id, { type: "MOVIE", title: "Dune" });
    const copy = await createTestMediaItem((await createTestLibrary((await createTestServer(user.id)).id, { type: "MOVIE" })).id, { type: "MOVIE", title: "Dune" });
    const prisma = getTestPrisma();
    await prisma.mediaItem.updateMany({ where: { id: { in: [movie.id, copy.id] } }, data: { dedupKey: "movie:tmdb:12345" } });
    await prisma.lifecycleException.create({ data: { userId: user.id, mediaItemId: copy.id } });
    const radarr = await createTestRadarrInstance(user.id);

    mockedExecuteQuery.mockResolvedValue(queryResult([{ id: movie.id, type: "MOVIE", title: "Dune", parentTitle: null }]));

    const response = await callRoute(POST, {
      method: "POST",
      body: { query: BASE_QUERY, mediaItemIds: [movie.id], actionType: "DELETE_RADARR", arrInstanceId: radarr.id },
    });

    const { result } = await expectStreamResult<{ executed: number; skipped: number; errors: string[] }>(response);
    expect(result.executed).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.errors).toEqual(["All selected items are excluded from lifecycle actions"]);
    expect(mockedExecuteAction).not.toHaveBeenCalled();
    expect(await prisma.lifecycleAction.count()).toBe(0);
  });

  it("returns every failed item and every member left alone, each with its reason", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "MOVIE" });
    const m1 = await createTestMediaItem(library.id, { type: "MOVIE", title: "A" });
    const m2 = await createTestMediaItem(library.id, { type: "MOVIE", title: "B" });
    const radarr = await createTestRadarrInstance(user.id);
    mockedExecuteQuery.mockResolvedValue(queryResult([
      { id: m1.id, type: "MOVIE", title: "A", parentTitle: null },
      { id: m2.id, type: "MOVIE", title: "B", parentTitle: null },
    ]));
    mockedExecuteAction.mockImplementation(async (action) => {
      if (action.mediaItem.title === "B") throw new Error("Radarr HTTP 500");
      return { notActedOn: [{ title: "A (extra)", reason: "Its file also holds another, which did not match" }] };
    });

    const response = await callRoute(POST, {
      method: "POST",
      body: { query: BASE_QUERY, mediaItemIds: [m1.id, m2.id], actionType: "DELETE_FILES_RADARR", arrInstanceId: radarr.id },
    });
    const { result } = await expectStreamResult<{
      executed: number; failed: number;
      failures: Array<{ title: string; error: string }>;
      notActedOn: Array<{ title: string; reason: string }>; notActedOnCount: number;
    }>(response);
    expect(result).toMatchObject({ executed: 1, failed: 1, notActedOnCount: 1 });
    expect(result.failures).toEqual([{ title: "B", error: "Radarr HTTP 500" }]);
    expect(result.notActedOn).toEqual([{ title: "A (extra)", reason: "Its file also holds another, which did not match" }]);
  });

  it("moves the execute progress within an item as its file delete reports files gone", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "MOVIE" });
    const m1 = await createTestMediaItem(library.id, { type: "MOVIE", title: "A" });
    const m2 = await createTestMediaItem(library.id, { type: "MOVIE", title: "B" });
    const radarr = await createTestRadarrInstance(user.id);
    mockedExecuteQuery.mockResolvedValue(queryResult([
      { id: m1.id, type: "MOVIE", title: "A", parentTitle: null },
      { id: m2.id, type: "MOVIE", title: "B", parentTitle: null },
    ]));
    mockedExecuteAction.mockImplementation(async (_action, onStep) => {
      onStep?.("Delete Files Only (Radarr) — 0 of 1 files deleted", 0);
      onStep?.("Delete Files Only (Radarr) — 1 of 2 files deleted", 0.5);
      return {};
    });

    const response = await callRoute(POST, {
      method: "POST",
      body: { query: BASE_QUERY, mediaItemIds: [m1.id, m2.id], actionType: "DELETE_FILES_RADARR", arrInstanceId: radarr.id },
    });
    const { events } = await expectStreamResult<{ executed: number }>(response);
    const execute = events.filter((e) => e.type === "phase" && e.key === "execute");
    // Half of the first of two items is a quarter of the run; half of the second, three quarters.
    expect(execute).toContainEqual(expect.objectContaining({ fraction: 0.25, detail: expect.stringContaining("1 of 2 files deleted") }));
    expect(execute).toContainEqual(expect.objectContaining({ fraction: 0.75 }));
  });

  it("streams phase progress events with determinate per-item execute progress", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "MOVIE" });
    const m1 = await createTestMediaItem(library.id, { type: "MOVIE", title: "A" });
    const m2 = await createTestMediaItem(library.id, { type: "MOVIE", title: "B" });
    const radarr = await createTestRadarrInstance(user.id);

    // The safety re-query forwards its own phase progress through the emitter it
    // receives; the route surfaces those as the "validate" phase sub-status.
    mockedExecuteQuery.mockImplementation(async (_def, _uid, _page, _limit, emit) => {
      emit?.({
        type: "plan",
        phases: [
          { key: "query", label: "Querying library" },
          { key: "evaluate", label: "Evaluating rules" },
        ],
      });
      emit?.({ type: "phase", key: "query" });
      emit?.({ type: "phase", key: "evaluate", fraction: 0.5 });
      return queryResult([
        { id: m1.id, type: "MOVIE", title: "A", parentTitle: null },
        { id: m2.id, type: "MOVIE", title: "B", parentTitle: null },
      ]);
    });

    const response = await callRoute(POST, {
      method: "POST",
      body: {
        query: BASE_QUERY,
        mediaItemIds: [m1.id, m2.id],
        actionType: "DELETE_RADARR",
        arrInstanceId: radarr.id,
      },
    });

    const { result, events } = await expectStreamResult<{ executed: number }>(response);
    expect(result.executed).toBe(2);

    // The plan announces the three action phases up front.
    const plan = events.find((e) => e.type === "plan") as { phases: Array<{ key: string }> } | undefined;
    expect(plan?.phases.map((p) => p.key)).toEqual(["validate", "execute", "finalize"]);

    // The execute phase reports a determinate, monotonic fraction that ends at 1.
    const execEvents = events.filter((e) => e.type === "phase" && e.key === "execute");
    const execFractions = execEvents
      .filter((e) => typeof e.fraction === "number")
      .map((e) => e.fraction as number);
    expect(execFractions.length).toBeGreaterThan(1);
    expect(execFractions[execFractions.length - 1]).toBe(1);
    for (let i = 1; i < execFractions.length; i++) {
      expect(execFractions[i]).toBeGreaterThanOrEqual(execFractions[i - 1]);
    }

    // The execute phase carries a per-item count, advancing through both items
    // and surfacing the in-flight sub-step (here the echoed action type). Item
    // processing order is whatever findMany returns, so assert order-independently.
    const details = execEvents.map((e) => e.detail).filter((d): d is string => typeof d === "string");
    expect(details).toContain("2 / 2"); // final boundary update, no item in flight
    expect(details.some((d) => /^1 \/ 2 · [AB] — DELETE_RADARR$/.test(d))).toBe(true);
    expect(details.some((d) => /^2 \/ 2 · [AB] — DELETE_RADARR$/.test(d))).toBe(true);
    expect(details.some((d) => d.includes("· A — "))).toBe(true);
    expect(details.some((d) => d.includes("· B — "))).toBe(true);

    // The validate phase narrates its steps: the re-query's own phase labels are
    // forwarded (with a percentage when determinate), and the direct steps appear.
    const validateDetails = events
      .filter((e) => e.type === "phase" && e.key === "validate")
      .map((e) => e.detail)
      .filter((d): d is string => typeof d === "string");
    expect(validateDetails).toContain("Re-checking your selection — Querying library");
    expect(validateDetails).toContain("Re-checking your selection — Evaluating rules (50%)");
    expect(validateDetails).toContain("Checking the exception list");
    expect(validateDetails).toContain("Loading items to act on");
  });

  it("rejects an unknown action type", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const radarr = await createTestRadarrInstance(user.id);

    const response = await callRoute(POST, {
      method: "POST",
      body: { query: BASE_QUERY, mediaItemIds: ["a"], actionType: "DROP_TABLE", arrInstanceId: radarr.id },
    });
    const body = await expectJson<{ error: string }>(response, 400);
    expect(body.error).toBe("Unknown action type");
    expect(mockedExecuteQuery).not.toHaveBeenCalled();
  });

  it("rejects an action that needs an Arr instance when none is given", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });

    const response = await callRoute(POST, {
      method: "POST",
      body: { query: BASE_QUERY, mediaItemIds: ["a"], actionType: "DELETE_RADARR" },
    });
    const body = await expectJson<{ error: string }>(response, 400);
    expect(body.error).toBe("An Arr instance is required for this action");
    expect(mockedExecuteQuery).not.toHaveBeenCalled();
  });

  it("rejects CHANGE_QUALITY_PROFILE without a target profile", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const radarr = await createTestRadarrInstance(user.id);

    const response = await callRoute(POST, {
      method: "POST",
      body: {
        query: BASE_QUERY,
        mediaItemIds: ["a"],
        actionType: "CHANGE_QUALITY_PROFILE_RADARR",
        arrInstanceId: radarr.id,
      },
    });
    const body = await expectJson<{ error: string }>(response, 400);
    expect(body.error).toBe("A target quality profile is required");
    expect(mockedExecuteQuery).not.toHaveBeenCalled();
  });

  it("executes a quality profile change with search-after and records both fields", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "MOVIE" });
    const movie = await createTestMediaItem(library.id, { type: "MOVIE", title: "Dune" });
    await createTestExternalId(movie.id, "TMDB", "12345");
    const radarr = await createTestRadarrInstance(user.id);

    mockedExecuteQuery.mockResolvedValue(queryResult([{ id: movie.id, type: "MOVIE", title: "Dune", parentTitle: null }]));

    const response = await callRoute(POST, {
      method: "POST",
      body: {
        query: BASE_QUERY,
        mediaItemIds: [movie.id],
        actionType: "CHANGE_QUALITY_PROFILE_RADARR",
        arrInstanceId: radarr.id,
        targetQualityProfileId: 7,
        searchAfterAction: true,
      },
    });

    const { result: body } = await expectStreamResult<{ executed: number; failed: number; skipped: number }>(response);
    expect(body).toMatchObject({ executed: 1, failed: 0, skipped: 0 });
    expect(mockedExecuteAction).toHaveBeenCalledTimes(1);
    expect(mockedExecuteAction.mock.calls[0][0]).toMatchObject({
      actionType: "CHANGE_QUALITY_PROFILE_RADARR",
      targetQualityProfileId: 7,
      searchAfterAction: true,
    });

    const prisma = getTestPrisma();
    const actions = await prisma.lifecycleAction.findMany({ where: { userId: user.id } });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      status: "COMPLETED",
      ruleSetName: "Ad-hoc query action",
      actionType: "CHANGE_QUALITY_PROFILE_RADARR",
      targetQualityProfileId: 7,
      searchAfterAction: true,
      deletedBytes: null,
    });
  });

  it("skips items no longer in the live query result", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const radarr = await createTestRadarrInstance(user.id);

    mockedExecuteQuery.mockResolvedValue(queryResult([])); // nothing matches anymore

    const response = await callRoute(POST, {
      method: "POST",
      body: {
        query: BASE_QUERY,
        mediaItemIds: ["gone"],
        actionType: "DELETE_RADARR",
        arrInstanceId: radarr.id,
      },
    });
    const { result: body } = await expectStreamResult<{ executed: number; skipped: number }>(response);
    expect(body).toMatchObject({ executed: 0, skipped: 1 });
    expect(mockedExecuteAction).not.toHaveBeenCalled();
  });

  it("skips selected items whose media type does not match the action family", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "SERIES" });
    const series = await createTestMediaItem(library.id, { type: "SERIES", title: "Show", parentTitle: "Show" });
    const radarr = await createTestRadarrInstance(user.id);

    // Live result is a SERIES item, but the action targets Radarr (movies).
    mockedExecuteQuery.mockResolvedValue(queryResult([{ id: series.id, type: "SERIES", title: "Show", parentTitle: "Show" }]));

    const response = await callRoute(POST, {
      method: "POST",
      body: {
        query: BASE_QUERY,
        mediaItemIds: [series.id],
        actionType: "DELETE_RADARR",
        arrInstanceId: radarr.id,
      },
    });
    const { result: body } = await expectStreamResult<{ executed: number; skipped: number }>(response);
    expect(body).toMatchObject({ executed: 0, skipped: 1 });
    expect(mockedExecuteAction).not.toHaveBeenCalled();
  });

  it("excludes items that have a LifecycleException", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "MOVIE" });
    const movie = await createTestMediaItem(library.id, { type: "MOVIE", title: "Excepted" });
    const radarr = await createTestRadarrInstance(user.id);
    const prisma = getTestPrisma();
    await prisma.lifecycleException.create({ data: { userId: user.id, mediaItemId: movie.id } });

    mockedExecuteQuery.mockResolvedValue(queryResult([{ id: movie.id, type: "MOVIE", title: "Excepted", parentTitle: null }]));

    const response = await callRoute(POST, {
      method: "POST",
      body: {
        query: BASE_QUERY,
        mediaItemIds: [movie.id],
        actionType: "DELETE_RADARR",
        arrInstanceId: radarr.id,
      },
    });
    const { result: body } = await expectStreamResult<{ executed: number; skipped: number; errors: string[] }>(response);
    expect(body).toMatchObject({
      executed: 0,
      skipped: 1,
      errors: ["All selected items are excluded from lifecycle actions"],
    });
    expect(mockedExecuteAction).not.toHaveBeenCalled();
    expect(await prisma.lifecycleAction.count()).toBe(0);
  });

  it("resolves grouped-series member episode IDs for file-deletion actions", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "SERIES" });
    const ep1 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E1", parentTitle: "Breaking Bad", seasonNumber: 1, episodeNumber: 1 });
    const ep2 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E2", parentTitle: "Breaking Bad", seasonNumber: 1, episodeNumber: 2 });
    await createTestExternalId(ep1.id, "TVDB", "81189");
    const sonarr = await createTestSonarrInstance(user.id);

    // First call (grouped, includeEpisodes=false) returns one show row whose
    // representative id is ep1. Second call (includeEpisodes=true) returns the
    // flat episode list.
    mockedExecuteQuery.mockImplementation(async (q: { includeEpisodes?: boolean }) => {
      if (q.includeEpisodes) {
        return queryResult([
          { id: ep1.id, type: "SERIES", title: "S1E1", parentTitle: "Breaking Bad" },
          { id: ep2.id, type: "SERIES", title: "S1E2", parentTitle: "Breaking Bad" },
        ]);
      }
      return queryResult([{ id: ep1.id, type: "SERIES", title: "Breaking Bad", parentTitle: null }]);
    });

    const response = await callRoute(POST, {
      method: "POST",
      body: {
        query: BASE_QUERY,
        mediaItemIds: [ep1.id],
        actionType: "DELETE_FILES_SONARR",
        arrInstanceId: sonarr.id,
      },
    });
    const { result: body } = await expectStreamResult<{ executed: number }>(response);
    expect(body.executed).toBe(1);
    expect(mockedExecuteAction).toHaveBeenCalledTimes(1);
    const passed = mockedExecuteAction.mock.calls[0][0];
    expect(new Set(passed.matchedMediaItemIds)).toEqual(new Set([ep1.id, ep2.id]));
  });

  it("filters individually-excepted member episodes out of a grouped-series action", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "SERIES" });
    const ep1 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E1", parentTitle: "Show", seasonNumber: 1, episodeNumber: 1 });
    const ep2 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E2", parentTitle: "Show", seasonNumber: 1, episodeNumber: 2 });
    const sonarr = await createTestSonarrInstance(user.id);
    const prisma = getTestPrisma();
    // Except just ep2 — it must not be in the deletion set.
    await prisma.lifecycleException.create({ data: { userId: user.id, mediaItemId: ep2.id } });

    mockedExecuteQuery.mockImplementation(async (q: { includeEpisodes?: boolean }) => {
      if (q.includeEpisodes) {
        return queryResult([
          { id: ep1.id, type: "SERIES", title: "S1E1", parentTitle: "Show" },
          { id: ep2.id, type: "SERIES", title: "S1E2", parentTitle: "Show" },
        ]);
      }
      return queryResult([{ id: ep1.id, type: "SERIES", title: "Show", parentTitle: null }]);
    });

    const response = await callRoute(POST, {
      method: "POST",
      body: { query: BASE_QUERY, mediaItemIds: [ep1.id], actionType: "DELETE_FILES_SONARR", arrInstanceId: sonarr.id },
    });
    const { result: body } = await expectStreamResult<{ executed: number }>(response);
    expect(body.executed).toBe(1);
    const passed = mockedExecuteAction.mock.calls[0][0];
    expect(passed.matchedMediaItemIds).toEqual([ep1.id]); // ep2 excluded
  });

  it("skips a grouped-series action when every member episode is excepted", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "SERIES" });
    const ep1 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E1", parentTitle: "Show", seasonNumber: 1, episodeNumber: 1 });
    const sonarr = await createTestSonarrInstance(user.id);
    const prisma = getTestPrisma();
    await prisma.lifecycleException.create({ data: { userId: user.id, mediaItemId: ep1.id } });

    mockedExecuteQuery.mockImplementation(async (q: { includeEpisodes?: boolean }) => {
      if (q.includeEpisodes) {
        return queryResult([{ id: ep1.id, type: "SERIES", title: "S1E1", parentTitle: "Show" }]);
      }
      return queryResult([{ id: ep1.id, type: "SERIES", title: "Show", parentTitle: null }]);
    });

    const response = await callRoute(POST, {
      method: "POST",
      body: { query: BASE_QUERY, mediaItemIds: [ep1.id], actionType: "DELETE_FILES_SONARR", arrInstanceId: sonarr.id },
    });
    const { result: body } = await expectStreamResult<{ executed: number; skipped: number }>(response);
    expect(body.executed).toBe(0);
    expect(body.skipped).toBe(1);
    expect(mockedExecuteAction).not.toHaveBeenCalled();
  });

  it("does not bleed episodes across distinct shows that share a normalized title", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "SERIES" });
    // Two distinct shows that collapse under normalizeTitle ("office") but are
    // separate groups under LOWER(TRIM(parentTitle)).
    const usEp = await createTestMediaItem(library.id, { type: "SERIES", title: "US S1E1", parentTitle: "The Office (US)", seasonNumber: 1, episodeNumber: 1 });
    const ukEp = await createTestMediaItem(library.id, { type: "SERIES", title: "UK S1E1", parentTitle: "The Office (UK)", seasonNumber: 1, episodeNumber: 1 });
    const sonarr = await createTestSonarrInstance(user.id);

    mockedExecuteQuery.mockImplementation(async (q: { includeEpisodes?: boolean }) => {
      if (q.includeEpisodes) {
        return queryResult([
          { id: usEp.id, type: "SERIES", title: "US S1E1", parentTitle: "The Office (US)" },
          { id: ukEp.id, type: "SERIES", title: "UK S1E1", parentTitle: "The Office (UK)" },
        ]);
      }
      // Grouped result: representative row for the US show only.
      return queryResult([{ id: usEp.id, type: "SERIES", title: "The Office (US)", parentTitle: null }]);
    });

    const response = await callRoute(POST, {
      method: "POST",
      body: {
        query: BASE_QUERY,
        mediaItemIds: [usEp.id],
        actionType: "DELETE_FILES_SONARR",
        arrInstanceId: sonarr.id,
      },
    });
    await expectStreamResult(response);
    const passed = mockedExecuteAction.mock.calls[0][0];
    // Only the US episode — must NOT include the UK show's episode.
    expect(passed.matchedMediaItemIds).toEqual([usEp.id]);
  });

  it("refuses a whole-series DELETE_SONARR from the grouped view when any member episode is excepted", async () => {
    // Contrast with the member-scoped test above: a member-scoped file delete
    // drops the excepted episode and proceeds, but DELETE_SONARR removes the
    // ENTIRE series (ignoring the member list), so an excepted episode means the
    // whole show must be refused — otherwise the protected episode is destroyed.
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "SERIES" });
    const ep1 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E1", parentTitle: "Show", seasonNumber: 1, episodeNumber: 1 });
    const ep2 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E2", parentTitle: "Show", seasonNumber: 1, episodeNumber: 2 });
    const sonarr = await createTestSonarrInstance(user.id);
    const prisma = getTestPrisma();
    await prisma.lifecycleException.create({ data: { userId: user.id, mediaItemId: ep2.id } });

    mockedExecuteQuery.mockImplementation(async (q: { includeEpisodes?: boolean }) => {
      if (q.includeEpisodes) {
        return queryResult([
          { id: ep1.id, type: "SERIES", title: "S1E1", parentTitle: "Show" },
          { id: ep2.id, type: "SERIES", title: "S1E2", parentTitle: "Show" },
        ]);
      }
      return queryResult([{ id: ep1.id, type: "SERIES", title: "Show", parentTitle: null }]);
    });

    const response = await callRoute(POST, {
      method: "POST",
      body: { query: BASE_QUERY, mediaItemIds: [ep1.id], actionType: "DELETE_SONARR", arrInstanceId: sonarr.id },
    });
    const { result: body } = await expectStreamResult<{ executed: number; skipped: number }>(response);
    expect(body.executed).toBe(0);
    expect(body.skipped).toBe(1);
    expect(mockedExecuteAction).not.toHaveBeenCalled();
  });

  it("collapses a whole-series action to ONE call per show in episode (includeEpisodes) mode", async () => {
    // Selecting many episodes of one show + a whole-series action must run the
    // series op once, not once per episode (which produced N-1 spurious failures).
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "SERIES" });
    const ep1 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E1", parentTitle: "Show", seasonNumber: 1, episodeNumber: 1 });
    const ep2 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E2", parentTitle: "Show", seasonNumber: 1, episodeNumber: 2 });
    const ep3 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E3", parentTitle: "Show", seasonNumber: 1, episodeNumber: 3 });
    const sonarr = await createTestSonarrInstance(user.id);

    mockedExecuteQuery.mockResolvedValue(queryResult([
      { id: ep1.id, type: "SERIES", title: "S1E1", parentTitle: "Show" },
      { id: ep2.id, type: "SERIES", title: "S1E2", parentTitle: "Show" },
      { id: ep3.id, type: "SERIES", title: "S1E3", parentTitle: "Show" },
    ]));

    const response = await callRoute(POST, {
      method: "POST",
      body: {
        query: { ...BASE_QUERY, includeEpisodes: true },
        mediaItemIds: [ep1.id, ep2.id, ep3.id],
        actionType: "DELETE_SONARR",
        arrInstanceId: sonarr.id,
      },
    });
    const { result: body } = await expectStreamResult<{ executed: number }>(response);
    expect(body.executed).toBe(1);
    expect(mockedExecuteAction).toHaveBeenCalledTimes(1);
  });

  it("refuses a whole-series DELETE_SONARR from episode view when an unselected-but-matching episode is excepted", async () => {
    // Deletion-safety: a whole-record delete destroys the ENTIRE series, so the
    // exception guard must consider EVERY matched episode of the show, not just
    // the selected ones. S1E3 matches the query and is excepted but is NOT
    // selected; the delete must still be refused, else protected S1E3 is
    // destroyed with the rest of the series.
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "SERIES" });
    const ep1 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E1", parentTitle: "Show", seasonNumber: 1, episodeNumber: 1 });
    const ep2 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E2", parentTitle: "Show", seasonNumber: 1, episodeNumber: 2 });
    const ep3 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E3", parentTitle: "Show", seasonNumber: 1, episodeNumber: 3 });
    const sonarr = await createTestSonarrInstance(user.id);
    const prisma = getTestPrisma();
    await prisma.lifecycleException.create({ data: { userId: user.id, mediaItemId: ep3.id } });

    // All three episodes match the episode-view query; the user selects only ep1 & ep2.
    mockedExecuteQuery.mockResolvedValue(queryResult([
      { id: ep1.id, type: "SERIES", title: "S1E1", parentTitle: "Show" },
      { id: ep2.id, type: "SERIES", title: "S1E2", parentTitle: "Show" },
      { id: ep3.id, type: "SERIES", title: "S1E3", parentTitle: "Show" },
    ]));

    const response = await callRoute(POST, {
      method: "POST",
      body: {
        query: { ...BASE_QUERY, includeEpisodes: true },
        mediaItemIds: [ep1.id, ep2.id],
        actionType: "DELETE_SONARR",
        arrInstanceId: sonarr.id,
      },
    });
    const { result: body } = await expectStreamResult<{ executed: number }>(response);
    expect(body.executed).toBe(0);
    expect(mockedExecuteAction).not.toHaveBeenCalled();
  });

  it("acts per-episode for a member-scoped file delete in episode (includeEpisodes) mode", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "SERIES" });
    const ep1 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E1", parentTitle: "Show", seasonNumber: 1, episodeNumber: 1 });
    const ep2 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E2", parentTitle: "Show", seasonNumber: 1, episodeNumber: 2 });
    const sonarr = await createTestSonarrInstance(user.id);

    mockedExecuteQuery.mockResolvedValue(queryResult([
      { id: ep1.id, type: "SERIES", title: "S1E1", parentTitle: "Show" },
      { id: ep2.id, type: "SERIES", title: "S1E2", parentTitle: "Show" },
    ]));

    const response = await callRoute(POST, {
      method: "POST",
      body: {
        query: { ...BASE_QUERY, includeEpisodes: true },
        mediaItemIds: [ep1.id, ep2.id],
        actionType: "DELETE_FILES_SONARR",
        arrInstanceId: sonarr.id,
      },
    });
    const { result: body } = await expectStreamResult<{ executed: number }>(response);
    // One Sonarr record, so one action — naming exactly the selected episodes.
    expect(body.executed).toBe(1);
    expect(mockedExecuteAction).toHaveBeenCalledTimes(1);
    expect(new Set(mockedExecuteAction.mock.calls[0][0].matchedMediaItemIds)).toEqual(new Set([ep1.id, ep2.id]));
  });

  it.each(["UNMONITOR_SONARR", "SEARCH_SONARR"])(
    "%s in episode (includeEpisodes) mode acts on the selected episodes only, not the series",
    async (actionType) => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "SERIES" });
      const ep1 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E1", parentTitle: "Show", seasonNumber: 1, episodeNumber: 1 });
      const ep2 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E2", parentTitle: "Show", seasonNumber: 1, episodeNumber: 2 });
      const sonarr = await createTestSonarrInstance(user.id);

      mockedExecuteQuery.mockResolvedValue(queryResult([
        { id: ep1.id, type: "SERIES", title: "S1E1", parentTitle: "Show" },
        { id: ep2.id, type: "SERIES", title: "S1E2", parentTitle: "Show" },
      ]));

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: { ...BASE_QUERY, includeEpisodes: true },
          mediaItemIds: [ep2.id],
          actionType,
          arrInstanceId: sonarr.id,
        },
      });
      const { result: body } = await expectStreamResult<{ executed: number }>(response);
      expect(body.executed).toBe(1);
      expect(mockedExecuteAction).toHaveBeenCalledTimes(1);
      const record = mockedExecuteAction.mock.calls[0][0];
      expect(record.episodeScope).toBe(true);
      expect(record.matchedMediaItemIds).toEqual([ep2.id]);
    },
  );

  it("UNMONITOR_SONARR in the grouped series view still acts on the series", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "SERIES" });
    const ep1 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E1", parentTitle: "Show", seasonNumber: 1, episodeNumber: 1 });
    const sonarr = await createTestSonarrInstance(user.id);

    mockedExecuteQuery.mockResolvedValue(queryResult([{ id: ep1.id, type: "SERIES", title: "Show", parentTitle: "Show" }]));

    const response = await callRoute(POST, {
      method: "POST",
      body: { query: BASE_QUERY, mediaItemIds: [ep1.id], actionType: "UNMONITOR_SONARR", arrInstanceId: sonarr.id },
    });
    await expectStreamResult(response);
    expect(mockedExecuteAction).toHaveBeenCalledTimes(1);
    expect(mockedExecuteAction.mock.calls[0][0].episodeScope).toBe(false);
  });

  it.each(["UNMONITOR_SONARR", "SEARCH_SONARR"])(
    "%s in the grouped view of a query with a season criterion acts on the matched episodes, not the series",
    async (actionType) => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "SERIES" });
      const ep1 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E1", parentTitle: "Show", seasonNumber: 1, episodeNumber: 1 });
      const ep2 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E2", parentTitle: "Show", seasonNumber: 1, episodeNumber: 2 });
      const sonarr = await createTestSonarrInstance(user.id);

      // Both the grouped re-check and the episode re-run answer with the two
      // matched season-1 episodes (the grouped row is represented by ep1).
      mockedExecuteQuery.mockResolvedValue(queryResult([
        { id: ep1.id, type: "SERIES", title: "S1E1", parentTitle: "Show", seriesKey: "title:show" },
        { id: ep2.id, type: "SERIES", title: "S1E2", parentTitle: "Show", seriesKey: "title:show" },
      ]));

      const query = {
        ...BASE_QUERY,
        mediaTypes: ["SERIES"],
        groups: [{
          id: "g1",
          condition: "AND",
          rules: [{ id: "r1", field: "seasonsBehindLatest", operator: "greaterThanOrEqual", value: 2, condition: "AND" }],
          groups: [],
        }],
      };
      const response = await callRoute(POST, {
        method: "POST",
        body: { query, mediaItemIds: [ep1.id], actionType, arrInstanceId: sonarr.id },
      });
      await expectStreamResult(response);
      expect(mockedExecuteAction).toHaveBeenCalledTimes(1);
      const record = mockedExecuteAction.mock.calls[0][0];
      expect(record.episodeScope).toBe(true);
      expect(new Set(record.matchedMediaItemIds)).toEqual(new Set([ep1.id, ep2.id]));
    },
  );

  it("records a FAILED action and surfaces the error when execution throws", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "MOVIE" });
    const movie = await createTestMediaItem(library.id, { type: "MOVIE", title: "Boom" });
    const radarr = await createTestRadarrInstance(user.id);

    mockedExecuteQuery.mockResolvedValue(queryResult([{ id: movie.id, type: "MOVIE", title: "Boom", parentTitle: null }]));
    mockedExecuteAction.mockRejectedValueOnce(new Error("Radarr exploded"));

    const response = await callRoute(POST, {
      method: "POST",
      body: {
        query: BASE_QUERY,
        mediaItemIds: [movie.id],
        actionType: "DELETE_RADARR",
        arrInstanceId: radarr.id,
      },
    });
    const { result: body } = await expectStreamResult<{ executed: number; failed: number; errors: string[] }>(response);
    expect(body).toMatchObject({ executed: 0, failed: 1 });
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0]).toContain("Radarr exploded");

    const prisma = getTestPrisma();
    const actions = await prisma.lifecycleAction.findMany({ where: { userId: user.id } });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ status: "FAILED", mediaItemId: movie.id, actionType: "DELETE_RADARR", deletedBytes: null });
    expect(actions[0].error).toContain("Radarr exploded");
  });

  it("refuses a whole-series DELETE_SONARR when a NON-matching sibling episode is excepted", async () => {
    // The member-based check only sees episodes in the live query result. A
    // whole-series delete also destroys episodes the query never matched, so
    // an exception on such a sibling must block the show too.
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "SERIES" });
    const ep1 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E1", parentTitle: "Guarded Show", seasonNumber: 1, episodeNumber: 1 });
    const ep3 = await createTestMediaItem(library.id, { type: "SERIES", title: "S1E3", parentTitle: "Guarded Show", seasonNumber: 1, episodeNumber: 3 });
    const sonarr = await createTestSonarrInstance(user.id);
    const prisma = getTestPrisma();
    // ep3 never matches the query — it exists only as a protected sibling
    await prisma.lifecycleException.create({ data: { userId: user.id, mediaItemId: ep3.id } });

    mockedExecuteQuery.mockImplementation(async (q: { includeEpisodes?: boolean }) => {
      if (q.includeEpisodes) {
        return queryResult([{ id: ep1.id, type: "SERIES", title: "S1E1", parentTitle: "Guarded Show" }]);
      }
      return queryResult([{ id: ep1.id, type: "SERIES", title: "Guarded Show", parentTitle: null }]);
    });

    const response = await callRoute(POST, {
      method: "POST",
      body: { query: BASE_QUERY, mediaItemIds: [ep1.id], actionType: "DELETE_SONARR", arrInstanceId: sonarr.id },
    });
    const { result: body } = await expectStreamResult<{ executed: number; skipped: number; errors: string[] }>(response);
    expect(body.executed).toBe(0);
    expect(body.skipped).toBe(1);
    expect(mockedExecuteAction).not.toHaveBeenCalled();
  });

  // MATCH-ALL SAFETY: Arr/Seerr rules the engine cannot evaluate make negative
  // rules vacuously true for every item — the route must refuse to act on such
  // results (mirrors the lifecycle detection/preview guards).
  describe("unevaluable Arr/Seerr criteria guard", () => {
    const arrRuleGroups = [
      {
        id: "g1",
        condition: "AND" as const,
        rules: [
          { id: "r1", field: "foundInArr", operator: "equals", value: "false", condition: "AND" as const },
        ],
        groups: [],
      },
    ];
    const seerrRuleGroups = [
      {
        id: "g1",
        condition: "AND" as const,
        rules: [
          { id: "r1", field: "seerrRequested", operator: "equals", value: "false", condition: "AND" as const },
        ],
        groups: [],
      },
    ];

    it("returns 400 when the query uses Arr criteria but no Arr server is selected for the action's type", async () => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const radarr = await createTestRadarrInstance(user.id);

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: { ...BASE_QUERY, groups: arrRuleGroups }, // no arrServerIds
          mediaItemIds: ["m1"],
          actionType: "DELETE_RADARR",
          arrInstanceId: radarr.id, // action instance valid — the QUERY still can't evaluate
        },
      });

      const body = await expectJson<{ error: string }>(response, 400);
      expect(body.error).toMatch(/Arr criteria.*no Radarr server is selected/i);
      expect(mockedExecuteQuery).not.toHaveBeenCalled();
      expect(mockedExecuteAction).not.toHaveBeenCalled();
    });

    it("proceeds when the query's Arr criteria have a selected, existing instance", async () => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "MOVIE" });
      const movie = await createTestMediaItem(library.id, { type: "MOVIE", title: "Orphan Movie" });
      const radarr = await createTestRadarrInstance(user.id);

      mockedExecuteQuery.mockResolvedValue(
        queryResult([{ id: movie.id, type: "MOVIE", title: "Orphan Movie", parentTitle: null }]),
      );

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: { ...BASE_QUERY, groups: arrRuleGroups, arrServerIds: { radarr: radarr.id } },
          mediaItemIds: [movie.id],
          actionType: "DELETE_RADARR",
          arrInstanceId: radarr.id,
        },
      });

      const { result: body } = await expectStreamResult<{ executed: number }>(response);
      expect(body.executed).toBe(1);
    });

    it("refuses an action on a different instance than the one the query's Arr criteria were read from", async () => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const hd = await createTestRadarrInstance(user.id, { name: "Radarr 1080p" });
      const uhd = await createTestRadarrInstance(user.id, { name: "Radarr 4K" });

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: { ...BASE_QUERY, groups: arrRuleGroups, arrServerIds: { radarr: hd.id } },
          mediaItemIds: ["m1"],
          actionType: "DELETE_RADARR",
          arrInstanceId: uhd.id,
        },
      });

      const body = await expectJson<{ error: string }>(response, 400);
      expect(body.error).toMatch(/read from Radarr instance "Radarr 1080p"/);
      expect(mockedExecuteQuery).not.toHaveBeenCalled();
      expect(mockedExecuteAction).not.toHaveBeenCalled();
    });

    it("refuses when the query's Arr instance is disabled", async () => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const radarr = await createTestRadarrInstance(user.id, { name: "Off", enabled: false });

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: { ...BASE_QUERY, groups: arrRuleGroups, arrServerIds: { radarr: radarr.id } },
          mediaItemIds: ["m1"],
          actionType: "UNMONITOR_RADARR",
          arrInstanceId: radarr.id,
        },
      });

      const body = await expectJson<{ error: string }>(response, 400);
      expect(body.error).toMatch(/"Off", which is disabled/);
      expect(mockedExecuteAction).not.toHaveBeenCalled();
    });

    it("returns 400 for Seerr criteria when no Seerr instance is enabled", async () => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const radarr = await createTestRadarrInstance(user.id);
      await getTestPrisma().seerrInstance.create({
        data: { userId: user.id, name: "Off", url: "http://seerr:5055", apiKey: "k", enabled: false },
      });

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: { ...BASE_QUERY, groups: seerrRuleGroups },
          mediaItemIds: ["m1"],
          actionType: "DELETE_RADARR",
          arrInstanceId: radarr.id,
        },
      });

      const body = await expectJson<{ error: string }>(response, 400);
      expect(body.error).toMatch(/Seerr criteria.*no Seerr instance is enabled/i);
      expect(mockedExecuteAction).not.toHaveBeenCalled();
    });

    it("proceeds for Seerr criteria with any enabled instance, without a selected one", async () => {
      // The engine merges every enabled instance; a saved query's
      // seerrInstanceId (or its absence) no longer decides anything.
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "MOVIE" });
      const movie = await createTestMediaItem(library.id, { type: "MOVIE", title: "Unrequested" });
      const radarr = await createTestRadarrInstance(user.id);
      await getTestPrisma().seerrInstance.create({
        data: { userId: user.id, name: "On", url: "http://seerr:5055", apiKey: "k", enabled: true },
      });
      mockedExecuteQuery.mockResolvedValue(
        queryResult([{ id: movie.id, type: "MOVIE", title: "Unrequested", parentTitle: null }]),
      );

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: { ...BASE_QUERY, groups: seerrRuleGroups },
          mediaItemIds: [movie.id],
          actionType: "DELETE_RADARR",
          arrInstanceId: radarr.id,
        },
      });

      const { result: body } = await expectStreamResult<{ executed: number }>(response);
      expect(body.executed).toBe(1);
    });

    it("returns 400 for Seerr criteria driving a music action", async () => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const prisma = getTestPrisma();
      const lidarr = await prisma.lidarrInstance.create({
        data: { userId: user.id, name: "Lidarr", url: "http://lidarr:8686", apiKey: "k", enabled: true },
      });

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: {
            ...BASE_QUERY,
            groups: [
              {
                id: "g1",
                condition: "AND" as const,
                rules: [
                  { id: "r1", field: "seerrRequested", operator: "equals", value: "false", condition: "AND" as const },
                ],
                groups: [],
              },
            ],
          },
          mediaItemIds: ["t1"],
          actionType: "DELETE_LIDARR",
          arrInstanceId: lidarr.id,
        },
      });

      const body = await expectJson<{ error: string }>(response, 400);
      expect(body.error).toMatch(/Seerr criteria.*never be evaluated for music/i);
      expect(mockedExecuteAction).not.toHaveBeenCalled();
    });
  });

  describe("one action per Arr record", () => {
    it("acts once on a movie the query returned from two servers", async () => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const libA = await createTestLibrary((await createTestServer(user.id, { name: "A" })).id, { type: "MOVIE" });
      const libB = await createTestLibrary((await createTestServer(user.id, { name: "B" })).id, { type: "MOVIE" });
      const a = await createTestMediaItem(libA.id, { type: "MOVIE", title: "Copy" });
      const b = await createTestMediaItem(libB.id, { type: "MOVIE", title: "Copy" });
      await createTestExternalId(a.id, "TMDB", "603");
      await createTestExternalId(b.id, "TMDB", "603");
      const radarr = await createTestRadarrInstance(user.id);
      mockedExecuteQuery.mockResolvedValue(queryResult([
        { id: a.id, type: "MOVIE", title: "Copy", parentTitle: null },
        { id: b.id, type: "MOVIE", title: "Copy", parentTitle: null },
      ]));

      const response = await callRoute(POST, {
        method: "POST",
        body: { query: BASE_QUERY, mediaItemIds: [a.id, b.id], actionType: "DELETE_RADARR", arrInstanceId: radarr.id },
      });

      const { result: body } = await expectStreamResult<{ executed: number }>(response);
      expect(body.executed).toBe(1);
      expect(mockedExecuteAction).toHaveBeenCalledTimes(1);
    });

    it("acts once per artist on an artist's tracks, naming every track", async () => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "MUSIC" });
      const t1 = await createTestMediaItem(library.id, { type: "MUSIC", title: "One", parentTitle: "Artist" });
      const t2 = await createTestMediaItem(library.id, { type: "MUSIC", title: "Two", parentTitle: "Artist" });
      const lidarr = await createTestLidarrInstance(user.id);
      mockedExecuteQuery.mockResolvedValue(queryResult([
        { id: t1.id, type: "MUSIC", title: "One", parentTitle: "Artist" },
        { id: t2.id, type: "MUSIC", title: "Two", parentTitle: "Artist" },
      ]));

      const response = await callRoute(POST, {
        method: "POST",
        body: { query: BASE_QUERY, mediaItemIds: [t1.id, t2.id], actionType: "DELETE_FILES_LIDARR", arrInstanceId: lidarr.id },
      });

      const { result: body } = await expectStreamResult<{ executed: number }>(response);
      expect(body.executed).toBe(1);
      expect(new Set(mockedExecuteAction.mock.calls[0][0].matchedMediaItemIds)).toEqual(new Set([t1.id, t2.id]));
    });
  });

  describe("deletion ceiling", () => {
    // The Query page batches: the client chunks a large selection into
    // sequential requests, so `MAX_QUERY_ACTION_ITEMS` is a per-REQUEST cap and
    // not a limit on how much one action can destroy. The ceiling is, and it is
    // checked per request against the same setting the automated executor
    // reads — so a batched selection is refused on its first batch rather than
    // after the first chunk is already gone.
    async function withCeiling(userId: string, maxAutoDeleteItems: number | null) {
      await getTestPrisma().appSettings.upsert({
        where: { userId },
        create: { userId, maxAutoDeleteItems },
        update: { maxAutoDeleteItems },
      });
    }

    it("refuses a destructive run over the configured limit", async () => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      await withCeiling(user.id, 2);
      const radarr = await createTestRadarrInstance(user.id);

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: BASE_QUERY,
          mediaItemIds: ["m1", "m2", "m3"],
          actionType: "DELETE_RADARR",
          arrInstanceId: radarr.id,
        },
      });

      const body = await expectJson<{ error: string }>(response, 400);
      expect(body.error).toMatch(/3 item\(s\)/);
      expect(body.error).toMatch(/limit of 2/);
      // Nothing ran: the refusal is before the query, not a partial batch.
      expect(mockedExecuteQuery).not.toHaveBeenCalled();
      expect(mockedExecuteAction).not.toHaveBeenCalled();
    });

    it("refuses a batched run by its whole size on the first batch", async () => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      await withCeiling(user.id, 1000);
      const radarr = await createTestRadarrInstance(user.id);

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: BASE_QUERY,
          mediaItemIds: ["m1", "m2"],
          runId: "run-1",
          runUnits: 10_000,
          actionType: "DELETE_RADARR",
          arrInstanceId: radarr.id,
        },
      });

      const body = await expectJson<{ error: string }>(response, 400);
      expect(body.error).toMatch(/10000 item\(s\)/);
      expect(mockedExecuteAction).not.toHaveBeenCalled();
    });

    it("stops a run whose batches add up past the limit, even without runUnits", async () => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      await withCeiling(user.id, 1);
      const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "MOVIE" });
      const m1 = await createTestMediaItem(library.id, { type: "MOVIE", title: "First" });
      const m2 = await createTestMediaItem(library.id, { type: "MOVIE", title: "Second" });
      const radarr = await createTestRadarrInstance(user.id);
      mockedExecuteQuery.mockResolvedValue(queryResult([
        { id: m1.id, type: "MOVIE", title: "First", parentTitle: null },
        { id: m2.id, type: "MOVIE", title: "Second", parentTitle: null },
      ]));
      const batch = (id: string) => callRoute(POST, {
        method: "POST",
        body: { query: BASE_QUERY, mediaItemIds: [id], runId: "run-2", actionType: "DELETE_RADARR", arrInstanceId: radarr.id },
      });

      const first = await expectStreamResult<{ executed: number }>(await batch(m1.id));
      expect(first.result.executed).toBe(1);
      const second = await expectStreamResult<{ executed: number; stopped?: boolean; errors: string[] }>(await batch(m2.id));
      expect(second.result.executed).toBe(0);
      expect(second.result.stopped).toBe(true);
      expect(second.result.errors[0]).toMatch(/limit of 1/);
      expect(mockedExecuteAction).toHaveBeenCalledTimes(1);
    });

    it("counts an episode-view series delete once per show, not per episode", async () => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      await withCeiling(user.id, 1);
      const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "SERIES" });
      const ep1 = await createTestMediaItem(library.id, { type: "SERIES", title: "E1", parentTitle: "Show", seasonNumber: 1, episodeNumber: 1 });
      const ep2 = await createTestMediaItem(library.id, { type: "SERIES", title: "E2", parentTitle: "Show", seasonNumber: 1, episodeNumber: 2 });
      const sonarr = await createTestSonarrInstance(user.id);
      mockedExecuteQuery.mockResolvedValue(queryResult([
        { id: ep1.id, type: "SERIES", title: "E1", parentTitle: "Show" },
        { id: ep2.id, type: "SERIES", title: "E2", parentTitle: "Show" },
      ]));

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: { ...BASE_QUERY, includeEpisodes: true },
          mediaItemIds: [ep1.id, ep2.id],
          runUnits: 1,
          actionType: "DELETE_SONARR",
          arrInstanceId: sonarr.id,
        },
      });

      const { result: body } = await expectStreamResult<{ executed: number }>(response);
      expect(body.executed).toBe(1);
    });

    it("allows a run exactly at the limit", async () => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      await withCeiling(user.id, 1);
      const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "MOVIE" });
      const movie = await createTestMediaItem(library.id, { type: "MOVIE", title: "At Limit" });
      const radarr = await createTestRadarrInstance(user.id);

      mockedExecuteQuery.mockResolvedValue(
        queryResult([{ id: movie.id, type: "MOVIE", title: "At Limit", parentTitle: null }]),
      );

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: BASE_QUERY,
          mediaItemIds: [movie.id],
          actionType: "DELETE_RADARR",
          arrInstanceId: radarr.id,
        },
      });

      const { result: body } = await expectStreamResult<{ executed: number }>(response);
      expect(body.executed).toBe(1);
    });

    it("does not count a non-destructive action against the limit", async () => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      await withCeiling(user.id, 1);
      const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "MOVIE" });
      const a = await createTestMediaItem(library.id, { type: "MOVIE", title: "A" });
      const b = await createTestMediaItem(library.id, { type: "MOVIE", title: "B" });
      const radarr = await createTestRadarrInstance(user.id);

      mockedExecuteQuery.mockResolvedValue(
        queryResult([
          { id: a.id, type: "MOVIE", title: "A", parentTitle: null },
          { id: b.id, type: "MOVIE", title: "B", parentTitle: null },
        ]),
      );

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: BASE_QUERY,
          mediaItemIds: [a.id, b.id],
          actionType: "UNMONITOR_RADARR",
          arrInstanceId: radarr.id,
        },
      });

      const { result: body } = await expectStreamResult<{ executed: number }>(response);
      expect(body.executed).toBe(2);
    });

    it("is unlimited by default", async () => {
      // The default has to stay unlimited: this application exists to delete
      // media without supervision.
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const library = await createTestLibrary((await createTestServer(user.id)).id, { type: "MOVIE" });
      const movie = await createTestMediaItem(library.id, { type: "MOVIE", title: "Unlimited" });
      const radarr = await createTestRadarrInstance(user.id);

      mockedExecuteQuery.mockResolvedValue(
        queryResult([{ id: movie.id, type: "MOVIE", title: "Unlimited", parentTitle: null }]),
      );

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: BASE_QUERY,
          mediaItemIds: [movie.id],
          actionType: "DELETE_RADARR",
          arrInstanceId: radarr.id,
        },
      });

      const { result: body } = await expectStreamResult<{ executed: number }>(response);
      expect(body.executed).toBe(1);
    });
  });

  // MATCH-ALL SAFETY, third flavour: watch history. `watchedByUser` reads the
  // `WatchHistory` relation directly, so its negative forms compile to
  // `watchHistory: { none: … }` — trivially TRUE for every item while a
  // server's history is empty. A server sits in exactly that state on purpose
  // after a watch-history source switch, for as long as the newest-first
  // Tracearr walk takes to reach back.
  //
  // This route is the one that needs the guard MOST: a lifecycle rule set
  // schedules its action `actionDelayDays` out and shows it on the Pending page
  // first, whereas this executes immediately on whatever the query returned.
  // The same guard for Plex's per-provider ratings: a Plex movie whose details
  // no full sync has read since the ratings existed reads as unrated, so
  // "NOT IMDb Rating >= 6" would act on a well-rated film.
  describe("unread Plex ratings guard", () => {
    const imdbGroups = [
      {
        id: "g1",
        condition: "AND" as const,
        rules: [{ id: "r1", field: "imdbRating", operator: "greaterThanOrEqual", value: "6", negate: true, condition: "AND" as const }],
        groups: [],
      },
    ];

    async function setup() {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const server = await createTestServer(user.id, { name: "Plex Home" });
      const library = await createTestLibrary(server.id, { type: "MOVIE" });
      const movie = await createTestMediaItem(library.id, { type: "MOVIE", title: "Unread" });
      const radarr = await createTestRadarrInstance(user.id);
      const body = {
        query: { ...BASE_QUERY, serverIds: [server.id], groups: imdbGroups },
        mediaItemIds: [movie.id],
        actionType: "DELETE_RADARR",
        arrInstanceId: radarr.id,
      };
      return { movie, body };
    }

    it("returns 400 while a Plex movie's ratings have not been read, before running the query", async () => {
      const { body } = await setup();

      const response = await callRoute(POST, { method: "POST", body });

      const json = await expectJson<{ error: string }>(response, 400);
      expect(json.error).toMatch(/^The query uses Plex rating criteria but 1 Plex server\(s\) have items/);
      expect(json.error).toContain('"Plex Home" (1 movie(s))');
      expect(mockedExecuteQuery).not.toHaveBeenCalled();
      expect(mockedExecuteAction).not.toHaveBeenCalled();
    });

    it("proceeds once a full sync has read every Plex movie", async () => {
      const { movie, body } = await setup();
      await getTestPrisma().mediaItem.update({ where: { id: movie.id }, data: { serverUpdatedAt: new Date() } });
      mockedExecuteQuery.mockResolvedValue(
        queryResult([{ id: movie.id, type: "MOVIE", title: "Unread", parentTitle: null }]),
      );

      const response = await callRoute(POST, { method: "POST", body });

      const { result } = await expectStreamResult<{ executed: number }>(response);
      expect(result.executed).toBe(1);
    });
  });

  describe("unread cast and crew guard", () => {
    // "Not directed by <person>" would match every movie whose credits no
    // sync has read yet.
    const directorGroups = [
      {
        id: "g1",
        condition: "AND" as const,
        rules: [{
          id: "r1", field: "director", operator: "notEquals", value: "Alex Example",
          person: { keys: ["plex:a"] }, condition: "AND" as const,
        }],
        groups: [],
      },
    ];

    async function setup() {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const server = await createTestServer(user.id, { name: "Plex Home" });
      const library = await createTestLibrary(server.id, { type: "MOVIE" });
      const movie = await createTestMediaItem(library.id, { type: "MOVIE", title: "Unread" });
      const radarr = await createTestRadarrInstance(user.id);
      const body = {
        query: { ...BASE_QUERY, serverIds: [server.id], groups: directorGroups },
        mediaItemIds: [movie.id],
        actionType: "DELETE_RADARR",
        arrInstanceId: radarr.id,
      };
      return { movie, body };
    }

    it("returns 400 while a movie's credits have not been read, before running the query", async () => {
      const { body } = await setup();

      const response = await callRoute(POST, { method: "POST", body });

      const json = await expectJson<{ error: string }>(response, 400);
      expect(json.error).toMatch(/^The query uses cast and crew criteria but 1 server\(s\) have items/);
      expect(json.error).toContain('"Plex Home" (1 movie(s))');
      expect(mockedExecuteQuery).not.toHaveBeenCalled();
      expect(mockedExecuteAction).not.toHaveBeenCalled();
    });

    it("proceeds once a sync has read every movie's credits", async () => {
      const { movie, body } = await setup();
      await getTestPrisma().mediaItem.update({ where: { id: movie.id }, data: { creditsSyncedAt: new Date() } });
      mockedExecuteQuery.mockResolvedValue(
        queryResult([{ id: movie.id, type: "MOVIE", title: "Unread", parentTitle: null }]),
      );

      const response = await callRoute(POST, { method: "POST", body });

      const { result } = await expectStreamResult<{ executed: number }>(response);
      expect(result.executed).toBe(1);
    });
  });

  describe("incomplete watch history guard", () => {
    const watchedByUserGroups = [
      {
        id: "g1",
        condition: "AND" as const,
        rules: [
          {
            id: "r1",
            field: "watchedByUser",
            operator: "notEquals",
            value: "alice",
            condition: "AND" as const,
          },
        ],
        groups: [],
      },
    ];

    it("returns 400 while a targeted server is still importing its Tracearr archive", async () => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const server = await createTestServer(user.id, {
        tracearrServerId: "trc-server-uuid",
        tracearrBackfillComplete: false,
      });
      const radarr = await createTestRadarrInstance(user.id);

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: { ...BASE_QUERY, serverIds: [server.id], groups: watchedByUserGroups },
          mediaItemIds: ["m1"],
          actionType: "DELETE_RADARR",
          arrInstanceId: radarr.id,
        },
      });

      const body = await expectJson<{ error: string }>(response, 400);
      expect(body.error).toMatch(/^The query uses play-activity criteria but 1 server\(s\) have no established play history yet/);
      // The refusal names the server and which fault applies (wait for the import).
      expect(body.error).toContain('"Test Server" (its Tracearr history import has not finished walking back through the archive)');
      // The query must not even run: executing it would produce the vacuous
      // whole-library match set this guard exists to keep out of an action.
      expect(mockedExecuteQuery).not.toHaveBeenCalled();
      expect(mockedExecuteAction).not.toHaveBeenCalled();
    });

    it("returns 400 after an unlink, when the mapping is gone but the rows are too", async () => {
      // The direction a `tracearrServerId != null` check misses: unlinking nulls
      // that column AND wipes the rows, so the server is at its emptiest exactly
      // when it stops looking Tracearr-mapped. Caught by the positive marker
      // instead — the wipe withdrew it, so the history is not established.
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const server = await createTestServer(user.id, {
        tracearrServerId: null,
        watchHistorySyncedAt: null,
      });
      const radarr = await createTestRadarrInstance(user.id);

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: { ...BASE_QUERY, serverIds: [server.id], groups: watchedByUserGroups },
          mediaItemIds: ["m1"],
          actionType: "DELETE_RADARR",
          arrInstanceId: radarr.id,
        },
      });

      const body = await expectJson<{ error: string }>(response, 400);
      // The other fault: nothing to wait for, a sync has to re-establish it.
      expect(body.error).toContain('"Test Server" (no sync has established what was played there');
      expect(mockedExecuteQuery).not.toHaveBeenCalled();
      expect(mockedExecuteAction).not.toHaveBeenCalled();
    });

    it("proceeds when the targeted server's history is complete", async () => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const server = await createTestServer(user.id, {
        tracearrServerId: "trc-server-uuid",
        tracearrBackfillComplete: true,
      });
      const library = await createTestLibrary(server.id, { type: "MOVIE" });
      const movie = await createTestMediaItem(library.id, { type: "MOVIE", title: "Watched Movie" });
      // A server flagged complete must actually HOLD plays: "complete with zero
      // rows" is a contradiction the guard refuses independently of the flag,
      // because a restore or a purge can empty the table while leaving the flag
      // standing.
      await getTestPrisma().watchHistory.create({
        data: {
          mediaItemId: movie.id,
          mediaServerId: server.id,
          serverUsername: "alice",
          source: "TRACEARR",
          sourceEventId: "chain-1",
          watched: true,
        },
      });
      const radarr = await createTestRadarrInstance(user.id);

      mockedExecuteQuery.mockResolvedValue(
        queryResult([{ id: movie.id, type: "MOVIE", title: "Watched Movie", parentTitle: null }]),
      );

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: { ...BASE_QUERY, serverIds: [server.id], groups: watchedByUserGroups },
          mediaItemIds: [movie.id],
          actionType: "DELETE_RADARR",
          arrInstanceId: radarr.id,
        },
      });

      const { result: body } = await expectStreamResult<{ executed: number }>(response);
      expect(body.executed).toBe(1);
    });

    it("ignores an importing server the query does not target", async () => {
      // Scoping matters as much as the guard does: without it, one unrelated
      // server part-way through its import would block every watchedByUser
      // query on the install.
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const importing = await createTestServer(user.id, {
        name: "Importing",
        tracearrServerId: "trc-other",
        tracearrBackfillComplete: false,
      });
      const native = await createTestServer(user.id, { name: "Native" });
      const library = await createTestLibrary(native.id, { type: "MOVIE" });
      const movie = await createTestMediaItem(library.id, { type: "MOVIE", title: "Native Movie" });
      const radarr = await createTestRadarrInstance(user.id);

      mockedExecuteQuery.mockResolvedValue(
        queryResult([{ id: movie.id, type: "MOVIE", title: "Native Movie", parentTitle: null }]),
      );

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: { ...BASE_QUERY, serverIds: [native.id], groups: watchedByUserGroups },
          mediaItemIds: [movie.id],
          actionType: "DELETE_RADARR",
          arrInstanceId: radarr.id,
        },
      });

      const { result: body } = await expectStreamResult<{ executed: number }>(response);
      expect(body.executed).toBe(1);

      // The same query aimed at the importing server is refused.
      const refused = await callRoute(POST, {
        method: "POST",
        body: {
          query: { ...BASE_QUERY, serverIds: [importing.id], groups: watchedByUserGroups },
          mediaItemIds: [movie.id],
          actionType: "DELETE_RADARR",
          arrInstanceId: radarr.id,
        },
      });
      const refusal = await expectJson<{ error: string }>(refused, 400);
      expect(refusal.error).toContain('"Importing" (its Tracearr history import');
      expect(mockedExecuteAction).toHaveBeenCalledTimes(1);
    });

    it("refuses an unscoped query while ANY server is still importing", async () => {
      // An empty `serverIds` means "every server", so an importing server is in
      // scope even though it is not named.
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      await createTestServer(user.id, {
        tracearrServerId: "trc-other",
        tracearrBackfillComplete: false,
      });
      const radarr = await createTestRadarrInstance(user.id);

      const response = await callRoute(POST, {
        method: "POST",
        body: {
          query: { ...BASE_QUERY, serverIds: [], groups: watchedByUserGroups },
          mediaItemIds: ["m1"],
          actionType: "DELETE_RADARR",
          arrInstanceId: radarr.id,
        },
      });

      const body = await expectJson<{ error: string }>(response, 400);
      expect(body.error).toContain('"Test Server" (its Tracearr history import has not finished');
      expect(mockedExecuteQuery).not.toHaveBeenCalled();
      expect(mockedExecuteAction).not.toHaveBeenCalled();
    });
  });
});
