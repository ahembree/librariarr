/**
 * A movie with several versions, judged on the version whose file the rule
 * set's Radarr instance holds (src/lib/lifecycle/version-match.ts): the
 * engine, detection's refusal without the instance's files, the evaluability
 * guard, the rule preview and Test Media, against the real database.
 */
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
  createTestRadarrInstance,
  createTestRuleSet,
} from "../../setup/test-helpers";
import type { MediaInfo, MediaMetadataItem, MediaStream } from "@/lib/media-server/types";
import type { ArrDataMap, ArrMetadata } from "@/lib/rules/lifecycle-engine";
import type { LifecycleRuleGroup } from "@/lib/rules/types";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/image-cache/image-cache", () => ({
  invalidateCachedUrls: vi.fn(async () => {}),
  normalizeCacheUrl: (u: string | null) => u ?? "",
}));

// The editor routes read Radarr through the preview caches; mocked here.
const mockFetchArr = vi.hoisted(() => vi.fn());
const mockFetchArrRecord = vi.hoisted(() => vi.fn());
vi.mock("@/lib/lifecycle/fetch-arr-metadata", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/lifecycle/fetch-arr-metadata")>();
  return { ...actual, fetchArrMetadataForPreview: mockFetchArr, fetchArrRecordForPreview: mockFetchArrRecord };
});

import { processBatch } from "@/lib/sync/sync-server";
import { evaluateLifecycleRules } from "@/lib/rules/lifecycle-engine";
import { detectAndSaveMatches } from "@/lib/lifecycle/detect-matches";
import { checkLifecycleRuleEvaluability } from "@/lib/lifecycle/evaluability";
import { POST as preview } from "@/app/api/lifecycle/rules/preview/route";
import { POST as testItem } from "@/app/api/lifecycle/rules/test-item/route";

const prisma = getTestPrisma();
const TMDB = "100";

const UHD_FILE = "/data/media/movies-4k/Movie 1 (2020)/Movie 1 (2020) [2160p].mkv";
const HD_FILE = "/data/media/movies/Movie 1 (2020)/Movie 1 (2020) [1080p].mp4";
// The same files as Radarr sees them, under its own mount points.
const RADARR_UHD = "/movies4k/Movie 1 (2020)/Movie 1 (2020) [2160p].mkv";
const RADARR_HD = "/movies/Movie 1 (2020)/Movie 1 (2020) [1080p].mp4";

function stream(overrides: Partial<MediaStream>): MediaStream {
  return { id: 1, streamType: 1, ...overrides };
}

const VERSIONS: MediaInfo[] = [
  {
    id: 1,
    videoResolution: "4k",
    width: 3840,
    height: 2160,
    container: "mkv",
    Part: [{ id: 11, key: "/p/11", file: UHD_FILE, size: 60_000_000_000, Stream: [
      stream({ id: 101, streamType: 1, codec: "hevc", width: 3840, height: 2160 }),
      stream({ id: 102, streamType: 2, codec: "truehd", language: "English" }),
    ] }],
  },
  {
    id: 2,
    videoResolution: "1080",
    width: 1920,
    height: 1080,
    container: "mp4",
    Part: [{ id: 21, key: "/p/21", file: HD_FILE, size: 8_000_000_000, Stream: [
      stream({ id: 201, streamType: 1, codec: "h264", width: 1920, height: 1080 }),
      stream({ id: 202, streamType: 2, codec: "aac", language: "French" }),
    ] }],
  },
];

function movie(ratingKey: string, media: MediaInfo[], tmdb = TMDB): MediaMetadataItem {
  return { ratingKey, key: `/library/metadata/${ratingKey}`, type: "movie", title: `Movie ${ratingKey}`, year: 2020, Guid: [{ id: `tmdb://${tmdb}` }], Media: media };
}

function arrRecord(filePath: string | null): ArrMetadata {
  return {
    arrId: 1, tags: [], qualityProfile: "Any", monitored: true, rating: null, tmdbRating: null, rtCriticRating: null,
    dateAdded: null, path: null, filePath, sizeOnDisk: null, originalLanguage: null, releaseDate: null,
    inCinemasDate: null, runtime: null, qualityName: null, qualityCutoffMet: null, customFormatScore: null,
    downloadDate: null, firstAired: null, seasonCount: null, episodeCount: null, status: null, ended: null,
    seriesType: null, hasUnaired: null, monitoredSeasonCount: null, monitoredEpisodeCount: null,
  };
}

function rules(field: string, operator: string, value: string): LifecycleRuleGroup[] {
  return [{ id: "g1", condition: "AND", rules: [{ id: "r1", field, operator, value, condition: "AND" }], groups: [] }] as unknown as LifecycleRuleGroup[];
}

async function seed() {
  const user = await createTestUser();
  const server = await createTestServer(user.id);
  const library = await createTestLibrary(server.id, { type: "MOVIE" });
  await processBatch([movie("1", VERSIONS)], library.id, "MOVIE", new Map(), new Map());
  const item = await prisma.mediaItem.findFirstOrThrow({ where: { libraryId: library.id, ratingKey: "1" } });
  return { user, server, library, item };
}

const evaluate = (r: LifecycleRuleGroup[], serverId: string, arrData: ArrDataMap | undefined, matchVersionsByFile = true) =>
  evaluateLifecycleRules(r, "MOVIE", [serverId], arrData, undefined, {}, { matchVersionsByFile });

beforeEach(async () => {
  await cleanDatabase();
  clearMockSession();
  mockFetchArr.mockReset();
  mockFetchArrRecord.mockReset();
});

afterAll(async () => {
  await cleanDatabase();
  await disconnectTestDb();
});

describe("evaluateLifecycleRules with version matching", () => {
  it("judges the movie on the version the instance holds, even one Phase 1 would have dropped", async () => {
    const { server, item } = await seed();
    // The item's own columns are its first (4K, mkv) version's.
    expect(item.container).toBe("mkv");

    const hd = { [TMDB]: arrRecord(RADARR_HD) };
    const matched = await evaluate(rules("container", "equals", "mp4"), server.id, hd);
    expect(matched.map((m) => m.id)).toEqual([item.id]);
    expect(matched[0]).toMatchObject({ container: "mp4", fileSize: "8000000000" });
    // Read without the file path (UNREAD_ITEM_COLUMNS), and the version adds none.
    expect("filePath" in matched[0]).toBe(false);
    expect(await evaluate(rules("container", "equals", "mkv"), server.id, hd)).toEqual([]);

    const uhd = { [TMDB]: arrRecord(RADARR_UHD) };
    expect((await evaluate(rules("container", "equals", "mkv"), server.id, uhd)).map((m) => m.id)).toEqual([item.id]);
    expect(await evaluate(rules("container", "equals", "mp4"), server.id, uhd)).toEqual([]);
  });

  it("reads the matched version's streams", async () => {
    const { server, item } = await seed();
    const french = rules("audioLanguage", "equals", "French");
    expect((await evaluate(french, server.id, { [TMDB]: arrRecord(RADARR_HD) })).map((m) => m.id)).toEqual([item.id]);
    expect(await evaluate(french, server.id, { [TMDB]: arrRecord(RADARR_UHD) })).toEqual([]);
  });

  it("matches nothing when the instance's file is none of the versions'", async () => {
    const { server } = await seed();
    const elsewhere = { [TMDB]: arrRecord("/movies/Movie 1 (2020)/Movie 1 (2020) [720p].mkv") };
    expect(await evaluate(rules("container", "equals", "mkv"), server.id, elsewhere)).toEqual([]);
    expect(await evaluate(rules("container", "notEquals", "avi"), server.id, elsewhere)).toEqual([]);
  });

  it("never judges the movie on its first version when the instance has no record or no file for it", async () => {
    const { server, item } = await seed();
    const mkv = rules("container", "equals", "mkv");
    expect(await evaluate(mkv, server.id, {})).toEqual([]);
    expect(await evaluate(mkv, server.id, { [TMDB]: arrRecord(null) })).toEqual([]);
    // Without version matching, the item's own (first version's) values, as before.
    expect((await evaluate(mkv, server.id, { [TMDB]: arrRecord(RADARR_HD) }, false)).map((m) => m.id)).toEqual([item.id]);
  });

  it("tells apart versions whose folder and file name agree by Radarr's file size", async () => {
    const { server, library } = await seed();
    const same = (root: string, size: number, container: string): MediaInfo => ({
      id: size, container, Part: [{ id: size, key: `/p/${size}`, file: `${root}/Movie 3 (2020)/Movie 3 (2020).mkv`, size, Stream: [stream({ id: size, streamType: 1 })] }],
    });
    await processBatch([movie("3", [same("/media/movies", 8_000, "mkv"), same("/media/movies-4k", 60_000, "m2ts")], "300")], library.id, "MOVIE", new Map(), new Map());
    const item = await prisma.mediaItem.findFirstOrThrow({ where: { libraryId: library.id, ratingKey: "3" } });
    // The 4K instance mounts its root as /movies, like the 1080p copy's folder.
    const radarrPath = "/movies/Movie 3 (2020)/Movie 3 (2020).mkv";
    const r = rules("container", "equals", "m2ts");
    const sized = { [TMDB]: arrRecord(RADARR_UHD), "300": { ...arrRecord(radarrPath), fileSize: 60_000 } };
    expect((await evaluate(r, server.id, sized)).map((m) => m.id)).toContain(item.id);
    const unsized = { [TMDB]: arrRecord(RADARR_UHD), "300": arrRecord(radarrPath) };
    expect((await evaluate(rules("container", "equals", "mkv"), server.id, unsized)).map((m) => m.id)).not.toContain(item.id);
  });

  it("leaves a movie with one version as it was", async () => {
    const { server, library } = await seed();
    await processBatch([movie("2", [VERSIONS[1]], "200")], library.id, "MOVIE", new Map(), new Map());
    const single = await prisma.mediaItem.findFirstOrThrow({ where: { libraryId: library.id, ratingKey: "2" } });
    const arrData = { [TMDB]: arrRecord(RADARR_HD) };
    const matched = await evaluate(rules("container", "equals", "mp4"), server.id, arrData);
    expect(matched.map((m) => m.id).sort()).toEqual([single.id, (await prisma.mediaItem.findFirstOrThrow({ where: { ratingKey: "1" } })).id].sort());
  });
});

describe("detection and the evaluability guard", () => {
  it("refuses to evaluate, keeping the stored matches, without the instance's files", async () => {
    const { user, server, item } = await seed();
    const radarr = await createTestRadarrInstance(user.id);
    const r = rules("container", "equals", "mkv");
    const ruleSet = await createTestRuleSet(user.id, { type: "MOVIE", rules: r, arrInstanceId: radarr.id, serverIds: [server.id] });
    await prisma.ruleMatch.create({ data: { ruleSetId: ruleSet.id, mediaItemId: item.id, itemData: { id: item.id, title: item.title } } });

    const result = await detectAndSaveMatches({ ...ruleSet, rules: r, serverIds: [server.id] } as never, [server.id]);

    expect(result.count).toBe(1);
    expect(await prisma.ruleMatch.count({ where: { ruleSetId: ruleSet.id } })).toBe(1);
  });

  it("evaluates with the instance's files and stores the version's values", async () => {
    const { user, server, item } = await seed();
    const radarr = await createTestRadarrInstance(user.id);
    const r = rules("container", "equals", "mp4");
    const ruleSet = await createTestRuleSet(user.id, { type: "MOVIE", rules: r, arrInstanceId: radarr.id, serverIds: [server.id] });

    const result = await detectAndSaveMatches({ ...ruleSet, rules: r, serverIds: [server.id] } as never, [server.id], { [TMDB]: arrRecord(RADARR_HD) });

    expect(result.count).toBe(1);
    const match = await prisma.ruleMatch.findFirstOrThrow({ where: { ruleSetId: ruleSet.id } });
    expect(match.mediaItemId).toBe(item.id);
    expect(match.itemData).toMatchObject({ fileSize: "8000000000" });
  });

  it("refuses while the rule set's instance is disabled, only where a movie has several versions", async () => {
    const { user, server, library } = await seed();
    const radarr = await createTestRadarrInstance(user.id, { enabled: false });
    const r = rules("container", "equals", "mkv");
    const refused = await checkLifecycleRuleEvaluability(user.id, "MOVIE", r, [server.id], radarr.id);
    expect(refused.evaluable).toBe(false);
    expect(refused.evaluable === false && refused.reason).toContain("several versions");

    // No such movie on the servers: evaluated as before.
    await prisma.mediaVersion.deleteMany({ where: { position: { gt: 0 } } });
    expect((await checkLifecycleRuleEvaluability(user.id, "MOVIE", r, [server.id], radarr.id)).evaluable).toBe(true);
    expect(library.id).toBeTruthy();
  });
});

describe("the rule editor", () => {
  it("previews on the instance's version, reading its files", async () => {
    const { user, server, item } = await seed();
    const radarr = await createTestRadarrInstance(user.id);
    mockFetchArr.mockResolvedValue({ [TMDB]: arrRecord(RADARR_HD) });
    setMockSession({ isLoggedIn: true, userId: user.id });

    const { result } = await expectStreamResult<{ items: Array<{ id: string; container: string }> }>(
      await callRoute(preview, {
        url: "/api/lifecycle/rules/preview", method: "POST",
        body: { type: "MOVIE", serverIds: [server.id], arrInstanceId: radarr.id, rules: rules("container", "equals", "mp4") },
      }),
    );

    expect(mockFetchArr).toHaveBeenCalled();
    expect(result.items.map((i) => [i.id, i.container])).toEqual([[item.id, "mp4"]]);
  });

  it("tests one movie on the instance's version and says which", async () => {
    const { user, server, item } = await seed();
    const radarr = await createTestRadarrInstance(user.id);
    setMockSession({ isLoggedIn: true, userId: user.id });
    const call = (filePath: string) => {
      mockFetchArrRecord.mockResolvedValue({ [TMDB]: arrRecord(filePath) });
      return callRoute(testItem, {
        url: "/api/lifecycle/rules/test-item", method: "POST",
        body: { mediaItemId: item.id, type: "MOVIE", serverIds: [server.id], arrInstanceId: radarr.id, rules: rules("container", "equals", "mp4") },
      });
    };

    const hd = await expectJson<{ matches: boolean; versionMatch: unknown; actualValues: Record<string, unknown> }>(await call(RADARR_HD), 200);
    expect(hd.matches).toBe(true);
    expect(hd.versionMatch).toEqual({ position: 1 });

    const uhd = await expectJson<{ matches: boolean; versionMatch: unknown }>(await call(RADARR_UHD), 200);
    expect(uhd).toMatchObject({ matches: false, versionMatch: { position: 0 } });

    const none = await expectJson<{ matches: boolean; versionMatch: unknown }>(await call("/movies/Other/Other.mkv"), 200);
    expect(none).toMatchObject({ matches: false, versionMatch: { unresolved: true } });
  });
});
