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
  createTestMediaStream,
} from "../../setup/test-helpers";

// Redirect prisma to test database
vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Disable in-memory cache so each test gets fresh DB results
vi.mock("@/lib/cache/memory-cache", () => {
  const noopCache = {
    get: () => undefined,
    set: () => {},
    getOrSet: async (_k: string, compute: () => Promise<unknown>) => compute(),
    invalidate: () => {},
    invalidatePrefix: () => {},
    clear: () => {},
  };
  return {
    MemoryCache: vi.fn(function () {
      return noopCache;
    }),
    appCache: noopCache,
  };
});

// Import route handler AFTER mocks
import { GET } from "@/app/api/media/distinct-values/route";

const prisma = getTestPrisma();
import { CONDITION_FIELDS } from "@/lib/conditions";

/**
 * Enumerable fields whose dropdown values come from this endpoint (as opposed
 * to hardcoded `knownValues`, or the Arr/Seerr metadata routes). Derived from
 * the registry so a newly-added enumerable field forces a value source — this
 * is the regression guard for the original "empty dropdown -> raw text input"
 * bug (seerrRequestedBy, labels, sqColor*, etc.).
 */
const ENDPOINT_SOURCED_ENUMERABLE_FIELDS = CONDITION_FIELDS.filter(
  (f) =>
    f.enumerable &&
    !f.requiresArr &&
    !f.requiresSeerr &&
    (f.knownValues?.length ?? 0) === 0,
).map((f) => f.value);

describe("GET /api/media/distinct-values", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  it("returns 401 without auth", async () => {
    const response = await callRoute(GET, {
      url: "/api/media/distinct-values",
    });
    await expectJson<{ error: string }>(response, 401);
  });

  it("emits a same-named key for every endpoint-sourced enumerable field", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });

    const response = await callRoute(GET, { url: "/api/media/distinct-values" });
    const body = await expectJson<Record<string, unknown>>(response, 200);

    // Sanity: the derived set isn't empty (would make this test vacuous).
    expect(ENDPOINT_SOURCED_ENUMERABLE_FIELDS.length).toBeGreaterThan(0);
    for (const field of ENDPOINT_SOURCED_ENUMERABLE_FIELDS) {
      expect(
        Object.prototype.hasOwnProperty.call(body, field),
        `distinct-values response is missing a value source for enumerable field "${field}"`,
      ).toBe(true);
      expect(Array.isArray(body[field]), `"${field}" should be a string[]`).toBe(true);
    }
  });

  it("returns data with authenticated session", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });

    const response = await callRoute(GET, {
      url: "/api/media/distinct-values",
    });
    const body = await expectJson<{
      resolution: string[];
      videoCodec: string[];
    }>(response, 200);

    expect(body.resolution).toEqual([]);
    expect(body.videoCodec).toEqual([]);
  });

  it("returns distinct resolution values normalized to standard labels", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    const server = await createTestServer(user.id);
    const lib = await createTestLibrary(server.id);

    await createTestMediaItem(lib.id, {
      title: "4K Movie",
      type: "MOVIE",
      resolution: "4k",
    });
    await createTestMediaItem(lib.id, {
      title: "1080p Movie",
      type: "MOVIE",
      resolution: "1080p",
    });
    await createTestMediaItem(lib.id, {
      title: "720p Movie",
      type: "MOVIE",
      resolution: "720p",
    });

    const response = await callRoute(GET, {
      url: "/api/media/distinct-values",
    });
    const body = await expectJson<{ resolution: string[] }>(response, 200);

    // Normalized to the standard labels, in their fixed order.
    expect(body.resolution).toEqual(["4K", "1080P", "720P"]);
  });

  it("returns distinct video codecs sorted alphabetically", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    const server = await createTestServer(user.id);
    const lib = await createTestLibrary(server.id);

    await createTestMediaItem(lib.id, {
      title: "H264 Movie",
      type: "MOVIE",
      videoCodec: "h264",
    });
    await createTestMediaItem(lib.id, {
      title: "HEVC Movie",
      type: "MOVIE",
      videoCodec: "hevc",
    });
    await createTestMediaItem(lib.id, {
      title: "AV1 Movie",
      type: "MOVIE",
      videoCodec: "av1",
    });

    const response = await callRoute(GET, {
      url: "/api/media/distinct-values",
    });
    const body = await expectJson<{ videoCodec: string[] }>(response, 200);

    expect(body.videoCodec).toEqual(["av1", "h264", "hevc"]);
  });

  it("returns distinct audio codecs sorted alphabetically", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    const server = await createTestServer(user.id);
    const lib = await createTestLibrary(server.id);

    await createTestMediaItem(lib.id, {
      title: "AAC Movie",
      type: "MOVIE",
      audioCodec: "aac",
    });
    await createTestMediaItem(lib.id, {
      title: "DTS Movie",
      type: "MOVIE",
      audioCodec: "dts",
    });

    const response = await callRoute(GET, {
      url: "/api/media/distinct-values",
    });
    const body = await expectJson<{ audioCodec: string[] }>(response, 200);

    expect(body.audioCodec).toEqual(["aac", "dts"]);
  });

  it("returns distinct containers sorted alphabetically", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    const server = await createTestServer(user.id);
    const lib = await createTestLibrary(server.id);

    await createTestMediaItem(lib.id, {
      title: "MKV Movie",
      type: "MOVIE",
      container: "mkv",
    });
    await createTestMediaItem(lib.id, {
      title: "MP4 Movie",
      type: "MOVIE",
      container: "mp4",
    });

    const response = await callRoute(GET, {
      url: "/api/media/distinct-values",
    });
    const body = await expectJson<{ container: string[] }>(response, 200);

    expect(body.container).toEqual(["mkv", "mp4"]);
  });

  it("returns distinct dynamic range values sorted by rank", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    const server = await createTestServer(user.id);
    const lib = await createTestLibrary(server.id);

    await createTestMediaItem(lib.id, {
      title: "SDR Movie",
      type: "MOVIE",
      dynamicRange: "SDR",
    });
    await createTestMediaItem(lib.id, {
      title: "HDR10 Movie",
      type: "MOVIE",
      dynamicRange: "HDR10",
    });
    await createTestMediaItem(lib.id, {
      title: "DV Movie",
      type: "MOVIE",
      dynamicRange: "Dolby Vision",
    });

    const response = await callRoute(GET, {
      url: "/api/media/distinct-values",
    });
    const body = await expectJson<{ dynamicRange: string[] }>(response, 200);

    // Sorted by rank descending: Dolby Vision > HDR10 > SDR
    expect(body.dynamicRange).toEqual(["Dolby Vision", "HDR10", "SDR"]);
  });

  it("aggregates labels from the JSONB labels array deduplicated", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    const server = await createTestServer(user.id);
    const lib = await createTestLibrary(server.id);

    await createTestMediaItem(lib.id, { title: "Movie 1", type: "MOVIE", labels: ["Favorites", "Kids"] });
    await createTestMediaItem(lib.id, { title: "Movie 2", type: "MOVIE", labels: ["Favorites"] });

    const response = await callRoute(GET, { url: "/api/media/distinct-values" });
    const body = await expectJson<{ labels: string[] }>(response, 200);

    // Deduped across both items.
    expect(body.labels).toEqual(["Favorites", "Kids"]);
  });

  it("aggregates stream-query color fields from streams", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    const server = await createTestServer(user.id);
    const lib = await createTestLibrary(server.id);
    const item = await createTestMediaItem(lib.id, { title: "HDR Movie", type: "MOVIE" });
    await createTestMediaStream(item.id, {
      streamType: 1,
      colorPrimaries: "bt2020",
      colorRange: "tv",
      chromaSubsampling: "4:2:0",
    });

    const response = await callRoute(GET, { url: "/api/media/distinct-values" });
    const body = await expectJson<{
      sqColorPrimaries: string[];
      sqColorRange: string[];
      sqChromaSubsampling: string[];
    }>(response, 200);

    expect(body.sqColorPrimaries).toEqual(["bt2020"]);
    expect(body.sqColorRange).toEqual(["tv"]);
    expect(body.sqChromaSubsampling).toEqual(["4:2:0"]);
  });

  it("reads only an item's own streams, not its other versions' or parts'", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    const server = await createTestServer(user.id);
    const lib = await createTestLibrary(server.id);
    const item = await createTestMediaItem(lib.id, { title: "Movie 1", type: "MOVIE" });
    await createTestMediaStream(item.id, { streamType: 2, language: "English" });
    // A second version's streams belong to its part alone (no mediaItemId).
    const version = await prisma.mediaVersion.create({ data: { mediaItemId: item.id, position: 1 } });
    const part = await prisma.mediaPart.create({ data: { versionId: version.id, position: 0 } });
    await prisma.mediaStream.createMany({
      data: [
        { mediaPartId: part.id, streamType: 2, language: "French" },
        { mediaPartId: part.id, streamType: 2, language: "German" },
        { mediaPartId: part.id, streamType: 2, language: "Italian" },
      ],
    });

    const response = await callRoute(GET, { url: "/api/media/distinct-values" });
    const body = await expectJson<{ audioLanguage: string[]; audioStreamCountMax: number | null }>(response, 200);

    expect(body.audioLanguage).toEqual(["English"]);
    expect(body.audioStreamCountMax).toBe(1);
  });

  it("returns distinct genres from JSONB arrays deduplicated", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    const server = await createTestServer(user.id);
    const lib = await createTestLibrary(server.id);

    await createTestMediaItem(lib.id, {
      title: "Movie 1",
      type: "MOVIE",
      genres: ["Action", "Sci-Fi"],
    });
    await createTestMediaItem(lib.id, {
      title: "Movie 2",
      type: "MOVIE",
      genres: ["Action", "Comedy"],
    });

    const response = await callRoute(GET, {
      url: "/api/media/distinct-values",
    });
    const body = await expectJson<{ genre: string[] }>(response, 200);

    // Sorted, with "Action" listed once.
    expect(body.genre).toEqual(["Action", "Comedy", "Sci-Fi"]);
  });

  it("returns distinct countries from JSONB arrays deduplicated", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    const server = await createTestServer(user.id);
    const lib = await createTestLibrary(server.id);

    await createTestMediaItem(lib.id, {
      title: "Movie 1",
      type: "MOVIE",
      countries: ["France", "Germany"],
    });
    await createTestMediaItem(lib.id, {
      title: "Movie 2",
      type: "MOVIE",
      countries: ["France", "Japan"],
    });

    const response = await callRoute(GET, {
      url: "/api/media/distinct-values",
    });
    const body = await expectJson<{ country: string[] }>(response, 200);

    // Sorted, with "France" listed once.
    expect(body.country).toEqual(["France", "Germany", "Japan"]);
  });

  it("returns file size min/max as strings (BigInt)", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    const server = await createTestServer(user.id);
    const lib = await createTestLibrary(server.id);

    await createTestMediaItem(lib.id, {
      title: "Small",
      type: "MOVIE",
      fileSize: BigInt("104857600"), // 100MB
    });
    await createTestMediaItem(lib.id, {
      title: "Big",
      type: "MOVIE",
      fileSize: BigInt("10737418240"), // 10GB
    });

    const response = await callRoute(GET, {
      url: "/api/media/distinct-values",
    });
    const body = await expectJson<{
      fileSizeMin: string;
      fileSizeMax: string;
    }>(response, 200);

    expect(body.fileSizeMin).toBe("104857600");
    expect(body.fileSizeMax).toBe("10737418240");
    expect(typeof body.fileSizeMin).toBe("string");
    expect(typeof body.fileSizeMax).toBe("string");
  });

  it("returns year values sorted descending", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    const server = await createTestServer(user.id);
    const lib = await createTestLibrary(server.id);

    await createTestMediaItem(lib.id, {
      title: "Old Movie",
      type: "MOVIE",
      year: 1990,
    });
    await createTestMediaItem(lib.id, {
      title: "New Movie",
      type: "MOVIE",
      year: 2024,
    });
    await createTestMediaItem(lib.id, {
      title: "Mid Movie",
      type: "MOVIE",
      year: 2010,
    });

    const response = await callRoute(GET, {
      url: "/api/media/distinct-values",
    });
    const body = await expectJson<{ year: number[] }>(response, 200);

    expect(body.year).toEqual([2024, 2010, 1990]);
  });

  it("returns null for size ranges when no items exist", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    const response = await callRoute(GET, {
      url: "/api/media/distinct-values",
    });
    const body = await expectJson<{
      fileSizeMin: string | null;
      fileSizeMax: string | null;
      durationMin: number | null;
      durationMax: number | null;
    }>(response, 200);

    expect(body.fileSizeMin).toBeNull();
    expect(body.fileSizeMax).toBeNull();
    expect(body.durationMin).toBeNull();
    expect(body.durationMax).toBeNull();
  });

  it("returns play count and rating ranges", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    const server = await createTestServer(user.id);
    const lib = await createTestLibrary(server.id);

    const { getTestPrisma } = await import("../../setup/test-db");
    const movie1 = await createTestMediaItem(lib.id, {
      title: "Movie 1",
      type: "MOVIE",
      playCount: 0,
    });
    const movie2 = await createTestMediaItem(lib.id, {
      title: "Movie 2",
      type: "MOVIE",
      playCount: 25,
    });
    await getTestPrisma().mediaItem.update({ where: { id: movie1.id }, data: { rating: 6.4 } });
    await getTestPrisma().mediaItem.update({ where: { id: movie2.id }, data: { rating: 8.7 } });

    const response = await callRoute(GET, {
      url: "/api/media/distinct-values",
    });
    const body = await expectJson<{
      playCountMin: number;
      playCountMax: number;
      ratingMin: number;
      ratingMax: number;
    }>(response, 200);

    expect(body.playCountMin).toBe(0);
    expect(body.playCountMax).toBe(25);
    expect(body.ratingMin).toBe(6.4);
    expect(body.ratingMax).toBe(8.7);
  });

  describe("watchedByUser distinct values", () => {
    it("returns the list of distinct WatchHistory usernames for the session user's servers", async () => {
      const { getTestPrisma } = await import("../../setup/test-db");
      const prisma = getTestPrisma();

      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });
      const server = await createTestServer(user.id);
      const lib = await createTestLibrary(server.id);

      const movieA = await createTestMediaItem(lib.id, { title: "A", type: "MOVIE" });
      const movieB = await createTestMediaItem(lib.id, { title: "B", type: "MOVIE" });

      await prisma.watchHistory.createMany({
        data: [
          { mediaItemId: movieA.id, mediaServerId: server.id, serverUsername: "carol", watchedAt: new Date("2024-03-01T20:00:00Z") },
          { mediaItemId: movieA.id, mediaServerId: server.id, serverUsername: "alice", watchedAt: new Date("2024-03-02T20:00:00Z") },
          // alice again: a second play must not list her twice
          { mediaItemId: movieA.id, mediaServerId: server.id, serverUsername: "alice", watchedAt: new Date("2024-03-09T20:00:00Z") },
          { mediaItemId: movieB.id, mediaServerId: server.id, serverUsername: "bob", watchedAt: new Date("2024-03-03T20:00:00Z") },
        ],
      });

      const response = await callRoute(GET, { url: "/api/media/distinct-values" });
      const body = await expectJson<{ watchedByUser: string[] }>(response, 200);

      expect(body.watchedByUser).toEqual(["alice", "bob", "carol"]);
    });

    it("returns an empty list when no WatchHistory rows exist", async () => {
      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });

      const response = await callRoute(GET, { url: "/api/media/distinct-values" });
      const body = await expectJson<{ watchedByUser: string[] }>(response, 200);

      expect(body.watchedByUser).toEqual([]);
    });

    // A `watchedByUser` rule matches only completed plays (COMPLETED_PLAY_FILTER
    // in Phase 1, completedPlaySql in Phase 2), so a user whose only rows are
    // partial Tracearr plays was offered as a value no rule could ever match.
    it("offers only users with a completed play", async () => {
      const { getTestPrisma } = await import("../../setup/test-db");
      const prisma = getTestPrisma();
      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });
      const server = await createTestServer(user.id);
      const lib = await createTestLibrary(server.id);
      const item = await createTestMediaItem(lib.id, { title: "A", type: "MOVIE" });
      const tracearr = (id: string, serverUsername: string, watched: boolean) => ({
        mediaItemId: item.id, mediaServerId: server.id, serverUsername, watchedAt: new Date("2024-03-01T20:00:00Z"),
        source: "TRACEARR", sourceEventId: id, watched,
      });
      await prisma.watchHistory.createMany({
        data: [
          // A native row: `watched` is null and it counts.
          { mediaItemId: item.id, mediaServerId: server.id, serverUsername: "alice", watchedAt: new Date("2024-03-01T20:00:00Z") },
          tracearr("e1", "bob", true),
          tracearr("e2", "bob", false),
          // Only ever abandoned partway.
          tracearr("e3", "carol", false),
          tracearr("e4", "carol", false),
        ],
      });

      const response = await callRoute(GET, { url: "/api/media/distinct-values" });
      const body = await expectJson<{ watchedByUser: string[] }>(response, 200);
      expect(body.watchedByUser).toEqual(["alice", "bob"]);
    });

  });
});
