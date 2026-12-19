/**
 * A movie with several versions, judged on the version lying in its rule
 * set's Radarr instance's movie folder, placed through the instance's root
 * folder mappings (src/lib/lifecycle/version-match.ts, path-mapping.ts): the
 * engine, detection's refusal without the instance's records, the
 * evaluability guard, the rule preview and Test Media, against the real
 * database.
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
import { GET as listActions } from "@/app/api/lifecycle/actions/route";
import { matchedVersionFileSize } from "@/lib/lifecycle/version-match";
import { computeDeletionStats } from "@/lib/lifecycle/deletion-stats";

const prisma = getTestPrisma();

// The media server's two libraries, and the same movie folders as each
// Radarr instance sees them under its own root folder.
const HD_LIBRARY = "/data/media/movies";
const UHD_LIBRARY = "/data/media/movies-4k";
const HD_ROOT = "/movies";
const UHD_ROOT = "/movies4k";
const FOLDER = "Movie 1 (2020)";
const HD_NAME = "Movie 1 (2020) [1080p].mp4";
const UHD_NAME = "Movie 1 (2020) [2160p].mkv";

function stream(overrides: Partial<MediaStream>): MediaStream {
  return { id: 1, streamType: 1, ...overrides };
}

function version(id: number, file: string, container: string, language: string, size: number): MediaInfo {
  return {
    id,
    container,
    Part: [{ id: id * 10, key: `/p/${id}`, file, size, Stream: [
      stream({ id: id * 100 + 1, streamType: 1, codec: container === "mkv" ? "hevc" : "h264" }),
      stream({ id: id * 100 + 2, streamType: 2, language }),
    ] }],
  };
}

/** The 4K copy first: the item's own columns are the 4K version's. */
const MOVIE_1: MediaInfo[] = [
  version(1, `${UHD_LIBRARY}/${FOLDER}/${UHD_NAME}`, "mkv", "English", 60_000_000_000),
  version(2, `${HD_LIBRARY}/${FOLDER}/${HD_NAME}`, "mp4", "French", 8_000_000_000),
];

function movie(ratingKey: string, media: MediaInfo[], tmdb: string): MediaMetadataItem {
  return { ratingKey, key: `/library/metadata/${ratingKey}`, type: "movie", title: `Movie ${ratingKey}`, year: 2020, Guid: [{ id: `tmdb://${tmdb}` }], Media: media };
}

function arrRecord(path: string | null, fileName: string | null, fileSize: number | null = null): ArrMetadata {
  return {
    arrId: 1, tags: [], qualityProfile: "Any", monitored: true, rating: null, tmdbRating: null, rtCriticRating: null,
    dateAdded: null, path, filePath: path && fileName ? `${path}/${fileName}` : null, fileSize, sizeOnDisk: null,
    originalLanguage: null, releaseDate: null, inCinemasDate: null, runtime: null, qualityName: null,
    qualityCutoffMet: null, customFormatScore: null, downloadDate: null, firstAired: null, seasonCount: null,
    episodeCount: null, status: null, ended: null, seriesType: null, hasUnaired: null, monitoredSeasonCount: null,
    monitoredEpisodeCount: null,
  };
}

/** The 1080p instance's records: movie 1, and movie 9 it alone holds. */
const HD_ARR: ArrDataMap = {
  "100": arrRecord(`${HD_ROOT}/${FOLDER}`, HD_NAME),
  "900": arrRecord(`${HD_ROOT}/Movie 9 (2020)`, "Movie 9 (2020).mkv"),
};
/** The 4K instance's records: movie 1, and movie 8 it alone holds. */
const UHD_ARR: ArrDataMap = {
  "100": arrRecord(`${UHD_ROOT}/${FOLDER}`, UHD_NAME),
  "800": arrRecord(`${UHD_ROOT}/Movie 8 (2020)`, "Movie 8 (2020).mkv"),
};

function rules(field: string, operator: string, value: string): LifecycleRuleGroup[] {
  return [{ id: "g1", condition: "AND", rules: [{ id: "r1", field, operator, value, condition: "AND" }], groups: [] }] as unknown as LifecycleRuleGroup[];
}

async function seed() {
  const user = await createTestUser();
  const server = await createTestServer(user.id);
  const library = await createTestLibrary(server.id, { type: "MOVIE" });
  const radarr = await createTestRadarrInstance(user.id);
  await processBatch(
    [
      movie("1", MOVIE_1, "100"),
      movie("9", [version(9, `${HD_LIBRARY}/Movie 9 (2020)/Movie 9 (2020).mkv`, "mkv", "English", 5_000)], "900"),
      movie("8", [version(8, `${UHD_LIBRARY}/Movie 8 (2020)/Movie 8 (2020).mkv`, "mkv", "English", 50_000)], "800"),
    ],
    library.id, "MOVIE", new Map(), new Map(),
  );
  const item = await prisma.mediaItem.findFirstOrThrow({ where: { libraryId: library.id, ratingKey: "1" } });
  return { user, server, library, radarr, item };
}

const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id);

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
  const evaluate = (r: LifecycleRuleGroup[], serverId: string, arrData: ArrDataMap, arrInstanceId: string | null) =>
    evaluateLifecycleRules(r, "MOVIE", [serverId], arrData, undefined, {}, { matchVersions: arrInstanceId ? { arrInstanceId } : null });

  it("judges the movie on the version in the instance's movie folder, even one Phase 1 would have dropped", async () => {
    const { server, radarr, item } = await seed();
    expect(item.container).toBe("mkv");

    const mp4 = rules("container", "equals", "mp4");
    const mkv = rules("container", "equals", "mkv");
    const hd = await evaluate(mp4, server.id, HD_ARR, radarr.id);
    expect(ids(hd)).toContain(item.id);
    expect(hd.find((m) => m.id === item.id)).toMatchObject({ container: "mp4", fileSize: "8000000000" });
    expect(ids(await evaluate(mkv, server.id, HD_ARR, radarr.id))).not.toContain(item.id);

    expect(ids(await evaluate(mkv, server.id, UHD_ARR, radarr.id))).toContain(item.id);
    expect(ids(await evaluate(mp4, server.id, UHD_ARR, radarr.id))).not.toContain(item.id);
  });

  it("reads the matched version's streams", async () => {
    const { server, radarr, item } = await seed();
    const french = rules("audioLanguage", "equals", "French");
    expect(ids(await evaluate(french, server.id, HD_ARR, radarr.id))).toEqual([item.id]);
    expect(ids(await evaluate(french, server.id, UHD_ARR, radarr.id))).toEqual([]);
  });

  it("still finds a file a tool rewrote since Radarr last looked (another size, name and extension)", async () => {
    const { server, radarr, item } = await seed();
    const stale = { ...HD_ARR, "100": arrRecord(`${HD_ROOT}/${FOLDER}`, "Movie 1 (2020) [1080p] original.mkv", 9_999) };
    expect(ids(await evaluate(rules("container", "equals", "mp4"), server.id, stale, radarr.id))).toContain(item.id);
  });

  it("never judges the movie on its first version when it cannot be placed", async () => {
    const { server, radarr, item } = await seed();
    const mkv = rules("container", "equals", "mkv");
    // No record, no file.
    expect(ids(await evaluate(mkv, server.id, { "900": HD_ARR["900"] }, radarr.id))).not.toContain(item.id);
    expect(ids(await evaluate(mkv, server.id, { "100": arrRecord(`${HD_ROOT}/${FOLDER}`, null) }, radarr.id))).not.toContain(item.id);
    // A root folder nothing teaches: no mapping.
    const unmapped = { "100": arrRecord(`/other/${FOLDER}`, "unknown.mkv") };
    expect(ids(await evaluate(mkv, server.id, unmapped, radarr.id))).not.toContain(item.id);
    // Without version matching, the item's own (first version's) values, as before.
    expect(ids(await evaluate(mkv, server.id, unmapped, null))).toContain(item.id);
  });

  it("places a root folder through the mapping set on the instance", async () => {
    const { server, radarr, item } = await seed();
    const unmapped = { "100": arrRecord(`/other/${FOLDER}`, "unknown.mkv") };
    await prisma.radarrInstance.update({ where: { id: radarr.id }, data: { pathMappings: [{ radarrRoot: "/other", serverRoot: HD_LIBRARY }] } });
    expect(ids(await evaluate(rules("container", "equals", "mp4"), server.id, unmapped, radarr.id))).toContain(item.id);
  });

  it("leaves a movie with one version as it was", async () => {
    const { server, radarr, library } = await seed();
    const single = await prisma.mediaItem.findFirstOrThrow({ where: { libraryId: library.id, ratingKey: "9" } });
    expect(ids(await evaluate(rules("container", "equals", "mkv"), server.id, {}, radarr.id))).toContain(single.id);
  });
});

describe("detection and the evaluability guard", () => {
  it("refuses to evaluate, keeping the stored matches, without the instance's records", async () => {
    const { user, server, radarr, item } = await seed();
    const r = rules("container", "equals", "mkv");
    const ruleSet = await createTestRuleSet(user.id, { type: "MOVIE", rules: r, arrInstanceId: radarr.id, serverIds: [server.id] });
    await prisma.ruleMatch.create({ data: { ruleSetId: ruleSet.id, mediaItemId: item.id, itemData: { id: item.id, title: item.title } } });

    const result = await detectAndSaveMatches({ ...ruleSet, rules: r, serverIds: [server.id] } as never, [server.id]);

    expect(result.count).toBe(1);
    expect(await prisma.ruleMatch.count({ where: { ruleSetId: ruleSet.id } })).toBe(1);
  });

  it("evaluates with the instance's records and stores the version's values", async () => {
    const { user, server, radarr, item } = await seed();
    const r = rules("container", "equals", "mp4");
    const ruleSet = await createTestRuleSet(user.id, { type: "MOVIE", rules: r, arrInstanceId: radarr.id, serverIds: [server.id] });

    const result = await detectAndSaveMatches({ ...ruleSet, rules: r, serverIds: [server.id] } as never, [server.id], HD_ARR);

    expect(result.count).toBe(1);
    const match = await prisma.ruleMatch.findFirstOrThrow({ where: { ruleSetId: ruleSet.id } });
    expect(match.mediaItemId).toBe(item.id);
    expect(match.itemData).toMatchObject({ fileSize: "8000000000" });
  });

  it("records the version on the match, and counts that version's size wherever the match's file size is read", async () => {
    const { user, server, radarr, item } = await seed();
    const r = rules("container", "equals", "mp4");
    const ruleSet = await createTestRuleSet(user.id, {
      type: "MOVIE", rules: r, arrInstanceId: radarr.id, serverIds: [server.id], actionEnabled: true, actionType: "DELETE_RADARR",
    });
    await detectAndSaveMatches({ ...ruleSet, rules: r, serverIds: [server.id] } as never, [server.id], HD_ARR);
    const match = await prisma.ruleMatch.findFirstOrThrow({ where: { ruleSetId: ruleSet.id } });
    expect(match.itemData).toMatchObject({ matchedVersion: 1 });

    // The freed bytes and the pending estimate: the 1080p file, not the 4K one.
    expect(await matchedVersionFileSize(ruleSet.id, item.id)).toBe(BigInt(8_000_000_000));
    const stats = await computeDeletionStats(user.id);
    expect(stats.pendingBytes).toBe("8000000000");

    // The Pending page lists the 1080p file's values for the estimated row.
    setMockSession({ isLoggedIn: true, userId: user.id });
    const listing = await expectJson<{ groups: Array<{ items: Array<{ mediaItem: { fileSize: string | null } }> }> }>(
      await callRoute(listActions, { url: "/api/lifecycle/actions" }),
      200,
    );
    expect(listing.groups.flatMap((g) => g.items).map((i) => i.mediaItem.fileSize)).toEqual(["8000000000"]);

    // Judged on the item's first version: no version recorded, the item's own size.
    const own = await createTestRuleSet(user.id, { type: "MOVIE", rules: rules("container", "equals", "mkv"), arrInstanceId: radarr.id, serverIds: [server.id] });
    await detectAndSaveMatches({ ...own, rules: rules("container", "equals", "mkv"), serverIds: [server.id] } as never, [server.id], UHD_ARR);
    const ownMatch = await prisma.ruleMatch.findFirstOrThrow({ where: { ruleSetId: own.id, mediaItemId: item.id } });
    expect(ownMatch.itemData).not.toHaveProperty("matchedVersion");
    expect(await matchedVersionFileSize(own.id, item.id)).toBeNull();
  });

  it("refuses while the rule set's instance is disabled, only where a movie has several versions", async () => {
    const { user, server } = await seed();
    const radarr = await createTestRadarrInstance(user.id, { enabled: false });
    const r = rules("container", "equals", "mkv");
    const refused = await checkLifecycleRuleEvaluability(user.id, "MOVIE", r, [server.id], radarr.id);
    expect(refused.evaluable).toBe(false);
    expect(refused.evaluable === false && refused.reason).toContain("several versions");

    await prisma.mediaVersion.deleteMany({ where: { position: { gt: 0 } } });
    expect((await checkLifecycleRuleEvaluability(user.id, "MOVIE", r, [server.id], radarr.id)).evaluable).toBe(true);
  });
});

describe("the rule editor", () => {
  it("previews on the instance's version, reading its library", async () => {
    const { user, server, radarr, item } = await seed();
    mockFetchArr.mockResolvedValue(HD_ARR);
    setMockSession({ isLoggedIn: true, userId: user.id });

    const { result } = await expectStreamResult<{ items: Array<{ id: string; container: string }> }>(
      await callRoute(preview, {
        url: "/api/lifecycle/rules/preview", method: "POST",
        body: { type: "MOVIE", serverIds: [server.id], arrInstanceId: radarr.id, rules: rules("container", "equals", "mp4") },
      }),
    );

    expect(mockFetchArr).toHaveBeenCalled();
    expect(result.items.find((i) => i.id === item.id)?.container).toBe("mp4");
  });

  it("tests one movie on the instance's version and says which, or why not", async () => {
    const { user, server, radarr, item } = await seed();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const call = (arrData: ArrDataMap) => {
      mockFetchArr.mockResolvedValue(arrData);
      return callRoute(testItem, {
        url: "/api/lifecycle/rules/test-item", method: "POST",
        body: { mediaItemId: item.id, type: "MOVIE", serverIds: [server.id], arrInstanceId: radarr.id, rules: rules("container", "equals", "mp4") },
      });
    };

    expect(await expectJson(await call(HD_ARR), 200)).toMatchObject({ matches: true, versionMatch: { position: 1 } });
    expect(await expectJson(await call(UHD_ARR), 200)).toMatchObject({ matches: false, versionMatch: { position: 0 } });
    const none = await expectJson<{ matches: boolean; versionMatch: { unresolved: boolean; reason: string } }>(
      await call({ "100": arrRecord(`/other/${FOLDER}`, "unknown.mkv") }),
      200,
    );
    expect(none.matches).toBe(false);
    expect(none.versionMatch.unresolved).toBe(true);
    expect(none.versionMatch.reason).toContain("no path mapping for Radarr root folder /other");
    expect(mockFetchArrRecord).not.toHaveBeenCalled();
  });
});
