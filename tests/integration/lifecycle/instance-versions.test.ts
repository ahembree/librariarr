/**
 * A rule set with an Arr instance judges its file criteria on the version that
 * instance manages: a 1080p and a 4K Radarr (and Sonarr) over one library,
 * through detection, the editor's routes and the evaluability guard.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { setMockSession } from "../../setup/mock-session";
import {
  callRoute, callRouteWithParams, createTestExternalId, createTestLibrary, createTestMediaItem,
  createTestRadarrInstance, createTestRuleMatch, createTestRuleSet, createTestServer, createTestSonarrInstance,
  createTestUser, expectJson, expectStreamResult,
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

/** Instance URL → what it answers. */
const arr = vi.hoisted(() => ({
  movies: {} as Record<string, unknown[] | Error>,
  shows: {} as Record<string, { episodes: unknown[]; files: unknown[] }>,
  reads: [] as string[],
}));
vi.mock("@/lib/arr/radarr-client", () => ({
  RadarrClient: vi.fn(function (url: string) {
    return {
      getMovies: async () => {
        arr.reads.push(url);
        const movies = arr.movies[url] ?? [];
        if (movies instanceof Error) throw movies;
        return movies;
      },
    };
  }),
}));
vi.mock("@/lib/arr/sonarr-client", () => ({
  SonarrClient: vi.fn(function (url: string) {
    return {
      getSeries: async () => (arr.shows[url] ? [{ id: 1, tvdbId: 70 }] : []),
      getEpisodes: async () => arr.shows[url].episodes,
      getEpisodeFiles: async () => arr.shows[url].files,
    };
  }),
}));

import { logger } from "@/lib/logger";
import { appCache } from "@/lib/cache/memory-cache";
import { runDetection } from "@/lib/lifecycle/detect-matches";
import { checkLifecycleRuleEvaluability } from "@/lib/lifecycle/evaluability";
import { POST as preview } from "@/app/api/lifecycle/rules/preview/route";
import { POST as testItem } from "@/app/api/lifecycle/rules/test-item/route";
import { POST as diff } from "@/app/api/lifecycle/rules/[id]/diff/route";
import { PUT as updateRuleSet } from "@/app/api/lifecycle/rules/[id]/route";

const prisma = getTestPrisma();
const HD_URL = "http://hd.test";
const UHD_URL = "http://uhd.test";

type R = [field: string, operator: string, value: string, negate?: boolean];
const rules = (...list: R[]) => [{
  id: "g1", condition: "AND", groups: [],
  rules: list.map(([field, operator, value, negate], i) => ({ id: `r${i}`, field, operator, value, condition: "AND", negate: !!negate })),
}];
const radarrMovie = (tmdbId: number, path: string | null, size = 0) =>
  ({ id: tmdbId, tmdbId, hasFile: path !== null, movieFile: path === null ? undefined : { path, size } });

const HD_FILE = { resolution: "1080", fileSize: BigInt(1000), filePath: "/m/Movie 1 1080p.mkv" };
const UHD_FILE = { resolution: "4k", fileSize: BigInt(4000), filePath: "/m/Movie 1 2160p.mkv" };
const audio = (language: string) => [{ streamType: 2, language, codec: "aac" }];

let ctx: { userId: string; serverId: string; libraryId: string; hd: string; uhd: string };

async function addMovie(title: string, tmdb: string, file: typeof HD_FILE, libraryId = ctx.libraryId) {
  const item = await createTestMediaItem(libraryId, { title, ...file });
  await prisma.mediaItem.update({ where: { id: item.id }, data: { dedupKey: `movie:tmdb:${tmdb}`, versionCount: 1 } });
  await createTestExternalId(item.id, "TMDB", tmdb);
  return item;
}

/** Movie 1 as one item whose main version is the 4K file, and the 1080p one second. */
async function mergedMovie() {
  const item = await addMovie("Movie 1", "1", UHD_FILE);
  await prisma.mediaItem.update({ where: { id: item.id }, data: { versionCount: 2 } });
  await prisma.mediaStream.create({ data: { mediaItemId: item.id, streamType: 2, language: "English", codec: "aac" } });
  await prisma.mediaItemVersion.createMany({
    data: [
      { mediaItemId: item.id, position: 0, ...UHD_FILE, streams: audio("English") },
      { mediaItemId: item.id, position: 1, ...HD_FILE, streams: audio("French") },
    ],
  });
  return item;
}

async function detect(instanceId: string | undefined, list: R[], extra: Parameters<typeof createTestRuleSet>[1] = {}) {
  const ruleSet = await createTestRuleSet(ctx.userId, {
    rules: rules(...list), serverIds: [ctx.serverId], seriesScope: false, arrInstanceId: instanceId, ...extra,
  });
  const failures: Array<{ error: unknown }> = [];
  await runDetection(ctx.userId, undefined, true, failures as never);
  const matches = await prisma.ruleMatch.findMany({ where: { ruleSetId: ruleSet.id } });
  await prisma.ruleSet.delete({ where: { id: ruleSet.id } });
  return Object.assign(matches.map((m) => m.itemData as Record<string, unknown>), { failures });
}
const titles = (matches: Array<Record<string, unknown>>) => matches.map((m) => m.title).sort();

beforeEach(async () => {
  await cleanDatabase();
  appCache.clear();
  const user = await createTestUser();
  setMockSession({ isLoggedIn: true, userId: user.id });
  const server = await createTestServer(user.id);
  const library = await createTestLibrary(server.id, { type: "MOVIE" });
  const hd = await createTestRadarrInstance(user.id, { name: "Radarr HD", url: HD_URL });
  const uhd = await createTestRadarrInstance(user.id, { name: "Radarr 4K", url: UHD_URL });
  ctx = { userId: user.id, serverId: server.id, libraryId: library.id, hd: hd.id, uhd: uhd.id };
  arr.reads = [];
  arr.shows = {};
  arr.movies = {
    [HD_URL]: [radarrMovie(1, "/data/hd/Movie 1 1080p.mkv", 1000), radarrMovie(2, "/data/hd/Movie 2.mkv", 500)],
    [UHD_URL]: [radarrMovie(1, "/data/uhd/Movie 1 2160p.mkv", 4000)],
  };
});
afterAll(async () => {
  await cleanDatabase();
  await disconnectTestDb();
});

describe("detection", () => {
  it("judges an item with both files on the one its instance manages", async () => {
    await mergedMovie();
    const [match] = await detect(ctx.hd, [["resolution", "equals", "1080P"]]);
    expect(match).toMatchObject({ title: "Movie 1", resolution: "1080", fileSize: "1000" });
    expect(match.matchedCriteria).toEqual([expect.objectContaining({ field: "Resolution", actualValue: expect.stringContaining("1080") })]);

    expect(await detect(ctx.uhd, [["resolution", "equals", "1080P"]])).toHaveLength(0);
    expect(await detect(ctx.hd, [["resolution", "equals", "4K"]])).toHaveLength(0);
    expect(titles(await detect(ctx.uhd, [["resolution", "equals", "4K"]]))).toEqual(["Movie 1"]);
    // No instance: the main version, as ever.
    expect(titles(await detect(undefined, [["resolution", "equals", "4K"]]))).toEqual(["Movie 1"]);
  });

  it("reads that version's size and tracks, the database's own conditions included", async () => {
    await mergedMovie();
    // Both are plain columns the first query filters on for the main version.
    expect(await detect(ctx.hd, [["container", "isNull", ""], ["fileSize", "greaterThan", "0.002"]])).toHaveLength(0);
    expect(titles(await detect(ctx.uhd, [["fileSize", "greaterThan", "0.002"]]))).toEqual(["Movie 1"]);
    expect(titles(await detect(ctx.hd, [["audioLanguage", "equals", "French"]]))).toEqual(["Movie 1"]);
    expect(titles(await detect(ctx.uhd, [["audioLanguage", "equals", "English"]]))).toEqual(["Movie 1"]);
    expect(await detect(ctx.uhd, [["audioLanguage", "equals", "French"]])).toHaveLength(0);
  });

  it("with the files as two items, only the one holding the instance's file answers", async () => {
    const other = await createTestLibrary(ctx.serverId, { type: "MOVIE", title: "4K" });
    const hd = await addMovie("Movie 1", "1", HD_FILE);
    const uhd = await addMovie("Movie 1", "1", UHD_FILE, other.id);
    expect((await detect(ctx.uhd, [["resolution", "equals", "1080P"]]))).toHaveLength(0);
    expect((await detect(ctx.hd, [["resolution", "equals", "1080P"]])).map((m) => m.id)).toEqual([hd.id]);
    expect((await detect(ctx.uhd, [["fileSize", "greaterThan", "0"]])).map((m) => m.id)).toEqual([uhd.id]);
    // The 1080p item is not the 4K instance's: NOT does not bring it in.
    expect((await detect(ctx.uhd, [["resolution", "equals", "720P", true]])).map((m) => m.id)).toEqual([uhd.id]);
  });

  it("matches nothing on the file when it cannot be told, and says so, while the rest is judged", async () => {
    await mergedMovie();
    arr.movies[HD_URL] = [radarrMovie(1, "/data/hd/another name.mkv", 77)];
    expect(await detect(ctx.hd, [["resolution", "equals", "1080P", true]])).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith("Lifecycle", expect.stringContaining('"Movie 1"'));
    expect(titles(await detect(ctx.hd, [["playCount", "equals", "0"]]))).toEqual(["Movie 1"]);
    arr.movies[HD_URL] = [radarrMovie(1, null)];
    expect(await detect(ctx.hd, [["resolution", "equals", "4K"]])).toHaveLength(0);
  });

  it("leaves a title with one file, or one the instance does not have, on its own columns", async () => {
    await addMovie("Movie 2", "2", { ...HD_FILE, filePath: "/m/any other name.mkv" });
    expect(titles(await detect(ctx.hd, [["resolution", "equals", "1080P"]]))).toEqual(["Movie 2"]);
    expect(arr.reads).toEqual([]);

    await mergedMovie();
    arr.movies[UHD_URL] = [];
    expect(titles(await detect(ctx.uhd, [["resolution", "equals", "4K"]]))).toEqual(["Movie 1"]);
  });

  it("skips the rule set, its matches kept, when the instance does not answer", async () => {
    const item = await mergedMovie();
    arr.movies[HD_URL] = new Error("connect ECONNREFUSED");
    const ruleSet = await createTestRuleSet(ctx.userId, {
      rules: rules(["resolution", "equals", "1080P"]), serverIds: [ctx.serverId], arrInstanceId: ctx.hd,
    });
    await createTestRuleMatch(ruleSet.id, item.id, { title: "Movie 1" });
    const failures: unknown[] = [];
    await runDetection(ctx.userId, undefined, false, failures as never);
    expect(failures).toHaveLength(1);
    expect(await prisma.ruleMatch.count()).toBe(1);
  });

  it("reads each instance once for every rule set of a run", async () => {
    await mergedMovie();
    for (const value of ["1080P", "4K"]) {
      await createTestRuleSet(ctx.userId, { rules: rules(["resolution", "equals", value]), serverIds: [ctx.serverId], arrInstanceId: ctx.hd });
    }
    await runDetection(ctx.userId, undefined, true);
    expect(arr.reads).toEqual([HD_URL]);
    expect(await prisma.ruleMatch.count()).toBe(1);
  });
});

describe("episodes", () => {
  const SONARR = "http://sonarr.test";
  let sonarrId: string;

  beforeEach(async () => {
    sonarrId = (await createTestSonarrInstance(ctx.userId, { url: SONARR })).id;
    const shows = await createTestLibrary(ctx.serverId, { type: "SERIES" });
    for (const n of [1, 2]) {
      const main = { resolution: "4k", fileSize: BigInt(4_000_000), filePath: `/t/e${n} 2160p.mkv` };
      const ep = await createTestMediaItem(shows.id, {
        type: "SERIES", title: `Ep ${n}`, parentTitle: "Show 1", seriesKey: "tvdb:70", seasonNumber: 1, episodeNumber: n, ...main,
      });
      await prisma.mediaItem.update({ where: { id: ep.id }, data: { dedupKey: `series:tvdb:70:s1e${n}`, versionCount: 2 } });
      await createTestExternalId(ep.id, "TVDB", "70");
      await prisma.mediaItemVersion.createMany({
        data: [
          { mediaItemId: ep.id, position: 0, ...main },
          { mediaItemId: ep.id, position: 1, resolution: "1080", fileSize: BigInt(1_000_000), filePath: `/t/e${n} 1080p.mkv` },
        ],
      });
    }
    arr.shows[SONARR] = {
      episodes: [1, 2].map((n) => ({ seasonNumber: 1, episodeNumber: n, episodeFileId: n })),
      files: [1, 2].map((n) => ({ id: n, path: `/s/e${n} 1080p.mkv`, size: 1_000_000 })),
    };
  });

  it("are judged one by one with series scope off", async () => {
    const [show] = await detect(sonarrId, [["resolution", "equals", "1080P"]], { type: "SERIES" });
    expect(show).toMatchObject({ title: "Show 1", matchedEpisodes: 2, fileSize: "2000000" });
    // Forced through the series path by an aggregate criterion.
    const [forced] = await detect(sonarrId, [["resolution", "equals", "1080P"], ["availableEpisodeCount", "equals", "2"]], { type: "SERIES" });
    expect(forced).toMatchObject({ matchedEpisodes: 2, fileSize: "2000000" });
    expect(await detect(sonarrId, [["resolution", "equals", "4K"]], { type: "SERIES" })).toHaveLength(0);
  });

  it("add up to the show's size, which is unknown with one of them", async () => {
    const small: R = ["fileSize", "lessThan", "3"];
    expect(titles(await detect(sonarrId, [small], { type: "SERIES", seriesScope: true }))).toEqual(["Show 1"]);
    expect(await detect(undefined, [small], { type: "SERIES", seriesScope: true })).toHaveLength(0);
    arr.shows[SONARR].files.pop();
    expect(await detect(sonarrId, [small], { type: "SERIES", seriesScope: true })).toHaveLength(0);
  });
});

describe("the rule editor", () => {
  const body = (over: Record<string, unknown> = {}) => ({
    type: "MOVIE", serverIds: [ctx.serverId], arrInstanceId: ctx.hd, rules: rules(["resolution", "equals", "1080P"]), ...over,
  });

  it("Preview and Test Media answer as detection does", async () => {
    const item = await mergedMovie();
    const { result: shown } = await expectStreamResult<{ items: Array<{ title: string }> }>(await callRoute(preview, { method: "POST", body: body() }));
    expect(shown.items.map((i) => i.title)).toEqual(["Movie 1"]);
    const test = async (arrInstanceId: string) =>
      expectJson<{ matches: boolean }>(await callRoute(testItem, { method: "POST", body: { ...body({ arrInstanceId }), mediaItemId: item.id } }), 200);
    expect((await test(ctx.hd)).matches).toBe(true);
    expect((await test(ctx.uhd)).matches).toBe(false);
  });

  it("the diff reports a dropped match on the new instance's version", async () => {
    const item = await mergedMovie();
    const ruleSet = await createTestRuleSet(ctx.userId, { rules: body().rules, serverIds: [ctx.serverId], arrInstanceId: ctx.hd });
    await createTestRuleMatch(ruleSet.id, item.id, { title: "Movie 1" });
    const same = await expectJson<{ counts: object }>(await callRouteWithParams(diff, { id: ruleSet.id }, { method: "POST", body: body() }), 200);
    expect(same.counts).toEqual({ added: 0, removed: 0, retained: 1 });
    const moved = await expectJson<{ counts: object; removedItems: Array<{ resolution: string }> }>(
      await callRouteWithParams(diff, { id: ruleSet.id }, { method: "POST", body: body({ arrInstanceId: ctx.uhd }) }), 200,
    );
    expect(moved.counts).toEqual({ added: 0, removed: 1, retained: 0 });
  });

  it("another instance clears the matches of a rule set with file criteria", async () => {
    const item = await mergedMovie();
    for (const [field, value, left] of [["resolution", "1080P", 0], ["playCount", "0", 1]] as const) {
      const ruleSet = await createTestRuleSet(ctx.userId, {
        rules: rules([field, "equals", value]), serverIds: [ctx.serverId], arrInstanceId: ctx.hd, actionEnabled: true, actionType: "DELETE_RADARR",
      });
      await createTestRuleMatch(ruleSet.id, item.id, { title: "Movie 1" });
      await expectJson(
        await callRouteWithParams(updateRuleSet, { id: ruleSet.id }, {
          method: "PUT", url: `/api/lifecycle/rules/${ruleSet.id}`, searchParams: { clearMatches: "false" }, body: { arrInstanceId: ctx.uhd },
        }), 200,
      );
      expect(await prisma.ruleMatch.count({ where: { ruleSetId: ruleSet.id } })).toBe(left);
    }
  });
});

describe("evaluability", () => {
  const check = (instanceId: string | null, field = "resolution") =>
    checkLifecycleRuleEvaluability(ctx.userId, "MOVIE", rules([field, "equals", "1"]) as never, [ctx.serverId], instanceId, false);

  it("waits for the versions of a rule set with an instance and file criteria", async () => {
    const item = await mergedMovie();
    await prisma.mediaItem.update({ where: { id: item.id }, data: { versionCount: null } });
    expect(await check(ctx.hd)).toMatchObject({ evaluable: false, permanent: false, reason: expect.stringContaining("versions") });
    expect(await check(null)).toEqual({ evaluable: true });
    expect(await check(ctx.hd, "playCount")).toEqual({ evaluable: true });
  });

  it("waits for the copies on a server outside the rule set too: the instance's file may be there", async () => {
    await addMovie("Movie 1", "1", UHD_FILE);
    const other = await createTestLibrary((await createTestServer(ctx.userId)).id, { type: "MOVIE" });
    const copy = await addMovie("Movie 1", "1", UHD_FILE, other.id);
    await prisma.mediaItem.update({ where: { id: copy.id }, data: { versionCount: null } });
    expect(await check(ctx.hd)).toMatchObject({ evaluable: false, permanent: false });

    // A disabled library is never synced, so nothing waits for it. Its copy
    // may still hold the 1080p file: the title is not known to be one file.
    await prisma.library.update({ where: { id: other.id }, data: { enabled: false } });
    expect(await check(ctx.hd)).toEqual({ evaluable: true });
    expect(await detect(ctx.hd, [["resolution", "equals", "4K"]])).toHaveLength(0);
    expect(titles(await detect(ctx.uhd, [["resolution", "equals", "4K"]]))).toEqual(["Movie 1"]);
  });

  it("refuses a disabled instance only where it has to say which file is its own", async () => {
    await prisma.radarrInstance.update({ where: { id: ctx.hd }, data: { enabled: false } });
    await addMovie("Movie 2", "2", HD_FILE);
    expect(await check(ctx.hd)).toEqual({ evaluable: true });
    await mergedMovie();
    expect(await check(ctx.hd)).toMatchObject({ evaluable: false, permanent: false, reason: expect.stringContaining("Radarr HD") });
  });
});
