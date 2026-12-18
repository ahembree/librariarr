import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { createTestUser, createTestServer, createTestLibrary } from "../../setup/test-helpers";
import type { MediaInfo, MediaMetadataItem, MediaStream } from "@/lib/media-server/types";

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

import { mediaColumnsOf, processBatch, versionItemColumns } from "@/lib/sync/sync-server";
import { VERSION_ITEM_COLUMNS } from "@/lib/lifecycle/version-match";
import { writeMediaVersions } from "@/lib/sync/media-versions";
import { resolveMediaResolution } from "@/lib/resolution";

const prisma = getTestPrisma();

function video(overrides: Partial<MediaStream> = {}): MediaStream {
  return {
    id: 101,
    index: 0,
    streamType: 1,
    codec: "hevc",
    width: 3840,
    height: 2160,
    bitDepth: 10,
    videoRangeType: "DOVIWithHDR10",
    DOVIPresent: true,
    DOVIProfile: 8,
    DOVILevel: 6,
    DOVIBLCompatID: 1,
    DOVIVersion: "1.0",
    colorTrc: "smpte2084",
    colorSpace: "bt2020nc",
    level: 153,
    refFrames: 1,
    codedWidth: "3840",
    codedHeight: "2160",
    ...overrides,
  };
}

function audio(overrides: Partial<MediaStream> = {}): MediaStream {
  return { id: 102, index: 1, streamType: 2, codec: "truehd", channels: 8, language: "English", audioSpatialFormat: "DolbyAtmos", ...overrides };
}

function movie(media: MediaInfo[], overrides: Partial<MediaMetadataItem> = {}): MediaMetadataItem {
  return {
    ratingKey: "100",
    key: "/library/metadata/100",
    type: "movie",
    title: "Movie 1",
    year: 2020,
    Media: media,
    ...overrides,
  };
}

const TWO_VERSIONS: MediaInfo[] = [
  {
    id: 1,
    videoResolution: "4k",
    width: 3840,
    height: 2160,
    container: "mkv",
    hasVoiceActivity: true,
    Part: [
      {
        id: 11,
        key: "/library/parts/11/file.mkv",
        file: "/media/movie-1/movie-1-4k.mkv",
        size: 60_000_000_000,
        Stream: [video(), audio(), { id: 103, streamType: 3, codec: "srt", language: "English", forced: true }, { id: 104, streamType: 4, codec: "lrc" }],
      },
    ],
  },
  {
    id: 2,
    videoResolution: "1080",
    width: 1920,
    height: 1080,
    container: "mp4",
    Part: [
      {
        id: 21,
        key: "/library/parts/21/file.mp4",
        file: "/media/movie-1/movie-1-1080p-cd1.mp4",
        size: 4_000_000_000,
        Stream: [video({ id: 201, width: 1920, height: 1080, videoRangeType: "SDR", DOVIPresent: undefined, DOVIProfile: undefined }), audio({ id: 202, codec: "aac", channels: 2, audioSpatialFormat: undefined })],
      },
      {
        id: 22,
        key: "/library/parts/22/file.mp4",
        file: "/media/movie-1/movie-1-1080p-cd2.mp4",
        size: 3_000_000_000,
        Stream: [video({ id: 211, width: 1920, height: 1080, videoRangeType: "SDR", DOVIPresent: undefined, DOVIProfile: undefined })],
      },
    ],
  },
];

async function setup() {
  const user = await createTestUser();
  const server = await createTestServer(user.id);
  const library = await createTestLibrary(server.id, { type: "MOVIE" });
  return { library };
}

async function sync(libraryId: string, items: MediaMetadataItem[]) {
  await processBatch(items, libraryId, "MOVIE", new Map(), new Map());
  return prisma.mediaItem.findFirstOrThrow({
    where: { libraryId, ratingKey: items[0].ratingKey },
    include: {
      streams: { orderBy: { streamType: "asc" } },
      versions: { orderBy: { position: "asc" }, include: { parts: { orderBy: { position: "asc" }, include: { streams: { orderBy: { streamType: "asc" } } } } } },
    },
  });
}

describe("processBatch — every version, part and stream", () => {
  beforeEach(async () => {
    await cleanDatabase();
  });

  afterAll(async () => {
    await cleanDatabase();
    await disconnectTestDb();
  });

  it("stores every version and part, and gives the item only its first part's video, audio and subtitle streams", async () => {
    const { library } = await setup();
    const item = await sync(library.id, [movie(TWO_VERSIONS)]);

    expect(item.versions).toHaveLength(2);
    expect(item.versions[0]).toMatchObject({ position: 0, serverMediaId: "1", resolution: resolveMediaResolution("4k", 3840, 2160), container: "mkv", hasVoiceActivity: true, dynamicRange: "Dolby Vision" });
    expect(item.versions[1]).toMatchObject({ position: 1, serverMediaId: "2", resolution: resolveMediaResolution("1080", 1920, 1080), container: "mp4", dynamicRange: "SDR" });
    expect(item.versions[1].parts.map((p) => [p.position, p.file, p.size])).toEqual([
      [0, "/media/movie-1/movie-1-1080p-cd1.mp4", BigInt(4_000_000_000)],
      [1, "/media/movie-1/movie-1-1080p-cd2.mp4", BigInt(3_000_000_000)],
    ]);
    expect(item.versions[0].parts[0]).toMatchObject({ serverPartId: "11", key: "/library/parts/11/file.mkv", size: BigInt(60_000_000_000) });

    // The item's own streams: first version, first part, types 1–3.
    expect(item.streams.map((s) => s.streamType)).toEqual([1, 2, 3]);
    // The part holds all of its streams, lyrics included.
    expect(item.versions[0].parts[0].streams.map((s) => s.streamType)).toEqual([1, 2, 3, 4]);
    expect(item.versions[0].parts[0].streams.find((s) => s.streamType === 4)?.mediaItemId).toBeNull();
    expect(item.versions[1].parts.flatMap((p) => p.streams).every((s) => s.mediaItemId === null)).toBe(true);
    expect(await prisma.mediaStream.count()).toBe(4 + 2 + 1);
  });

  it("stores every column version matching may replace, and only those", () => {
    expect(Object.keys(mediaColumnsOf(undefined)).sort()).toEqual([...VERSION_ITEM_COLUMNS].sort());
  });

  it("stores what each version's item columns would be, the first version's being the item's own", async () => {
    const { library } = await setup();
    const item = await sync(library.id, [movie(TWO_VERSIONS)]);
    const row = await prisma.mediaItem.findUniqueOrThrow({ where: { id: item.id } });
    const first = item.versions[0].itemColumns as Record<string, unknown>;
    expect(first).toMatchObject({
      resolution: row.resolution,
      videoCodec: row.videoCodec,
      dynamicRange: row.dynamicRange,
      audioProfile: row.audioProfile,
      container: row.container,
      fileSize: row.fileSize?.toString(),
      filePath: row.filePath,
    });
    expect(item.versions[1].itemColumns).toMatchObject({
      resolution: resolveMediaResolution("1080", 1920, 1080),
      audioCodec: "aac",
      audioChannels: 2,
      dynamicRange: "SDR",
      container: "mp4",
      fileSize: "4000000000",
      filePath: "/media/movie-1/movie-1-1080p-cd1.mp4",
    });
  });

  it("stores the Dolby Vision profile and the rest of the stream detail", async () => {
    const { library } = await setup();
    const item = await sync(library.id, [movie(TWO_VERSIONS)]);
    const videoStream = item.streams.find((s) => s.streamType === 1);
    expect(videoStream).toMatchObject({
      serverStreamId: "101",
      doviPresent: true,
      doviProfile: 8,
      doviLevel: 6,
      doviBlCompatId: 1,
      doviVersion: "1.0",
      colorTrc: "smpte2084",
      colorSpace: "bt2020nc",
      level: 153,
      refFrames: 1,
      codedWidth: 3840,
      codedHeight: 2160,
    });
    expect(item.streams.find((s) => s.streamType === 2)).toMatchObject({ audioSpatialFormat: "DolbyAtmos" });
    expect(item.streams.find((s) => s.streamType === 3)).toMatchObject({ forced: true });
  });

  it("replaces the stored versions on the next read, and drops streams stored before parts were", async () => {
    const { library } = await setup();
    const first = await sync(library.id, [movie(TWO_VERSIONS)]);
    await prisma.mediaStream.create({ data: { mediaItemId: first.id, streamType: 2, codec: "legacy" } });

    const item = await sync(library.id, [movie([TWO_VERSIONS[1]])]);
    expect(item.versions).toHaveLength(1);
    expect(item.versions[0].serverMediaId).toBe("2");
    expect(item.streams.map((s) => s.codec)).toEqual(["hevc", "aac"]);
    expect(await prisma.mediaVersion.count()).toBe(1);
    expect(await prisma.mediaPart.count()).toBe(2);
    expect(await prisma.mediaStream.count()).toBe(3);
  });

  it("keeps what was stored when the item comes from a listing without streams", async () => {
    const { library } = await setup();
    await sync(library.id, [movie(TWO_VERSIONS)]);
    const listingOnly: MediaInfo[] = TWO_VERSIONS.map((m) => ({ ...m, Part: m.Part?.map((p) => ({ ...p, Stream: undefined })) }));
    const item = await sync(library.id, [movie(listingOnly, { detailIncomplete: true })]);
    expect(item.versions).toHaveLength(2);
    expect(item.streams).toHaveLength(3);
  });

  it("lets concurrent writers of one item all finish, leaving one set of versions", async () => {
    const { library } = await setup();
    const { id } = await sync(library.id, [movie(TWO_VERSIONS)]);
    const entries = (media: MediaInfo[]) => [{ mediaItemId: id, item: movie(media) }];
    // Eight at once, so some overlap whatever the timing.
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        writeMediaVersions(entries(i % 2 === 0 ? TWO_VERSIONS : [TWO_VERSIONS[1]]), versionItemColumns, new Date()),
      ),
    );
    const counts = await prisma.mediaVersion.groupBy({ by: ["position"], _count: true, where: { mediaItemId: id } });
    expect(counts.every((c) => c._count === 1)).toBe(true);
    expect(await prisma.mediaStream.count({ where: { mediaItemId: id, streamType: 1 } })).toBe(1);
  });

  it("removes NUL from server text rather than failing the batch", async () => {
    const { library } = await setup();
    const withNul: MediaInfo[] = [{ id: 1, Part: [{ id: 11, key: "/k", Stream: [video({ title: "Main\u0000" })] }] }];
    const item = await sync(library.id, [movie(withNul, { Image: [{ type: "coverPoster", url: "/u", alt: "A\u0000B" }] })]);
    expect(item.streams[0].title).toBe("Main");
    const stored = await prisma.mediaItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(stored.images).toEqual([{ type: "coverPoster", url: "/u", alt: "AB" }]);
  });

  it("removes versions, parts and streams with their item", async () => {
    const { library } = await setup();
    const item = await sync(library.id, [movie(TWO_VERSIONS)]);
    await prisma.mediaItem.delete({ where: { id: item.id } });
    expect(await prisma.mediaVersion.count()).toBe(0);
    expect(await prisma.mediaPart.count()).toBe(0);
    expect(await prisma.mediaStream.count()).toBe(0);
  });

  it("stores the rest of the item metadata", async () => {
    const { library } = await setup();
    const item = await sync(library.id, [
      movie(TWO_VERSIONS, {
        guid: "plex://movie/0001",
        banner: "/library/metadata/100/banner/1",
        hero: "/library/metadata/100/hero/1",
        theme: "/library/metadata/100/theme/1",
        primaryExtraKey: "/library/metadata/900",
        Image: [{ type: "coverPoster", url: "/library/metadata/100/thumb/1", alt: "Movie 1" }],
        Rating: [{ image: "imdb://image.rating", value: 7.5, type: "audience" }],
        Genre: [{ id: 5, tag: "Drama", filter: "genre=5" }],
      }),
    ]);
    const stored = await prisma.mediaItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(stored).toMatchObject({
      guid: "plex://movie/0001",
      bannerUrl: "/library/metadata/100/banner/1",
      heroUrl: "/library/metadata/100/hero/1",
      themeUrl: "/library/metadata/100/theme/1",
      primaryExtraKey: "/library/metadata/900",
      images: [{ type: "coverPoster", url: "/library/metadata/100/thumb/1", alt: "Movie 1" }],
      ratings: [{ image: "imdb://image.rating", value: 7.5, type: "audience" }],
      tagDetails: { genres: [{ id: 5, tag: "Drama", filter: "genre=5" }] },
    });
  });
});
