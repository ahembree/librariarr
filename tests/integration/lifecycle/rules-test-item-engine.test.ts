import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import {
  callRoute,
  expectJson,
  createTestUser,
  createTestServer,
  createTestLibrary,
  createTestMediaItem,
  createTestPersonSource,
  createTestCredit,
  createTestSeriesCredit,
  createTestSeerrInstance,
  createTestExternalId,
} from "../../setup/test-helpers";

/**
 * "Test Media" against the REAL rule engine.
 *
 * `rules-test-item.test.ts` mocks the engine, which is why the route could load
 * an item without its watch history — and answer every `watchedByUser` rule the
 * opposite way to detection — with every test passing. These run the evaluator.
 */

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Only the walk of Seerr itself is replaced; the instance check stays real.
const seerrData = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("@/lib/lifecycle/fetch-seerr-metadata", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/fetch-seerr-metadata")>()),
  fetchSeerrMetadataForPreview: vi.fn(async () => seerrData.current),
}));

import { POST } from "@/app/api/lifecycle/rules/test-item/route";

function group(field: string, operator: string, value: unknown) {
  return [
    {
      id: "g1",
      condition: "AND",
      rules: [{ id: "r1", field, operator, value, condition: "AND" }],
      groups: [],
    },
  ];
}

async function testItem(body: Record<string, unknown>): Promise<boolean> {
  const response = await callRoute(POST, {
    url: "/api/lifecycle/rules/test-item",
    method: "POST",
    body,
  });
  const result = await expectJson<{ matches: boolean }>(response, 200);
  return result.matches;
}

describe("POST /api/lifecycle/rules/test-item — real engine", () => {
  const prisma = getTestPrisma();

  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  it("answers watchedByUser from the item's completed plays", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    const library = await createTestLibrary(server.id, { type: "MOVIE" });
    const movie = await createTestMediaItem(library.id, { title: "Watched Film", type: "MOVIE" });
    await prisma.watchHistory.create({
      data: {
        mediaItemId: movie.id,
        mediaServerId: server.id,
        serverUsername: "alice",
        watchedAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    setMockSession({ isLoggedIn: true, userId: user.id });

    const base = { type: "MOVIE", mediaItemId: movie.id, serverIds: [server.id] };
    expect(await testItem({ ...base, rules: group("watchedByUser", "equals", "alice") })).toBe(true);
    expect(await testItem({ ...base, rules: group("watchedByUser", "notEquals", "alice") })).toBe(false);
  });

  it("ignores a partial Tracearr play, as detection does", async () => {
    const user = await createTestUser();
    // A Tracearr-mapped server whose archive walk has finished.
    const server = await createTestServer(user.id, {
      tracearrServerId: "5b0d7f8e-2c41-4f0a-9d3e-7a1c6b2e9f40",
      tracearrBackfillComplete: true,
    });
    const library = await createTestLibrary(server.id, { type: "MOVIE" });
    const movie = await createTestMediaItem(library.id, { title: "Sampled Film", type: "MOVIE" });
    await prisma.watchHistory.createMany({
      data: [
        {
          // bob sampled 4% and stopped.
          mediaItemId: movie.id,
          mediaServerId: server.id,
          serverUsername: "bob",
          watchedAt: new Date("2026-01-01T00:00:00Z"),
          source: "TRACEARR",
          sourceEventId: "0f6c2a51-8e3b-4d7a-b9c2-1e5f4a3d2c10",
          watched: false,
          percentComplete: 4,
        },
        {
          // carol finished it — the control that the rule answers at all.
          mediaItemId: movie.id,
          mediaServerId: server.id,
          serverUsername: "carol",
          watchedAt: new Date("2026-01-02T00:00:00Z"),
          source: "TRACEARR",
          sourceEventId: "9a2e7c13-4b6d-4f81-a0e5-3c8b7d6f5e21",
          watched: true,
          percentComplete: 98,
        },
      ],
    });
    setMockSession({ isLoggedIn: true, userId: user.id });

    const base = { type: "MOVIE", mediaItemId: movie.id, serverIds: [server.id] };
    expect(await testItem({ ...base, rules: group("watchedByUser", "equals", "bob") })).toBe(false);
    expect(await testItem({ ...base, rules: group("watchedByUser", "notEquals", "bob") })).toBe(true);
    expect(await testItem({ ...base, rules: group("watchedByUser", "equals", "carol") })).toBe(true);
  });

  it("aggregates watchedByUser across a show's episodes in series scope", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    const library = await createTestLibrary(server.id, { type: "SERIES" });
    const pilot = await createTestMediaItem(library.id, {
      title: "Pilot",
      parentTitle: "Show",
      type: "SERIES",
      seasonNumber: 1,
      episodeNumber: 1,
    });
    const second = await createTestMediaItem(library.id, {
      title: "Second",
      parentTitle: "Show",
      type: "SERIES",
      seasonNumber: 1,
      episodeNumber: 2,
    });
    await prisma.watchHistory.create({
      data: {
        mediaItemId: second.id,
        mediaServerId: server.id,
        serverUsername: "alice",
        watchedAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    setMockSession({ isLoggedIn: true, userId: user.id });

    expect(
      await testItem({
        type: "SERIES",
        seriesScope: true,
        mediaItemId: pilot.id,
        serverIds: [server.id],
        rules: group("watchedByUser", "equals", "alice"),
      }),
    ).toBe(true);
  });

  it("keeps two different shows that share a title apart in series scope", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    const library = await createTestLibrary(server.id, { type: "SERIES" });
    // The Office (UK) and The Office (US): one title, two TVDB identities.
    await createTestMediaItem(library.id, {
      title: "Pilot",
      parentTitle: "The Office",
      type: "SERIES",
      seriesKey: "tvdb:78107",
      playCount: 5,
      seasonNumber: 1,
      episodeNumber: 1,
    });
    const unwatched = await createTestMediaItem(library.id, {
      title: "Pilot",
      parentTitle: "The Office",
      type: "SERIES",
      seriesKey: "tvdb:73244",
      playCount: 0,
      seasonNumber: 1,
      episodeNumber: 1,
    });
    setMockSession({ isLoggedIn: true, userId: user.id });

    // Grouped by title, the other show's five plays made this one look watched.
    expect(
      await testItem({
        type: "SERIES",
        seriesScope: true,
        mediaItemId: unwatched.id,
        serverIds: [server.id],
        rules: group("playCount", "equals", 0),
      }),
    ).toBe(true);
  });

  // "Artist / Series" names the show or the artist, so a group answers it with
  // its own name — as detection evaluates it. Read as NULL it matched nothing
  // with equals and everything with Not Equals.
  it("answers Artist / Series with the group's name in series and artist scope", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    const shows = await createTestLibrary(server.id, { type: "SERIES" });
    const episode = await createTestMediaItem(shows.id, {
      title: "Pilot", parentTitle: "Alpha Show", type: "SERIES", seasonNumber: 1, episodeNumber: 1,
    });
    const music = await createTestLibrary(server.id, { type: "MUSIC" });
    const track = await createTestMediaItem(music.id, {
      title: "Opening", parentTitle: "Alpha Band", type: "MUSIC", albumTitle: "First",
    });
    setMockSession({ isLoggedIn: true, userId: user.id });

    const show = { type: "SERIES", seriesScope: true, mediaItemId: episode.id, serverIds: [server.id] };
    expect(await testItem({ ...show, rules: group("parentTitle", "equals", "Alpha Show") })).toBe(true);
    expect(await testItem({ ...show, rules: group("parentTitle", "notEquals", "Alpha Show") })).toBe(false);

    const artist = { type: "MUSIC", seriesScope: true, mediaItemId: track.id, serverIds: [server.id] };
    expect(await testItem({ ...artist, rules: group("parentTitle", "equals", "Alpha Band") })).toBe(true);
    expect(await testItem({ ...artist, rules: group("parentTitle", "notEquals", "Alpha Band") })).toBe(false);
  });
});

describe("POST /api/lifecycle/rules/test-item — the requester's share of a show", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
  });

  it("measures the whole show against its own requester, series scope on or off", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    await createTestSeerrInstance(user.id);
    const server = await createTestServer(user.id);
    await getTestPrisma().mediaServer.update({ where: { id: server.id }, data: { watchHistorySyncedAt: new Date() } });
    const library = await createTestLibrary(server.id, { type: "SERIES" });
    const ids: string[] = [];
    for (let e = 1; e <= 4; e++) {
      const ep = await createTestMediaItem(library.id, {
        title: `E${e}`, parentTitle: "Show", seriesKey: "tvdb:1", type: "SERIES", seasonNumber: 1, episodeNumber: e,
      });
      await createTestExternalId(ep.id, "TVDB", "1");
      // alice, the requester, watched three; bob all four.
      await getTestPrisma().watchHistory.createMany({
        data: (e <= 3 ? ["Alice", "bob"] : ["bob"]).map((serverUsername) => ({
          mediaItemId: ep.id, mediaServerId: server.id, serverUsername, watchedAt: new Date(),
        })),
      });
      ids.push(ep.id);
    }
    seerrData.current = {
      "TVDB:1": {
        requested: true, requestCount: 1, requestDate: null, requestedBy: ["alice"],
        requesters: [{ name: "alice", accounts: [{ kind: "plex", name: "alice" }] }], approvalDate: null, declineDate: null,
      },
    };

    for (const seriesScope of [true, false]) {
      // The fourth episode, which alice has not watched: the value is the show's.
      const base = { type: "SERIES", seriesScope, serverIds: [server.id], mediaItemId: ids[3] };
      expect(await testItem({ ...base, rules: group("seerrRequesterEpisodePercentage", "equals", 75) })).toBe(true);
      expect(await testItem({ ...base, rules: group("seerrRequesterEpisodePercentage", "equals", 100) })).toBe(false);
    }
  });
});

describe("POST /api/lifecycle/rules/test-item — season and episode criteria", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
  });

  async function seedShow() {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    const library = await createTestLibrary(server.id, { type: "SERIES" });
    const eps: Record<number, string> = {};
    for (let s = 1; s <= 3; s++) {
      const ep = await createTestMediaItem(library.id, {
        title: `S${s}E1`, parentTitle: "Show", type: "SERIES", seasonNumber: s, episodeNumber: 1, playCount: 1,
      });
      eps[s] = ep.id;
    }
    setMockSession({ isLoggedIn: true, userId: user.id });
    return { serverId: server.id, eps };
  }

  it("measures an episode's season against the show's newest season", async () => {
    const { serverId, eps } = await seedShow();
    const base = { type: "SERIES", seriesScope: false, serverIds: [serverId] };
    const rules = group("seasonsBehindLatest", "greaterThanOrEqual", 2);
    expect(await testItem({ ...base, mediaItemId: eps[1], rules })).toBe(true);
    expect(await testItem({ ...base, mediaItemId: eps[2], rules })).toBe(false);
  });

  it("judges the episode, not the show, when a series aggregate is in the rule", async () => {
    const { serverId, eps } = await seedShow();
    const rules = [{
      id: "g1",
      condition: "AND",
      rules: [
        { id: "r1", field: "watchedEpisodePercentage", operator: "greaterThan", value: 50, condition: "AND" },
        { id: "r2", field: "seasonNumber", operator: "equals", value: 3, condition: "AND" },
      ],
      groups: [],
    }];
    const base = { type: "SERIES", seriesScope: false, serverIds: [serverId], rules };
    expect(await testItem({ ...base, mediaItemId: eps[3] })).toBe(true);
    expect(await testItem({ ...base, mediaItemId: eps[1] })).toBe(false);
  });

  it("refuses them in series scope", async () => {
    const { serverId, eps } = await seedShow();
    const response = await callRoute(POST, {
      url: "/api/lifecycle/rules/test-item",
      method: "POST",
      body: {
        type: "SERIES", seriesScope: true, serverIds: [serverId], mediaItemId: eps[1],
        rules: group("seasonNumber", "equals", 1),
      },
    });
    expect((await expectJson<{ error: string }>(response, 400)).error).toMatch(
      /per-episode criteria \(Season Number\) with "Match against entire series" on.*turn series scope off/,
    );
  });

  it("refuses them with series scope off under an action on the whole series", async () => {
    const { serverId, eps } = await seedShow();
    const response = await callRoute(POST, {
      url: "/api/lifecycle/rules/test-item",
      method: "POST",
      body: {
        type: "SERIES", seriesScope: false, serverIds: [serverId], mediaItemId: eps[1],
        rules: group("seasonsBehindLatest", "greaterThanOrEqual", 2),
        actionEnabled: true, actionType: "MONITOR_DELETE_FILES_SONARR", addArrTags: [], removeArrTags: [], searchAfterAction: false,
      },
    });
    expect((await expectJson<{ error: string }>(response, 400)).error).toMatch(
      /"Monitor & Delete Files"\) acts on the whole show but follows per-episode criteria \(Seasons Behind Latest\)/,
    );
  });

  describe("the people criteria", () => {
    const personGroup = (field: string, operator: string, keys: string[]) => [
      {
        id: "g1",
        condition: "AND",
        rules: [{ id: "r1", field, operator, value: "Alex Example", person: { keys }, condition: "AND" }],
        groups: [],
      },
    ];

    it("answers Cast and Director from the movie's own credits, by person and not by name", async () => {
      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });
      const server = await createTestServer(user.id);
      const library = await createTestLibrary(server.id, { type: "MOVIE" });
      const movie = await createTestMediaItem(library.id, { title: "Movie 1", type: "MOVIE" });
      const alex = await createTestPersonSource("Alex Example", { key: "plex:alex" });
      // Somebody else with the same name, credited elsewhere.
      const namesake = await createTestPersonSource("Alex Example", { key: "plex:namesake" });
      await createTestCredit(movie.id, alex, { kind: "DIRECTOR" });
      const other = await createTestMediaItem(library.id, { title: "Movie 2", type: "MOVIE" });
      await createTestCredit(other.id, namesake, { kind: "DIRECTOR" });

      const base = { type: "MOVIE", mediaItemId: movie.id, serverIds: [server.id] };
      expect(await testItem({ ...base, rules: personGroup("director", "equals", ["plex:alex"]) })).toBe(true);
      expect(await testItem({ ...base, rules: personGroup("director", "equals", ["plex:namesake"]) })).toBe(false);
      expect(await testItem({ ...base, rules: personGroup("actor", "equals", ["plex:alex"]) })).toBe(false);
      expect(await testItem({ ...base, rules: personGroup("director", "notEquals", ["plex:alex"]) })).toBe(false);
      // A person the library does not have: no answer either way.
      expect(await testItem({ ...base, rules: personGroup("director", "notEquals", ["plex:gone"]) })).toBe(false);
    });

    it("answers Series Cast for the whole show at series scope, whichever episode is tested", async () => {
      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });
      const server = await createTestServer(user.id);
      const library = await createTestLibrary(server.id, { type: "SERIES" });
      const episodes = [];
      for (const n of [1, 2]) {
        const ep = await createTestMediaItem(library.id, {
          type: "SERIES", title: `Episode ${n}`, parentTitle: "Show 1", seriesKey: "tvdb:1", seasonNumber: 1, episodeNumber: n,
        });
        await getTestPrisma().mediaItem.update({ where: { id: ep.id }, data: { grandparentRatingKey: "show-1", creditsSyncedAt: new Date() } });
        episodes.push(ep);
      }
      const alex = await createTestPersonSource("Alex Example", { key: "plex:alex" });
      await createTestSeriesCredit(library.id, { showRatingKey: "show-1", seriesKey: "tvdb:1" }, alex);

      for (const episode of episodes) {
        const base = { type: "SERIES", seriesScope: true, mediaItemId: episode.id, serverIds: [server.id] };
        expect(await testItem({ ...base, rules: personGroup("seriesCast", "equals", ["plex:alex"]) })).toBe(true);
        expect(await testItem({ ...base, rules: personGroup("seriesCast", "notEquals", ["plex:alex"]) })).toBe(false);
      }
      // With the scope off, each episode reads its show's cast too.
      expect(await testItem({
        type: "SERIES", seriesScope: false, mediaItemId: episodes[1].id, serverIds: [server.id],
        rules: personGroup("seriesCast", "equals", ["plex:alex"]),
      })).toBe(true);
    });

    it("refuses while the movie's credits have not been read by a sync", async () => {
      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });
      const server = await createTestServer(user.id, { name: "Main" });
      const library = await createTestLibrary(server.id, { type: "MOVIE" });
      const movie = await createTestMediaItem(library.id, { title: "Unread", type: "MOVIE" });

      const response = await callRoute(POST, {
        url: "/api/lifecycle/rules/test-item",
        method: "POST",
        body: { type: "MOVIE", mediaItemId: movie.id, serverIds: [server.id], rules: personGroup("actor", "notEquals", ["plex:alex"]) },
      });
      const body = await expectJson<{ error: string }>(response, 400);
      expect(body.error).toContain("Rules read cast and crew but 1 server(s) have items whose cast and crew a full sync has not read yet");
    });
  });
});
