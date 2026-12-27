/**
 * An item's versions end to end: both syncs store them, a row from before they
 * were stored is counted from the listing, and the listing, detail, filter,
 * totals and rule paths read them.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import {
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
vi.mock("@/lib/image-cache/image-cache", () => ({
  invalidateCachedUrls: vi.fn(async () => {}),
  normalizeCacheUrl: (u: string | null) => u ?? "",
}));
vi.mock("@/lib/events/event-bus", () => ({ eventBus: { emit: vi.fn() } }));
vi.mock("@/lib/sync/sync-watch-history", () => ({ syncWatchHistory: vi.fn(async () => ({ count: 0 })) }));


const fake = vi.hoisted(() => ({
  plex: true,
  libraries: [] as Array<{ key: string; title: string; type: string }>,
  /** Section key → the items a full sync lists. */
  catalog: {} as Record<string, Array<Record<string, unknown> & { ratingKey: string }>>,
  /** Section key → the shows a full sync lists. */
  shows: {} as Record<string, Array<Record<string, unknown> & { ratingKey: string }>>,
  /** ratingKey → what a per-item fetch returns; a function may throw. */
  metadata: {} as Record<string, unknown>,
  fetched: [] as string[],
  personExternalIds: null as null | ((ids: string[]) => Map<string, { tmdbId?: string; imdbId?: string }>),
}));

vi.mock("@/lib/media-server/factory", async () => {
  const { MediaItemNotFoundError } = await import("@/lib/media-server/client");
  const { PlexClient } = await import("@/lib/plex/client");
  return {
    createMediaServerClient: vi.fn(() => {
      const methods: Record<string, unknown> = {
        bulkListingIncomplete: fake.plex,
        testConnection: async () => ({ ok: true }),
        getLibraries: async () => fake.libraries,
        getLibraryShows: async (section: string) => (fake.shows[section] ?? []).map((s) => structuredClone(s)),
        getLibraryItemsPage: async (section: string, _t: string, offset: number, limit: number) => {
          const all = fake.catalog[section] ?? [];
          return { items: all.slice(offset, offset + limit).map((i) => structuredClone(i)), total: all.length };
        },
        getItemMetadata: async (rk: string) => {
          fake.fetched.push(rk);
          const m = fake.metadata[rk];
          if (typeof m === "function") return (m as () => unknown)();
          if (m) return structuredClone(m);
          throw new MediaItemNotFoundError(rk);
        },
      };
      if (fake.plex) {
        methods.getWatchlistGuids = async () => null;
        return Object.assign(Object.create(PlexClient.prototype), methods);
      }
      methods.getPersonExternalIds = async (ids: string[]) => (fake.personExternalIds ? fake.personExternalIds(ids) : new Map());
      return methods;
    }),
  };
});

import { setMockSession } from "../../setup/mock-session";
import { callRoute, callRouteWithParams, expectJson } from "../../setup/test-helpers";
import { syncMediaServer } from "@/lib/sync/sync-server";
import { syncMediaServerItems } from "@/lib/sync/sync-incremental";
import { countPendingVersions } from "@/lib/sync/item-versions";
import { checkLifecycleRuleEvaluability, checkVersionsCompleteness } from "@/lib/lifecycle/evaluability";
import { evaluateLifecycleRules } from "@/lib/rules/lifecycle-engine";
import { getDistinctValues } from "@/lib/media/distinct-values";
import { computeLibraryStats } from "@/lib/media/library-stats";
import { appCache } from "@/lib/cache/memory-cache";
import { GET as moviesGet } from "@/app/api/media/movies/route";
import { GET as groupedGet } from "@/app/api/media/series/grouped/route";
import { GET as itemGet } from "@/app/api/media/[id]/route";
import type { MediaVersion, VersionSummary } from "@/lib/media/versions";
import type { ConditionGroup } from "@/lib/conditions/types";

const prisma = getTestPrisma();

const UHD = {
  id: 1, videoResolution: "4k", videoCodec: "hevc", audioCodec: "truehd", container: "mkv", duration: 7_200_000,
  Part: [{ id: 1, file: "/m/Movie 1 (2000) Extended 2160p.mkv", size: 3000 }],
};
const HD = {
  id: 2, videoResolution: "1080", videoCodec: "h264", audioCodec: "aac", container: "mp4", duration: 6_600_000,
  Part: [{ id: 2, file: "/m/Movie 1 (2000) Theatrical 1080p.mkv", size: 1000 }],
};

function movie(rk: string, media: unknown[], extra: Record<string, unknown> = {}) {
  return {
    ratingKey: rk, key: `/library/metadata/${rk}`, type: "movie", title: `Movie ${rk}`, year: 2000,
    librarySectionID: 1, updatedAt: 1_700_000_000, Guid: [{ id: `tmdb://${rk}` }], Media: media, ...extra,
  };
}

/** A server whose listing and per-item reads answer `items`. */
function serve(items: ReturnType<typeof movie>[]) {
  fake.libraries = [{ key: "1", title: "Movies", type: "movie" }];
  fake.catalog = { "1": items };
  fake.metadata = Object.fromEntries(items.map((i) => [i.ratingKey, i]));
}

async function makeServer(type: "PLEX" | "JELLYFIN" = "PLEX") {
  fake.plex = type === "PLEX";
  const user = await createTestUser();
  setMockSession({ userId: user.id, isLoggedIn: true });
  return { user, server: await createTestServer(user.id, { type }) };
}

const run = (serverId: string) => syncMediaServer(serverId, undefined, { skipWatchHistory: true });

const stored = (title = "Movie 1") =>
  prisma.mediaItem.findFirstOrThrow({ where: { title }, include: { versions: { orderBy: { position: "asc" } } } });

type ListRow = { title: string; resolution: string; totalFileSize: string | null; versionCount: number; versions: VersionSummary[] };
async function listMovies(searchParams: Record<string, string> = {}) {
  const body = await expectJson<{ items: ListRow[] }>(await callRoute(moviesGet, { url: "/api/media/movies", searchParams }), 200);
  return body.items;
}

beforeEach(async () => {
  await cleanDatabase();
  appCache.clear();
  fake.plex = true;
  fake.libraries = [];
  fake.catalog = {};
  fake.shows = {};
  fake.metadata = {};
  fake.fetched = [];
});
afterAll(async () => {
  await disconnectTestDb();
});

describe("storing versions", () => {
  it.each(["PLEX", "JELLYFIN"] as const)("the full sync of a %s server stores each file, the first as the main one", async (type) => {
    const { server } = await makeServer(type);
    serve([movie("1", [UHD, HD]), movie("2", [HD])]);
    await run(server.id);

    const item = await stored();
    expect(item).toMatchObject({
      resolution: "4k", videoCodec: "hevc", fileSize: BigInt(3000),
      versionCount: 2, totalFileSize: BigInt(4000), edition: "Extended",
    });
    expect(item.versions.map((v) => [v.position, v.resolution, v.edition, v.fileSize])).toEqual([
      [0, "4k", "Extended", BigInt(3000)], [1, "1080", "Theatrical", BigInt(1000)],
    ]);
    const single = await stored("Movie 2");
    expect(single).toMatchObject({ versionCount: 1, totalFileSize: null, versions: [] });
  });

  it("stores each version's own tracks and file facts", async () => {
    const { server } = await makeServer();
    const stream = (streamType: number, extra: Record<string, unknown>) => ({ id: 1, streamType, ...extra });
    const withStreams = (media: typeof UHD, streams: unknown[]) => ({
      ...media, videoFrameRate: "24p", Part: [{ ...media.Part[0], Stream: streams }],
    });
    serve([movie("1", [
      withStreams(UHD, [stream(1, { codec: "hevc" }), stream(2, { language: "English", codec: "truehd" })]),
      withStreams(HD, [stream(2, { language: "French\0", codec: "aac", bitrate: 640 }), stream(4, { codec: "lrc" })]),
    ])]);
    await run(server.id);

    const { versions } = await stored();
    expect(versions[1]).toMatchObject({ videoFrameRate: "24p", audioBitrate: 640 });
    expect(versions.map((v) => (v.streams as Array<{ streamType: number; language: string | null }>).map((t) => [t.streamType, t.language]))).toEqual([
      [[1, null], [2, "English"]],
      [[2, "French"]],
    ]);
    // The item's own rows stay the main version's.
    expect(await prisma.mediaStream.count()).toBe(2);
  });

  it("a later sync follows a version added or removed on an item otherwise unchanged", async () => {
    const { server } = await makeServer();
    serve([movie("1", [UHD])]);
    await run(server.id);
    expect((await stored()).versions).toHaveLength(0);

    serve([movie("1", [UHD, HD])]);
    await run(server.id);
    expect((await stored()).versions).toHaveLength(2);

    serve([movie("1", [HD])]);
    await run(server.id);
    expect(await stored()).toMatchObject({ versionCount: 1, resolution: "1080", totalFileSize: null, versions: [] });
  });

  it("stores an item with its versions or not at all, so a failed write is made up by the next sync", async () => {
    const { server } = await makeServer();
    serve([movie("1", [UHD])]);
    await run(server.id);
    serve([movie("1", [UHD, HD])]);
    await prisma.$executeRawUnsafe(`ALTER TABLE "MediaItemVersion" ADD CONSTRAINT "test_refuse" CHECK (false)`);
    try {
      await run(server.id).catch(() => undefined);
    } finally {
      await prisma.$executeRawUnsafe(`ALTER TABLE "MediaItemVersion" DROP CONSTRAINT "test_refuse"`);
    }
    expect(await stored()).toMatchObject({ versionCount: 1, versions: [] });

    await run(server.id);
    expect(await stored()).toMatchObject({ versionCount: 2, versions: [{ resolution: "4k" }, { resolution: "1080" }] });
  });

  it("counts a row from before versions were stored, reading again only one with several", async () => {
    const { user, server } = await makeServer();
    serve([movie("1", [UHD, HD]), movie("2", [HD])]);
    await run(server.id);
    await prisma.mediaItemVersion.deleteMany();
    await prisma.mediaItem.updateMany({ data: { versionCount: null, edition: null, totalFileSize: null } });
    expect(await countPendingVersions(user.id, "MOVIE")).toEqual([{ name: server.name, pending: 2 }]);

    fake.fetched = [];
    await run(server.id);
    expect(fake.fetched).toEqual(["1"]);
    expect((await stored()).versions).toHaveLength(2);
    expect(await stored("Movie 2")).toMatchObject({ versionCount: 1, edition: "Theatrical" });
    expect(await countPendingVersions(user.id, "MOVIE")).toEqual([]);
  });

  it("the incremental sync replaces the stored set", async () => {
    const { server } = await makeServer();
    serve([movie("1", [UHD, HD])]);
    await run(server.id);
    serve([movie("1", [HD, UHD])]);
    await syncMediaServerItems(server.id, ["1"], []);
    expect((await stored()).versions.map((v) => v.resolution)).toEqual(["1080", "4k"]);
    expect((await stored()).resolution).toBe("1080");
  });
});

describe("reading versions", () => {
  async function synced() {
    const made = await makeServer();
    serve([movie("1", [UHD, HD]), movie("2", [HD])]);
    await run(made.server.id);
    appCache.clear();
    return made;
  }

  it("a listing row carries what its chips show of every version", async () => {
    await synced();
    const [one, two] = await listMovies();
    expect(one).toMatchObject({ resolution: "4k", versionCount: 2, totalFileSize: "4000" });
    expect(one.versions.map((v) => v.resolution).sort()).toEqual(["1080", "4k"]);
    expect(two).toMatchObject({ versionCount: 1, totalFileSize: null, versions: [] });
  });

  it("filters match any one version, never a mix of two", async () => {
    await synced();
    const found = async (params: Record<string, string>) => (await listMovies(params)).map((i) => i.title);
    expect(await found({ resolution: "4K" })).toEqual(["Movie 1"]);
    expect(await found({ resolution: "1080P" })).toEqual(["Movie 1", "Movie 2"]);
    expect(await found({ resolution: "1080P", videoCodec: "h264" })).toEqual(["Movie 1", "Movie 2"]);
    expect(await found({ resolution: "1080P", videoCodec: "hevc" })).toEqual([]);
    expect(await found({ edition: "Extended" })).toEqual(["Movie 1"]);
    expect(await found({ multipleVersions: "true" })).toEqual(["Movie 1"]);
    expect(await found({ multipleVersions: "false" })).toEqual(["Movie 2"]);
  });

  it("the filter lists offer every version's values", async () => {
    const { user } = await synced();
    const values = await getDistinctValues(user.id, "library");
    expect(values.edition).toEqual(["Extended", "Theatrical"]);
    expect(values.videoCodec).toEqual(["h264", "hevc"]);

    await prisma.mediaItemVersion.updateMany({
      where: { position: 1 },
      data: { videoFrameRate: "PAL", aspectRatio: "1.33", scanType: "interlaced", audioSamplingRate: 44100 },
    });
    appCache.clear();
    expect(await getDistinctValues(user.id, "library")).toMatchObject({
      videoFrameRate: ["PAL"], aspectRatio: ["1.33"], scanType: ["interlaced"], audioSamplingRate: [44100],
    });
  });

  it("sorts by versions with the empty editions last", async () => {
    await synced();
    expect((await listMovies({ sortBy: "versionCount", sortOrder: "asc" })).map((i) => i.title)).toEqual(["Movie 2", "Movie 1"]);
    expect((await listMovies({ sortBy: "edition", sortOrder: "desc" })).map((i) => i.title)).toHaveLength(2);
  });

  it("the detail record lists the item's versions, then its copies'", async () => {
    const { user } = await synced();
    const item = await stored();
    const other = await createTestServer(user.id, { name: "Server B" });
    const library = await createTestLibrary(other.id, { type: "MOVIE", title: "4K Movies" });
    const copy = await createTestMediaItem(library.id, { title: "Movie 1", resolution: "720" });
    await prisma.mediaItem.update({ where: { id: copy.id }, data: { dedupKey: item.dedupKey, dedupCanonical: false } });

    const { item: body } = await expectJson<{ item: { totalFileSize: string; versions: VersionSummary[]; allVersions: MediaVersion[] } }>(
      await callRouteWithParams(itemGet, { id: item.id }, { url: `/api/media/${item.id}` }), 200,
    );
    expect(body.totalFileSize).toBe("4000");
    expect(body.versions).toHaveLength(2);
    expect(body.allVersions.map((v) => [v.resolution, v.edition, v.isMain, v.mediaItemId, v.serverName])).toEqual([
      ["4k", "Extended", true, item.id, expect.any(String)],
      ["1080", "Theatrical", false, item.id, expect.any(String)],
      ["720", null, true, copy.id, "Server B"],
    ]);
  });

  it("size totals count every version", async () => {
    const { server } = await synced();
    const stats = await computeLibraryStats([server.id], false);
    expect(JSON.stringify(stats, (_, v) => (typeof v === "bigint" ? v.toString() : v))).toContain('"5000"');

    const shows = await createTestLibrary(server.id, { type: "SERIES", key: "s" });
    const ep = await createTestMediaItem(shows.id, {
      type: "SERIES", title: "Ep", parentTitle: "Show 1", seriesKey: "tvdb:1", seasonNumber: 1, episodeNumber: 1, fileSize: BigInt(10),
    });
    await prisma.mediaItem.update({ where: { id: ep.id }, data: { totalFileSize: BigInt(25), versionCount: 2 } });
    const body = await expectJson<{ series: Array<{ totalSize: string }> }>(
      await callRoute(groupedGet, { url: "/api/media/series/grouped" }), 200,
    );
    expect(body.series[0].totalSize).toBe("25");
  });
});

describe("rules", () => {
  const rules = (field: string, operator: string, value: string, negate = false): ConditionGroup[] => [
    { id: "g", condition: "AND", rules: [{ id: "r", field, operator, value, condition: "AND", negate }], groups: [] } as never,
  ];
  const matched = async (serverId: string, group: ConditionGroup[]) =>
    ((await evaluateLifecycleRules(group as never, "MOVIE", [serverId])) as Array<{ title: string }>).map((i) => i.title).sort();

  it("judge the main version, and count and name the versions", async () => {
    const { server } = await makeServer();
    serve([movie("1", [UHD, HD]), movie("2", [HD])]);
    await run(server.id);
    expect(await matched(server.id, rules("resolution", "equals", "1080P"))).toEqual(["Movie 2"]);
    expect(await matched(server.id, rules("versionCount", "greaterThan", "1"))).toEqual(["Movie 1"]);
    expect(await matched(server.id, rules("edition", "equals", "Theatrical"))).toEqual(["Movie 2"]);
  });

  it("wait until a sync has counted every item, and never match an uncounted one", async () => {
    const { user, server } = await makeServer();
    serve([movie("1", [UHD, HD])]);
    await run(server.id);
    const evaluability = () => checkLifecycleRuleEvaluability(user.id, "MOVIE", rules("edition", "isNull", ""), [server.id]);
    expect(await evaluability()).toMatchObject({ evaluable: true });

    await prisma.mediaItem.updateMany({ data: { versionCount: null } });
    expect(await evaluability()).toMatchObject({ evaluable: false, permanent: false, reason: expect.stringContaining("versions") });
    expect(await checkVersionsCompleteness(user.id, "MOVIE", ["another-server"])).toEqual({ complete: true });
    expect(await matched(server.id, rules("versionCount", "lessThan", "2"))).toEqual([]);
    expect(await matched(server.id, rules("versionCount", "greaterThan", "1", true))).toEqual([]);
  });
});

describe("the detail page's versions", () => {
  it("leaves out items that only share a key unrelated items share", async () => {
    const { server } = await makeServer();
    const library = await createTestLibrary(server.id, { type: "SERIES" });
    const [first] = await Promise.all(["Special 1", "Special 2"].map((title) =>
      createTestMediaItem(library.id, { type: "SERIES", title, parentTitle: "Show 1", resolution: "1080" })));
    await prisma.mediaItem.updateMany({ data: { dedupKey: "series:tvdb:70:s1e0" } });
    const { item } = await expectJson<{ item: { allVersions: MediaVersion[] } }>(
      await callRouteWithParams(itemGet, { id: first.id }, { url: `/api/media/${first.id}` }), 200);
    expect(item.allVersions.map((v) => v.mediaItemId)).toEqual([first.id]);
  });
});
