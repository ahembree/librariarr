/**
 * E2E: the requester criteria (Watched by Requester, Last Played by Others)
 * against real WatchHistory rows, through the flat engine, the series-scope
 * engine and the query engine, with each title's requester taken from Seerr.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import type { SeerrDataMap, SeerrMetadata } from "@/lib/rules/lifecycle-engine";
import type { LifecycleRuleGroup } from "@/lib/rules/types";

const seerr = vi.hoisted(() => ({ byType: {} as Record<string, unknown> }));

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/query/fetch-seerr-data", () => ({ fetchSeerrDataForQuery: vi.fn(async () => seerr.byType) }));

const { evaluateLifecycleRules, evaluateSeriesScope } = await import("@/lib/rules/lifecycle-engine");
const { executeQuery } = await import("@/lib/query/query-engine");
const { computeQueryColumnValues } = await import("@/lib/query/column-values");

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);
const requestedBy = (...names: string[]): SeerrMetadata => ({
  requested: true, requestCount: names.length, requestDate: null, requestedBy: names,
  requesters: names.map((name) => ({ name, accounts: [{ kind: "plex" as const, name }] })), approvalDate: null, declineDate: null,
});

let userId: string;
let serverId: string;
const movies: SeerrDataMap = {};
const shows: SeerrDataMap = {};

beforeAll(async () => {
  await cleanDatabase();
  const prisma = getTestPrisma();
  const user = await prisma.user.create({ data: { username: "test-requester-watch", passwordHash: "x" } });
  userId = user.id;
  const server = await prisma.mediaServer.create({
    data: { userId, name: "Test", type: "PLEX", url: "http://test:32400", accessToken: "x", machineId: "rw-test", watchHistorySyncedAt: new Date() },
  });
  serverId = server.id;
  const movieLib = await prisma.library.create({ data: { mediaServerId: serverId, key: "1", title: "Movies", type: "MOVIE" } });
  const seriesLib = await prisma.library.create({ data: { mediaServerId: serverId, key: "2", title: "Shows", type: "SERIES" } });

  let n = 0;
  const add = async (
    type: "MOVIE" | "SERIES",
    fields: { title: string; parentTitle?: string; seriesKey?: string; episodeNumber?: number; seasonNumber?: number },
    externalId: string,
    plays: Array<[string, Date]>,
  ) => {
    n++;
    await prisma.mediaItem.create({
      data: {
        libraryId: type === "MOVIE" ? movieLib.id : seriesLib.id, ratingKey: `rk${n}`, type, dedupKey: `dk${n}`, ...fields,
        externalIds: { create: { source: type === "MOVIE" ? "TMDB" : "TVDB", externalId } },
        watchHistory: { create: plays.map(([serverUsername, watchedAt]) => ({ mediaServerId: serverId, serverUsername, watchedAt })) },
      },
    });
  };
  const movie = async (title: string, meta: SeerrMetadata | null, plays: Array<[string, Date]>) => {
    const id = String(100 + n);
    if (meta) movies[`TMDB:${id}`] = meta;
    await add("MOVIE", { title }, id, plays);
  };
  await movie("Requester only", requestedBy("alice"), [["Alice", daysAgo(20)]]);
  await movie("Requester, others long ago", requestedBy("bob"), [["bob", daysAgo(20)], ["alice", daysAgo(400)]]);
  await movie("Requester, others lately", requestedBy("alice"), [["alice", daysAgo(400)], ["bob", daysAgo(20)]]);
  await movie("Others only", requestedBy("alice"), [["bob", daysAgo(400)]]);
  await movie("Nobody", requestedBy("alice"), []);
  await movie("One of two requesters", requestedBy("alice", "bob"), [["alice", daysAgo(20)]]);
  await movie("Never requested", null, [["alice", daysAgo(20)]]);

  const show = async (name: string, id: string, meta: SeerrMetadata, plays: Array<Array<[string, Date]>>) => {
    shows[`TVDB:${id}`] = meta;
    for (const [i, p] of plays.entries()) {
      await add("SERIES", { title: `${name} E${i + 1}`, parentTitle: name, seriesKey: `tvdb:${id}`, seasonNumber: 1, episodeNumber: i + 1 }, id, p);
    }
  };
  await show("Show A", "1", requestedBy("alice"), [[["alice", daysAgo(30)]], []]);
  await show("Show B", "2", requestedBy("alice"), [[["alice", daysAgo(30)]], [["bob", daysAgo(5)]]]);
  await show("Show C", "3", requestedBy("alice"), [[], [["bob", daysAgo(400)]]]);
  seerr.byType = { MOVIE: movies, SERIES: shows };
});

afterAll(async () => {
  await disconnectTestDb();
});

const groupOf = (rules: LifecycleRuleGroup["rules"]): LifecycleRuleGroup[] => [{ id: "g", condition: "AND", rules, groups: [] }];
const watched = (value: "true" | "false") => ({ id: "w", field: "seerrRequesterWatched", operator: "equals", value, condition: "AND" as const });
const noOthersInAYear = { id: "o", field: "seerrOthersLastPlayedAt", operator: "inLastDays", value: "365", condition: "AND" as const, negate: true };

const WATCHED_BY_REQUESTER_ALONE = groupOf([watched("true"), noOthersInAYear]);
const NEVER_WATCHED_BY_REQUESTER = groupOf([watched("false")]);

const movieTitles = async (rules: LifecycleRuleGroup[]) =>
  (await evaluateLifecycleRules(rules, "MOVIE", [serverId], undefined, movies)).map((i) => i.title).sort();
const queryTitles = async (type: "MOVIE" | "SERIES", groups: LifecycleRuleGroup[]) => {
  const result = await executeQuery(
    { mediaTypes: [type], serverIds: [], groups, sortBy: "title", sortOrder: "asc", includeEpisodes: true } as Parameters<typeof executeQuery>[0],
    userId, 1, 50,
  );
  return result.items.map((i) => (i as { title: string }).title).sort();
};

describe("the requester criteria", () => {
  it("finds movies watched by their requester and by nobody else in a year", async () => {
    const expected = ["Requester only", "Requester, others long ago"];
    expect(await movieTitles(WATCHED_BY_REQUESTER_ALONE)).toEqual(expected);
    expect(await queryTitles("MOVIE", WATCHED_BY_REQUESTER_ALONE)).toEqual(expected);
  });

  it("finds requested movies their requester never watched", async () => {
    const expected = ["Nobody", "Others only"];
    expect(await movieTitles(NEVER_WATCHED_BY_REQUESTER)).toEqual(expected);
    expect(await queryTitles("MOVIE", NEVER_WATCHED_BY_REQUESTER)).toEqual(expected);
  });

  it("reads a whole show's plays with series scope on", async () => {
    const titles = async (rules: LifecycleRuleGroup[]) =>
      (await evaluateSeriesScope(rules, [serverId], undefined, shows)).map((s) => s.title).sort();
    expect(await titles(WATCHED_BY_REQUESTER_ALONE)).toEqual(["Show A"]);
    expect(await titles(NEVER_WATCHED_BY_REQUESTER)).toEqual(["Show C"]);
  });

  it("reads each episode's own plays with series scope off, forced through the series path or not", async () => {
    const flat = await evaluateLifecycleRules(groupOf([watched("true")]), "SERIES", [serverId], undefined, shows);
    expect(flat.map((i) => i.title).sort()).toEqual(["Show A E1", "Show B E1"]);
    expect(await queryTitles("SERIES", groupOf([watched("true")]))).toEqual(["Show A E1", "Show B E1"]);

    const aggregate = { id: "n", field: "availableEpisodeCount", operator: "equals", value: "2", condition: "AND" as const };
    const forced = await evaluateSeriesScope(groupOf([watched("true"), aggregate]), [serverId], undefined, shows, true);
    expect(forced.map((s) => [s.title, (s as unknown as { memberIds: string[] }).memberIds.length]).sort())
      .toEqual([["Show A", 1], ["Show B", 1]]);
  });

  describe("Requester Watched Episode %", () => {
    // Show A and Show B: alice watched 1 of 2 episodes. Show C: none (bob did).
    const percent = (operator: string, value: string) =>
      ({ id: "p", field: "seerrRequesterEpisodePercentage", operator, value, condition: "AND" as const });
    const shapes = async (rules: LifecycleRuleGroup[], perEpisode: boolean) =>
      (await evaluateSeriesScope(rules, [serverId], undefined, shows, perEpisode))
        .map((s) => [s.title, (s as unknown as { memberIds: string[] }).memberIds.length]).sort();

    it("measures a show against its requester alone, series scope on or off", async () => {
      for (const perEpisode of [false, true]) {
        expect(await shapes(groupOf([percent("equals", "50")]), perEpisode)).toEqual([["Show A", 2], ["Show B", 2]]);
        expect(await shapes(groupOf([percent("equals", "0")]), perEpisode)).toEqual([["Show C", 2]]);
        expect(await shapes(groupOf([percent("greaterThanOrEqual", "80")]), perEpisode)).toEqual([]);
      }
    });

    it("carries over to each episode beside an episode's own criterion", async () => {
      expect(await shapes(groupOf([percent("equals", "50"), watched("true")]), true)).toEqual([["Show A", 1], ["Show B", 1]]);
    });

    it("selects alike in the query engine, in both views", async () => {
      expect(await queryTitles("SERIES", groupOf([percent("equals", "0")]))).toEqual(["Show C E1", "Show C E2"]);
      const grouped = await executeQuery(
        { mediaTypes: ["SERIES"], serverIds: [], groups: groupOf([percent("equals", "50")]), sortBy: "title", sortOrder: "asc", includeEpisodes: false } as Parameters<typeof executeQuery>[0],
        userId, 1, 50,
      );
      expect(grouped.items).toHaveLength(2);
      const id = (grouped.items[0] as { id: string }).id;
      const fields = ["seerrRequesterEpisodePercentage"];
      const columns = await computeQueryColumnValues(userId, { items: [{ id, grouped: true }], fields, serverIds: [] });
      expect(columns.values[id]).toEqual({ seerrRequesterEpisodePercentage: 50 });
    });
  });

  describe("a title on several servers", () => {
    // Fake servers: a second Plex server and a Jellyfin one, each with a copy.
    let plex2: string;
    let jellyfin: string;
    const copies: SeerrDataMap = {};
    const linked: SeerrMetadata = {
      ...requestedBy("alice"),
      requesters: [{ name: "alice", accounts: [{ kind: "plex", name: "alice" }, { kind: "jellyfin", name: "alice-jf" }] }],
    };

    beforeAll(async () => {
      const prisma = getTestPrisma();
      const libs: Record<string, string> = {};
      const mkServer = async (type: "PLEX" | "JELLYFIN", machineId: string) => {
        const s = await prisma.mediaServer.create({ data: { userId, name: machineId, type, url: `http://${machineId}:1`, accessToken: "x", machineId, watchHistorySyncedAt: new Date() } });
        libs[s.id] = (await prisma.library.create({ data: { mediaServerId: s.id, key: "1", title: "Movies", type: "MOVIE" } })).id;
        return s.id;
      };
      plex2 = await mkServer("PLEX", "rw-plex-2");
      jellyfin = await mkServer("JELLYFIN", "rw-jellyfin");
      let n = 0;
      const copy = async (title: string, on: string, plays: Array<[string, Date | null]>) => {
        n++;
        await prisma.mediaItem.create({
          data: {
            libraryId: libs[on], ratingKey: `c${n}`, type: "MOVIE", title, dedupKey: `movie:${title}`,
            externalIds: { create: { source: "TMDB", externalId: title } },
            watchHistory: { create: plays.map(([serverUsername, watchedAt]) => ({ mediaServerId: on, serverUsername, watchedAt })) },
          },
        });
      };
      const meta = (title: string, m: SeerrMetadata) => { copies[`TMDB:${title}`] = m; };
      meta("Watched on Jellyfin", linked);
      await copy("Watched on Jellyfin", plex2, []);
      await copy("Watched on Jellyfin", jellyfin, [["alice-jf", daysAgo(20)]]);
      meta("Unknown on Jellyfin", requestedBy("alice"));
      await copy("Unknown on Jellyfin", plex2, []);
      await copy("Unknown on Jellyfin", jellyfin, [["someone", daysAgo(500)]]);
      meta("Never watched", linked);
      await copy("Never watched", plex2, []);
      await copy("Never watched", jellyfin, [["someone", daysAgo(5)]]);
    });

    const on = async (servers: string[], rules: LifecycleRuleGroup[]) =>
      (await evaluateLifecycleRules(rules, "MOVIE", servers, undefined, copies)).map((i) => i.title).sort();

    it("does not call a movie unwatched that its requester watched on another server", async () => {
      expect(await on([plex2], NEVER_WATCHED_BY_REQUESTER)).toEqual(["Never watched"]);
      expect(await on([plex2, jellyfin], NEVER_WATCHED_BY_REQUESTER)).toEqual(["Never watched", "Never watched"]);
      expect(await on([plex2], groupOf([watched("true")]))).toEqual(["Watched on Jellyfin"]);
    });

    it("sees anybody else's play on another server", async () => {
      const others = (negate: boolean) => groupOf([{ ...noOthersInAYear, negate }]);
      expect(await on([plex2], others(false))).toEqual(["Never watched"]);
      expect(await on([plex2], others(true))).toEqual(["Watched on Jellyfin"]);
    });

    it("does not call it unwatched while another server's history is not established", async () => {
      const prisma = getTestPrisma();
      const withServer = async (data: object) => {
        await prisma.mediaServer.update({ where: { id: jellyfin }, data });
        return on([plex2], NEVER_WATCHED_BY_REQUESTER);
      };
      expect(await withServer({ watchHistorySyncedAt: null })).toEqual([]);
      expect(await withServer({ watchHistorySyncedAt: new Date(), tracearrServerId: "t1", tracearrBackfillComplete: false })).toEqual([]);
      expect(await withServer({ tracearrServerId: null })).toEqual(["Never watched"]);
    });

    it("counts, for a whole show, an episode only another server holds", async () => {
      const prisma = getTestPrisma();
      const show: SeerrDataMap = { "TVDB:900": linked };
      const episode = async (on: string, episodeNumber: number, users: string[]) => {
        const lib = await prisma.library.upsert({
          where: { mediaServerId_key: { mediaServerId: on, key: "2" } }, update: {},
          create: { mediaServerId: on, key: "2", title: "Shows", type: "SERIES" },
        });
        await prisma.mediaItem.create({
          data: {
            libraryId: lib.id, ratingKey: `s${episodeNumber}`, type: "SERIES", title: `E${episodeNumber}`, parentTitle: "Show D",
            seriesKey: "tvdb:900", seasonNumber: 1, episodeNumber, dedupKey: `series:tvdb:900:s1e${episodeNumber}`,
            externalIds: { create: { source: "TVDB", externalId: "900" } },
            watchHistory: { create: users.map((serverUsername) => ({ mediaServerId: on, serverUsername, watchedAt: daysAgo(5) })) },
          },
        });
      };
      await episode(plex2, 1, []);
      await episode(jellyfin, 2, ["alice-jf"]);
      const shows = async (value: "true" | "false") =>
        (await evaluateSeriesScope(groupOf([watched(value)]), [plex2], undefined, show)).map((s) => s.title);
      expect(await shows("false")).toEqual([]);
      expect(await shows("true")).toEqual(["Show D"]);
    });

    it("leaves a disabled server's copy out of who is known where, keeping its plays", async () => {
      const prisma = getTestPrisma();
      await prisma.mediaServer.update({ where: { id: jellyfin }, data: { enabled: false } });
      try {
        expect(await on([plex2], NEVER_WATCHED_BY_REQUESTER)).toEqual(["Never watched", "Unknown on Jellyfin"]);
      } finally {
        await prisma.mediaServer.update({ where: { id: jellyfin }, data: { enabled: true } });
      }
    });
  });
});
