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
  createTestRuleSet,
  createTestRuleMatch,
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

import { GET } from "@/app/api/lifecycle/rules/[id]/members/route";

interface MembersBody {
  type: string;
  members: Array<{
    id: string;
    title: string;
    albumTitle: string | null;
    seasonNumber: number | null;
    episodeNumber: number | null;
    fileSize: string | null;
  }>;
  missing: number;
}

async function seedSeriesMatch() {
  const user = await createTestUser();
  const server = await createTestServer(user.id);
  const library = await createTestLibrary(server.id, { type: "SERIES" });
  const show = { type: "SERIES" as const, parentTitle: "Show 1", seriesKey: "tvdb:1" };
  const e3 = await createTestMediaItem(library.id, { ...show, title: "Episode 3", seasonNumber: 2, episodeNumber: 1, fileSize: BigInt(300) });
  const e1 = await createTestMediaItem(library.id, { ...show, title: "Episode 1", seasonNumber: 1, episodeNumber: 1, fileSize: BigInt(100) });
  const e2 = await createTestMediaItem(library.id, { ...show, title: "Episode 2", seasonNumber: 1, episodeNumber: 2 });
  const ruleSet = await createTestRuleSet(user.id, { type: "SERIES" });
  await createTestRuleMatch(ruleSet.id, e1.id, {
    id: e1.id,
    title: "Show 1",
    parentTitle: null,
    memberIds: [e3.id, e1.id, e2.id],
  });
  return { user, library, ruleSet, e1, e2, e3 };
}

describe("GET /api/lifecycle/rules/[id]/members", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  it("returns 401 without auth", async () => {
    const response = await callRouteWithParams(GET, { id: "x" }, {
      url: "/api/lifecycle/rules/x/members?mediaItemId=y",
    });
    await expectJson(response, 401);
  });

  it("returns 400 without mediaItemId", async () => {
    const { user, ruleSet } = await seedSeriesMatch();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const response = await callRouteWithParams(GET, { id: ruleSet.id }, {
      url: `/api/lifecycle/rules/${ruleSet.id}/members`,
    });
    await expectJson(response, 400);
  });

  it("lists the match's members in season and episode order", async () => {
    const { user, ruleSet, e1, e2, e3 } = await seedSeriesMatch();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const response = await callRouteWithParams(GET, { id: ruleSet.id }, {
      url: `/api/lifecycle/rules/${ruleSet.id}/members?mediaItemId=${e1.id}`,
    });
    const body = await expectJson<MembersBody>(response, 200);
    expect(body.type).toBe("SERIES");
    expect(body.members.map((m) => m.id)).toEqual([e1.id, e2.id, e3.id]);
    expect(body.members[0]).toMatchObject({ title: "Episode 1", seasonNumber: 1, episodeNumber: 1, fileSize: "100" });
    expect(body.missing).toBe(0);
  });

  it("counts members deleted since detection as missing", async () => {
    const { user, ruleSet, e1, e3 } = await seedSeriesMatch();
    await getTestPrisma().mediaItem.delete({ where: { id: e3.id } });
    setMockSession({ isLoggedIn: true, userId: user.id });
    const response = await callRouteWithParams(GET, { id: ruleSet.id }, {
      url: `/api/lifecycle/rules/${ruleSet.id}/members?mediaItemId=${e1.id}`,
    });
    const body = await expectJson<MembersBody>(response, 200);
    expect(body.members).toHaveLength(2);
    expect(body.missing).toBe(1);
  });

  it("returns an empty list for a match without member ids", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    const library = await createTestLibrary(server.id, { type: "MOVIE" });
    const movie = await createTestMediaItem(library.id, { type: "MOVIE", title: "Movie 1" });
    const ruleSet = await createTestRuleSet(user.id, { type: "MOVIE" });
    await createTestRuleMatch(ruleSet.id, movie.id, { id: movie.id, title: "Movie 1" });
    setMockSession({ isLoggedIn: true, userId: user.id });
    const response = await callRouteWithParams(GET, { id: ruleSet.id }, {
      url: `/api/lifecycle/rules/${ruleSet.id}/members?mediaItemId=${movie.id}`,
    });
    const body = await expectJson<MembersBody>(response, 200);
    expect(body.members).toEqual([]);
    expect(body.missing).toBe(0);
  });

  it("returns 404 for an unknown rule set or an item it did not match", async () => {
    const { user, ruleSet, e2 } = await seedSeriesMatch();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const unknown = await callRouteWithParams(GET, { id: "missing" }, {
      url: `/api/lifecycle/rules/missing/members?mediaItemId=${e2.id}`,
    });
    await expectJson(unknown, 404);
    const unmatched = await callRouteWithParams(GET, { id: ruleSet.id }, {
      url: `/api/lifecycle/rules/${ruleSet.id}/members?mediaItemId=${e2.id}`,
    });
    await expectJson(unmatched, 404);
  });
});
