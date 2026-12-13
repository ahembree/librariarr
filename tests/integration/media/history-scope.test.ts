import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import {
  cleanDatabase,
  disconnectTestDb,
  getTestPrisma,
} from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import {
  callRoute,
  expectJson,
  createTestUser,
  createTestServer,
  createTestLibrary,
  createTestMediaItem,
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

import { GET } from "@/app/api/media/history/route";
import { appCache } from "@/lib/cache/memory-cache";

type HistoryResponse = {
  items: Array<{ id: string; mediaItem: { id: string; title: string } }>;
  pagination: { totalCount: number };
  scopeLabel: string | null;
};

async function get(searchParams: Record<string, string> = {}) {
  return expectJson<HistoryResponse>(
    await callRoute(GET, { url: "/api/media/history", searchParams }),
  );
}

function titles(body: HistoryResponse) {
  return body.items.map((i) => i.mediaItem.title).sort();
}

describe("GET /api/media/history — item and series scope (View All)", () => {
  let userId: string;
  let serverA: string;
  let serverB: string;
  let movieLib: string;
  let tvLibA: string;
  let tvLibB: string;

  function play(mediaItemId: string, mediaServerId: string, serverUsername = "alice") {
    return getTestPrisma().watchHistory.create({
      data: { mediaItemId, mediaServerId, serverUsername, watchedAt: new Date("2024-06-01T00:00:00Z") },
    });
  }

  function episode(
    libraryId: string,
    title: string,
    seasonNumber: number | null,
    episodeNumber: number,
    show = { parentTitle: "Show 1", seriesKey: "tvdb:1" },
  ) {
    return createTestMediaItem(libraryId, { type: "SERIES", title, seasonNumber, episodeNumber, ...show });
  }

  beforeEach(async () => {
    appCache.clear();
    await cleanDatabase();
    clearMockSession();
    userId = (await createTestUser()).id;
    setMockSession({ userId, isLoggedIn: true });
    serverA = (await createTestServer(userId, { name: "Alpha" })).id;
    serverB = (await createTestServer(userId, { name: "Beta" })).id;
    movieLib = (await createTestLibrary(serverA, { type: "MOVIE" })).id;
    tvLibA = (await createTestLibrary(serverA, { type: "SERIES" })).id;
    tvLibB = (await createTestLibrary(serverB, { type: "SERIES" })).id;
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  it("narrows to one item and names it", async () => {
    const a = await createTestMediaItem(movieLib, { title: "Movie 1" });
    const b = await createTestMediaItem(movieLib, { title: "Movie 2" });
    await play(a.id, serverA, "alice");
    await play(a.id, serverA, "bob");
    await play(b.id, serverA);

    const body = await get({ mediaItemId: a.id });
    expect(titles(body)).toEqual(["Movie 1", "Movie 1"]);
    expect(body.pagination.totalCount).toBe(2);
    expect(body.scopeLabel).toBe("Movie 1");

    // No scope: every play, and no label.
    const all = await get();
    expect(all.pagination.totalCount).toBe(3);
    expect(all.scopeLabel).toBeNull();
  });

  it("names an episode item by show and code", async () => {
    const e = await episode(tvLibA, "Pilot", 1, 1);
    await play(e.id, serverA);
    expect((await get({ mediaItemId: e.id })).scopeLabel).toBe("Show 1 S01E01");
  });

  it("narrows to a show across servers, keeping a same-titled show out", async () => {
    const a1 = await episode(tvLibA, "Episode A1", 1, 1);
    const b2 = await episode(tvLibB, "Episode B2", 2, 1);
    const other = await episode(tvLibA, "Other", 1, 1, { parentTitle: "Show 1", seriesKey: "tvdb:2" });
    await play(a1.id, serverA);
    await play(b2.id, serverB);
    await play(other.id, serverA);

    const body = await get({ seriesKey: "tvdb:1" });
    expect(titles(body)).toEqual(["Episode A1", "Episode B2"]);
    expect(body.scopeLabel).toBe("Show 1");

    // With serverId too, only that server's plays.
    expect(titles(await get({ seriesKey: "tvdb:1", serverId: serverB }))).toEqual(["Episode B2"]);
  });

  it("narrows to a season and to one episode", async () => {
    const s1e1 = await episode(tvLibA, "S1E1", 1, 1);
    const s1e2 = await episode(tvLibA, "S1E2", 1, 2);
    const s2e1 = await episode(tvLibA, "S2E1", 2, 1);
    for (const e of [s1e1, s1e2, s2e1]) await play(e.id, serverA);

    const season = await get({ seriesKey: "tvdb:1", seasonNumber: "1" });
    expect(titles(season)).toEqual(["S1E1", "S1E2"]);
    expect(season.scopeLabel).toBe("Show 1 · Season 1");

    const ep = await get({ seriesKey: "tvdb:1", seasonNumber: "1", episodeNumber: "2" });
    expect(titles(ep)).toEqual(["S1E2"]);
    expect(ep.scopeLabel).toBe("Show 1 S01E02");
  });

  it("scopes an episode given without a season to the episode with no season", async () => {
    const unnumbered = await episode(tvLibA, "Unnumbered", null, 5);
    const s1e5 = await episode(tvLibA, "S1E5", 1, 5);
    await play(unnumbered.id, serverA);
    await play(s1e5.id, serverA);

    const body = await get({ seriesKey: "tvdb:1", episodeNumber: "5" });
    expect(titles(body)).toEqual(["Unnumbered"]);
    expect(body.scopeLabel).toBe("Show 1 E05");
  });

  it("lists a show's plays on every sort, newest first by default", async () => {
    const e1 = await episode(tvLibA, "Older", 1, 1);
    const e2 = await episode(tvLibA, "Newer", 1, 2);
    const other = await createTestMediaItem(movieLib, { title: "Movie 1" });
    await getTestPrisma().watchHistory.create({
      data: { mediaItemId: e1.id, mediaServerId: serverA, serverUsername: "alice", watchedAt: new Date("2024-01-01T00:00:00Z") },
    });
    await getTestPrisma().watchHistory.create({
      data: { mediaItemId: e2.id, mediaServerId: serverA, serverUsername: "bob", watchedAt: new Date("2024-02-01T00:00:00Z") },
    });
    await getTestPrisma().watchHistory.create({
      data: { mediaItemId: e2.id, mediaServerId: serverA, serverUsername: "carol", watchedAt: null },
    });
    await play(other.id, serverA);

    const newest = await get({ seriesKey: "tvdb:1" });
    expect(newest.items.map((i) => i.mediaItem.title)).toEqual(["Newer", "Older", "Newer"]);
    expect(newest.pagination.totalCount).toBe(3);

    const byUser = await get({ seriesKey: "tvdb:1", sortBy: "serverUsername", sortOrder: "desc" });
    expect(byUser.items.map((i) => i.mediaItem.title)).toEqual(["Newer", "Newer", "Older"]);
  });

  it("names nothing for a show with no episodes", async () => {
    const body = await get({ seriesKey: "tvdb:404" });
    expect(body.items).toEqual([]);
    expect(body.scopeLabel).toBeNull();
  });

  it("takes unnumbered episodes into Specials (season 0)", async () => {
    const special = await episode(tvLibA, "Special", 0, 1);
    const loose = await episode(tvLibA, "Loose", null, 5);
    const regular = await episode(tvLibA, "Regular", 1, 1);
    for (const e of [special, loose, regular]) await play(e.id, serverA);

    const body = await get({ seriesKey: "tvdb:1", seasonNumber: "0" });
    expect(titles(body)).toEqual(["Loose", "Special"]);
    expect(body.scopeLabel).toBe("Show 1 · Specials");
  });

  it("accepts the legacy parentTitle, case- and space-insensitively", async () => {
    const e = await episode(tvLibA, "Episode", 1, 1);
    await play(e.id, serverA);
    const body = await get({ parentTitle: "  show 1 " });
    expect(titles(body)).toEqual(["Episode"]);
    expect(body.scopeLabel).toBe("Show 1");
  });

  it("labels a legacy parentTitle scope with the stored title, trimmed", async () => {
    const e = await episode(tvLibA, "Episode", 1, 1, { parentTitle: " Show 2  ", seriesKey: "tvdb:3" });
    await play(e.id, serverA);
    const body = await get({ parentTitle: "show 2" });
    expect(titles(body)).toEqual(["Episode"]);
    expect(body.scopeLabel).toBe("Show 2");
  });

  it("names nothing and lists nothing for another owner's item", async () => {
    const otherUser = await createTestUser({ username: "bob", email: "bob@example.com" });
    const otherServer = (await createTestServer(otherUser.id, { name: "Gamma" })).id;
    const otherLib = (await createTestLibrary(otherServer, { type: "MOVIE" })).id;
    const item = await createTestMediaItem(otherLib, { title: "Movie 3" });
    await play(item.id, otherServer);

    const body = await get({ mediaItemId: item.id });
    expect(body.items).toEqual([]);
    expect(body.scopeLabel).toBeNull();
  });

  it("refuses a non-integer or out-of-range season or episode", async () => {
    const cases: Array<Record<string, string>> = [
      { seriesKey: "tvdb:1", seasonNumber: "x" },
      { seriesKey: "tvdb:1", episodeNumber: "1.5" },
      { seriesKey: "tvdb:1", seasonNumber: "99999999999" },
    ];
    for (const params of cases) {
      const res = await callRoute(GET, { url: "/api/media/history", searchParams: params });
      expect(res.status).toBe(400);
    }
  });
});
