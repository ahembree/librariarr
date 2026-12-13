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
  createTestSeerrInstance,
  createTestExternalId,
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

const mockGetRequests = vi.fn();
const mockGetMovie = vi.fn();
const mockGetTvShow = vi.fn();
const detailLookupUrls: string[] = [];

vi.mock("@/lib/seerr/seerr-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/seerr/seerr-client")>()),
  SeerrClient: vi.fn().mockImplementation(function (url: string) {
    return {
      getRequests: mockGetRequests,
      getMovie: (id: number) => {
        detailLookupUrls.push(url);
        return mockGetMovie(id);
      },
      getTvShow: mockGetTvShow,
    };
  }),
}));

import { GET } from "@/app/api/seerr/users/[userKey]/requests/route";
import { appCache } from "@/lib/cache/memory-cache";

// Seerr is TMDB-based: every request's media carries a tmdbId, and a TV
// request's tvdbId may be null (or 0 when Seerr could not match the show).
function makeRequest(
  id: number,
  type: "movie" | "tv",
  requestedBy: { id: number; username: string; plexUsername?: string | null; email?: string },
  media: { tmdbId: number; tvdbId?: number | null; status?: number; status4k?: number },
  overrides?: { createdAt?: string; status?: number; is4k?: boolean }
) {
  return {
    id,
    type,
    status: overrides?.status ?? 2,
    media: {
      id,
      tmdbId: media.tmdbId,
      tvdbId: media.tvdbId ?? null,
      status: media.status ?? 5,
      status4k: media.status4k ?? 1,
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    },
    createdAt: overrides?.createdAt ?? "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    requestedBy: {
      id: requestedBy.id,
      email: requestedBy.email ?? `${requestedBy.username}@test.com`,
      username: requestedBy.username,
      plexUsername: requestedBy.plexUsername ?? null,
    },
    modifiedBy: null,
    is4k: overrides?.is4k ?? false,
    serverId: 0,
    profileId: 0,
    rootFolder: "/",
  };
}

describe("GET /api/seerr/users/[userKey]/requests", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
    appCache.clear();
    vi.clearAllMocks();
    detailLookupUrls.length = 0;
    mockGetRequests.mockResolvedValue({
      pageInfo: { page: 1, pages: 1, results: 0 },
      results: [],
    });
    mockGetMovie.mockResolvedValue({
      id: 0,
      title: "Mock Movie",
      originalTitle: "",
      posterPath: "/mock.jpg",
      backdropPath: null,
      overview: "",
      releaseDate: "2023-01-01",
    });
    mockGetTvShow.mockResolvedValue({
      id: 0,
      name: "Mock Show",
      originalName: "",
      posterPath: "/mock.jpg",
      backdropPath: null,
      overview: "",
      firstAirDate: "2023-01-01",
    });
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  it("returns 401 without auth", async () => {
    const res = await callRouteWithParams(GET, { userKey: "alice" });
    expect(await expectJson(res, 401)).toEqual({ error: "Unauthorized" });
    expect(mockGetRequests).not.toHaveBeenCalled();
  });

  it("returns empty when user has no Seerr instances", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });

    const body = await expectJson(await callRouteWithParams(GET, { userKey: "alice" }), 200);
    expect(body).toEqual({ user: null, partial: false, requests: [] });
    expect(mockGetRequests).not.toHaveBeenCalled();
  });

  it("filters requests to the matching userKey only", async () => {
    const user = await createTestUser();
    await createTestSeerrInstance(user.id);
    setMockSession({ userId: user.id, isLoggedIn: true });

    mockGetRequests.mockResolvedValueOnce({
      pageInfo: { page: 1, pages: 1, results: 3 },
      results: [
        makeRequest(1, "movie", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 100 }),
        makeRequest(2, "movie", { id: 2, username: "bob", plexUsername: "bob" }, { tmdbId: 101 }),
        makeRequest(3, "tv", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 1396, tvdbId: 81189 }),
      ],
    });

    const body = await expectJson<{
      user: { seerrUsername: string; plexUsername: string | null; avatar: string | null };
      requests: { seerrId: number; type: string }[];
    }>(await callRouteWithParams(GET, { userKey: "alice" }), 200);

    expect(body.user).toEqual({ seerrUsername: "alice", plexUsername: "alice", mediaUsername: "alice", avatar: null });
    expect(body.requests).toHaveLength(2);
    expect(body.requests.map((r) => r.seerrId).sort()).toEqual([1, 3]);
  });

  it("resolves movie requests to library MediaItems via TMDB id", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    const library = await createTestLibrary(server.id, { type: "MOVIE" });
    const movie = await createTestMediaItem(library.id, {
      type: "MOVIE",
      title: "The Matrix",
      year: 1999,
    });
    const prisma = getTestPrisma();
    await prisma.mediaItem.update({
      where: { id: movie.id },
      data: { dedupKey: "movie-dedup-1" },
    });
    await createTestExternalId(movie.id, "TMDB", "603");

    await createTestSeerrInstance(user.id);
    setMockSession({ userId: user.id, isLoggedIn: true });

    mockGetRequests.mockResolvedValueOnce({
      pageInfo: { page: 1, pages: 1, results: 1 },
      results: [
        makeRequest(1, "movie", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 603 }),
      ],
    });

    const body = await expectJson<{
      requests: {
        title: string;
        year: number | null;
        posterUrl: string;
        mediaItem: { id: string; route: string } | null;
      }[];
    }>(await callRouteWithParams(GET, { userKey: "alice" }), 200);

    expect(body.requests).toHaveLength(1);
    expect(body.requests[0].title).toBe("The Matrix");
    expect(body.requests[0].year).toBe(1999);
    expect(body.requests[0].mediaItem).toEqual({ id: movie.id, route: "movie" });
    expect(body.requests[0].posterUrl).toBe(`/api/media/${movie.id}/image`);
    // Should not fall back to Seerr API since it's in library
    expect(mockGetMovie).not.toHaveBeenCalled();
  });

  it("resolves series via any canonical episode's id (Librariarr stores only episodes)", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    const library = await createTestLibrary(server.id, { type: "SERIES" });
    const prisma = getTestPrisma();

    // Two episodes only (mirrors how sync stores TV libraries — no show-level row)
    const ep1 = await createTestMediaItem(library.id, {
      type: "SERIES",
      title: "Pilot",
      parentTitle: "Breaking Bad",
      seriesKey: "tvdb:81189",
      seasonNumber: 1,
      episodeNumber: 1,
    });
    const ep2 = await createTestMediaItem(library.id, {
      type: "SERIES",
      title: "Cat's in the Bag",
      parentTitle: "Breaking Bad",
      seriesKey: "tvdb:81189",
      seasonNumber: 1,
      episodeNumber: 2,
    });
    await prisma.mediaItem.update({
      where: { id: ep1.id },
      data: { dedupKey: "bb-s01e01" },
    });
    await prisma.mediaItem.update({
      where: { id: ep2.id },
      data: { dedupKey: "bb-s01e02" },
    });
    await createTestExternalId(ep1.id, "TVDB", "81189");
    await createTestExternalId(ep2.id, "TVDB", "81189");

    await createTestSeerrInstance(user.id);
    setMockSession({ userId: user.id, isLoggedIn: true });

    mockGetRequests.mockResolvedValueOnce({
      pageInfo: { page: 1, pages: 1, results: 1 },
      results: [
        makeRequest(1, "tv", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 1396, tvdbId: 81189 }),
      ],
    });

    const body = await expectJson<{
      requests: {
        title: string;
        seriesKey: string | null;
        mediaItem: { id: string; route: string } | null;
        posterUrl: string;
        watch: { episodesAvailable: number; episodesWatched: number };
      }[];
    }>(await callRouteWithParams(GET, { userKey: "alice" }), 200);

    expect(body.requests).toHaveLength(1);
    expect(body.requests[0].title).toBe("Breaking Bad");
    expect(body.requests[0].seriesKey).toBe("tvdb:81189");
    // Link target is the first canonical episode (sorted by S01E01)
    expect(body.requests[0].mediaItem).toEqual({ id: ep1.id, route: "show" });
    expect(body.requests[0].posterUrl).toBe(`/api/media/${ep1.id}/image?type=parent`);
    expect(body.requests[0].watch).toEqual({
      correlatable: true,
      watched: false,
      episodesWatched: 0,
      episodesAvailable: 2,
    });
    expect(mockGetTvShow).not.toHaveBeenCalled();
  });

  it("falls back to Seerr API when media is not in library", async () => {
    const user = await createTestUser();
    await createTestSeerrInstance(user.id);
    setMockSession({ userId: user.id, isLoggedIn: true });

    mockGetRequests.mockResolvedValueOnce({
      pageInfo: { page: 1, pages: 1, results: 1 },
      results: [
        makeRequest(1, "movie", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 999 }),
      ],
    });
    mockGetMovie.mockResolvedValueOnce({
      id: 999,
      title: "Mystery Movie",
      originalTitle: "",
      posterPath: "/abc.jpg",
      backdropPath: null,
      overview: "",
      releaseDate: "2025-06-15",
    });

    const body = await expectJson<{
      requests: { title: string; year: number; posterUrl: string; mediaItem: unknown }[];
    }>(await callRouteWithParams(GET, { userKey: "alice" }), 200);

    expect(body.requests[0].title).toBe("Mystery Movie");
    expect(body.requests[0].year).toBe(2025);
    expect(body.requests[0].mediaItem).toBeNull();
    expect(body.requests[0].posterUrl).toBe("https://image.tmdb.org/t/p/w154/abc.jpg");
    expect(mockGetMovie).toHaveBeenCalledWith(999);
  });

  it("correlates watch status from WatchHistory for movies", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    const library = await createTestLibrary(server.id, { type: "MOVIE" });
    const movie = await createTestMediaItem(library.id, { type: "MOVIE", title: "Inception" });
    const prisma = getTestPrisma();
    await prisma.mediaItem.update({
      where: { id: movie.id },
      data: { dedupKey: "inception-dedup" },
    });
    await createTestExternalId(movie.id, "TMDB", "27205");
    await prisma.watchHistory.create({
      data: {
        mediaItemId: movie.id,
        mediaServerId: server.id,
        serverUsername: "alice",
        watchedAt: new Date("2024-06-01T20:00:00Z"),
      },
    });

    await createTestSeerrInstance(user.id);
    setMockSession({ userId: user.id, isLoggedIn: true });

    mockGetRequests.mockResolvedValueOnce({
      pageInfo: { page: 1, pages: 1, results: 1 },
      results: [
        makeRequest(1, "movie", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 27205 }),
      ],
    });

    const body = await expectJson<{
      requests: { watch: { watched: boolean; correlatable: boolean } }[];
    }>(await callRouteWithParams(GET, { userKey: "alice" }), 200);

    expect(body.requests[0].watch.correlatable).toBe(true);
    expect(body.requests[0].watch.watched).toBe(true);
  });

  // Two canonical items can share a TMDB id (two editions with different
  // dedupKeys). The drill-down checked plays against the FIRST item's dedupKey
  // only, while `request-stats.ts` — the card it drills into — checks every
  // item's: a play of the second edition read as watched on the card and
  // unwatched here.
  it("counts a play of any edition of the requested movie as watched, like the stats card", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    const library = await createTestLibrary(server.id, { type: "MOVIE" });
    const prisma = getTestPrisma();
    const editions = [];
    for (const [title, dedupKey] of [["Blade Runner", "blade-runner-theatrical"], ["Blade Runner (Final Cut)", "blade-runner-final-cut"]]) {
      const movie = await createTestMediaItem(library.id, { type: "MOVIE", title });
      await prisma.mediaItem.update({ where: { id: movie.id }, data: { dedupKey, dedupCanonical: true } });
      await createTestExternalId(movie.id, "TMDB", "78");
      editions.push(movie);
    }
    // Only the edition stored second was played.
    await prisma.watchHistory.create({
      data: {
        mediaItemId: editions[1].id,
        mediaServerId: server.id,
        serverUsername: "alice",
        watchedAt: new Date("2024-06-01T20:00:00Z"),
      },
    });

    await createTestSeerrInstance(user.id);
    setMockSession({ userId: user.id, isLoggedIn: true });
    mockGetRequests.mockResolvedValue({
      pageInfo: { page: 1, pages: 1, results: 1 },
      results: [makeRequest(1, "movie", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 78 })],
    });

    const body = await expectJson<{
      requests: { mediaItem: { id: string } | null; watch: { watched: boolean } }[];
    }>(await callRouteWithParams(GET, { userKey: "alice" }), 200);
    expect(body.requests).toHaveLength(1);
    expect(editions.map((e) => e.id)).toContain(body.requests[0].mediaItem?.id);
    expect(body.requests[0].watch.watched).toBe(true);

    // The card this list drills into agrees.
    const { getSeerrRequestStats } = await import("@/lib/seerr/request-stats");
    const stats = await getSeerrRequestStats(user.id);
    expect(stats.users.find((u) => u.userKey === "alice")).toMatchObject({ movieCount: 1, moviesWatched: 1 });
  });

  it("does not count an abandoned Tracearr play as watched", async () => {
    // `request-stats.ts` computes the aggregate "watched" counts over this same
    // table for this same user WITH `COMPLETED_PLAY_FILTER`. Without it here, a
    // 4%-complete abandoned play marks the request watched in this per-user
    // list while the summary sitting beside it says it was not — two views of
    // one fact, disagreeing. `watched` is Tracearr's completion verdict and is
    // null on every native row, which is why the predicate is
    // "IS DISTINCT FROM false" rather than "= true".
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    const library = await createTestLibrary(server.id, { type: "MOVIE" });
    const movie = await createTestMediaItem(library.id, { type: "MOVIE", title: "Inception" });
    const prisma = getTestPrisma();
    await prisma.mediaItem.update({
      where: { id: movie.id },
      data: { dedupKey: "inception-dedup" },
    });
    await createTestExternalId(movie.id, "TMDB", "27205");
    await prisma.watchHistory.create({
      data: {
        mediaItemId: movie.id,
        mediaServerId: server.id,
        serverUsername: "alice",
        watchedAt: new Date("2024-06-01T20:00:00Z"),
        source: "TRACEARR",
        sourceEventId: "5c2e9f1a-3b7d-4e8c-a6f0-9d1b2c3e4f50",
        watched: false,
        percentComplete: 4,
        state: "stopped",
      },
    });

    await createTestSeerrInstance(user.id);
    setMockSession({ userId: user.id, isLoggedIn: true });

    mockGetRequests.mockResolvedValueOnce({
      pageInfo: { page: 1, pages: 1, results: 1 },
      results: [
        makeRequest(1, "movie", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 27205 }),
      ],
    });

    const body = await expectJson<{
      requests: { watch: { watched: boolean; correlatable: boolean } }[];
    }>(await callRouteWithParams(GET, { userKey: "alice" }), 200);

    expect(body.requests[0].watch.correlatable).toBe(true);
    expect(body.requests[0].watch.watched).toBe(false);
  });

  it("falls back to Seerr getTvShow when tvdbId is null (uses tmdbId)", async () => {
    const user = await createTestUser();
    await createTestSeerrInstance(user.id);
    setMockSession({ userId: user.id, isLoggedIn: true });

    mockGetRequests.mockResolvedValueOnce({
      pageInfo: { page: 1, pages: 1, results: 1 },
      results: [
        makeRequest(
          1,
          "tv",
          { id: 1, username: "alice", plexUsername: "alice" },
          { tmdbId: 1396, tvdbId: null }
        ),
      ],
    });
    mockGetTvShow.mockResolvedValueOnce({
      id: 1396,
      name: "Unmatched Show",
      originalName: "",
      posterPath: "/show-poster.jpg",
      backdropPath: null,
      overview: "",
      firstAirDate: "2024-03-10",
    });

    const body = await expectJson<{
      requests: {
        title: string;
        year: number | null;
        posterUrl: string | null;
        tvdbId: number | null;
        tmdbId: number;
        mediaItem: unknown;
      }[];
    }>(await callRouteWithParams(GET, { userKey: "alice" }), 200);

    expect(mockGetTvShow).toHaveBeenCalledWith(1396);
    expect(body.requests).toHaveLength(1);
    expect(body.requests[0].title).toBe("Unmatched Show");
    expect(body.requests[0].year).toBe(2024);
    expect(body.requests[0].tvdbId).toBeNull();
    expect(body.requests[0].tmdbId).toBe(1396);
    expect(body.requests[0].posterUrl).toBe("https://image.tmdb.org/t/p/w154/show-poster.jpg");
    expect(body.requests[0].mediaItem).toBeNull();
  });

  it("falls back to Seerr getTvShow when tvdbId is 0 (Seerr couldn't match)", async () => {
    const user = await createTestUser();
    await createTestSeerrInstance(user.id);
    setMockSession({ userId: user.id, isLoggedIn: true });

    mockGetRequests.mockResolvedValueOnce({
      pageInfo: { page: 1, pages: 1, results: 1 },
      results: [
        makeRequest(
          1,
          "tv",
          { id: 1, username: "alice", plexUsername: "alice" },
          { tmdbId: 5000, tvdbId: 0 }
        ),
      ],
    });
    mockGetTvShow.mockResolvedValueOnce({
      id: 5000,
      name: "Zero TVDB Show",
      originalName: "",
      posterPath: null,
      backdropPath: null,
      overview: "",
      firstAirDate: "2023-01-01",
    });

    const body = await expectJson<{
      requests: { title: string; tvdbId: number | null; mediaItem: unknown }[];
    }>(await callRouteWithParams(GET, { userKey: "alice" }), 200);

    expect(mockGetTvShow).toHaveBeenCalledWith(5000);
    expect(body.requests[0].title).toBe("Zero TVDB Show");
    expect(body.requests[0].tvdbId).toBeNull();
    expect(body.requests[0].mediaItem).toBeNull();
  });

  it("sorts resolved requests by createdAt descending (newest first)", async () => {
    const user = await createTestUser();
    await createTestSeerrInstance(user.id);
    setMockSession({ userId: user.id, isLoggedIn: true });

    mockGetRequests.mockResolvedValueOnce({
      pageInfo: { page: 1, pages: 1, results: 3 },
      results: [
        // Out of order on purpose
        {
          ...makeRequest(1, "movie", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 100 }),
          createdAt: "2024-03-01T00:00:00Z",
        },
        {
          ...makeRequest(2, "movie", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 200 }),
          createdAt: "2024-08-15T00:00:00Z",
        },
        {
          ...makeRequest(3, "movie", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 300 }),
          createdAt: "2024-05-20T00:00:00Z",
        },
      ],
    });

    const body = await expectJson<{
      requests: { seerrId: number; createdAt: string }[];
    }>(await callRouteWithParams(GET, { userKey: "alice" }), 200);

    expect(body.requests.map((r) => r.seerrId)).toEqual([2, 3, 1]);
  });

  it("aggregates requests for one user across multiple Seerr instances", async () => {
    const user = await createTestUser();
    await createTestSeerrInstance(user.id, { name: "Seerr A" });
    await createTestSeerrInstance(user.id, { name: "Seerr B" });
    setMockSession({ userId: user.id, isLoggedIn: true });

    mockGetRequests
      .mockResolvedValueOnce({
        pageInfo: { page: 1, pages: 1, results: 1 },
        results: [
          makeRequest(101, "movie", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 100 }),
        ],
      })
      .mockResolvedValueOnce({
        pageInfo: { page: 1, pages: 1, results: 1 },
        results: [
          makeRequest(202, "movie", { id: 7, username: "alice", plexUsername: "alice" }, { tmdbId: 200 }),
        ],
      });

    const body = await expectJson<{
      requests: { seerrId: number; seerrInstanceId: string }[];
    }>(await callRouteWithParams(GET, { userKey: "alice" }), 200);

    expect(mockGetRequests).toHaveBeenCalledTimes(2);
    expect(body.requests).toHaveLength(2);
    expect(body.requests.map((r) => r.seerrId).sort()).toEqual([101, 202]);
    // Different instance IDs are populated on each request
    const instanceIds = new Set(body.requests.map((r) => r.seerrInstanceId));
    expect(instanceIds.size).toBe(2);
  });

  it("returns 4k flag and status fields on requests", async () => {
    const user = await createTestUser();
    await createTestSeerrInstance(user.id);
    setMockSession({ userId: user.id, isLoggedIn: true });

    mockGetRequests.mockResolvedValueOnce({
      pageInfo: { page: 1, pages: 1, results: 1 },
      results: [
        makeRequest(
          1,
          "movie",
          { id: 1, username: "alice", plexUsername: "alice" },
          { tmdbId: 100, status: 5, status4k: 3 },
          { is4k: true, status: 2 }
        ),
      ],
    });

    const body = await expectJson<{
      requests: { is4k: boolean; status: number; mediaStatus: number }[];
    }>(await callRouteWithParams(GET, { userKey: "alice" }), 200);

    expect(body.requests[0].is4k).toBe(true);
    expect(body.requests[0].status).toBe(2);
    // A 4K request refers to the 4K copy — still processing, though HD is available.
    expect(body.requests[0].mediaStatus).toBe(3);
  });

  it("looks up a missing title on the instance the request came from, not a failed one", async () => {
    const user = await createTestUser();
    await createTestSeerrInstance(user.id, { name: "Down", url: "http://down:5055" });
    await createTestSeerrInstance(user.id, { name: "Up", url: "http://up:5055" });
    setMockSession({ userId: user.id, isLoggedIn: true });

    mockGetRequests
      .mockRejectedValueOnce(new Error("Seerr unreachable"))
      .mockResolvedValueOnce({
        pageInfo: { page: 1, pages: 1, results: 1 },
        results: [makeRequest(1, "movie", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 603 })],
      });

    const body = await expectJson<{ partial: boolean; requests: { title: string }[] }>(
      await callRouteWithParams(GET, { userKey: "alice" }),
      200
    );

    expect(body.partial).toBe(true);
    expect(body.requests[0].title).toBe("Mock Movie");
    expect(detailLookupUrls).toEqual(["http://up:5055"]);
  });

  it("adopts a later request's avatar when the first one reports an empty avatar", async () => {
    const user = await createTestUser();
    await createTestSeerrInstance(user.id);
    setMockSession({ userId: user.id, isLoggedIn: true });
    const first = makeRequest(1, "movie", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 100 });
    const later = makeRequest(2, "movie", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 101 });
    mockGetRequests.mockResolvedValue({
      pageInfo: { page: 1, pages: 1, results: 2 },
      results: [
        { ...first, requestedBy: { ...first.requestedBy, avatar: "" } },
        { ...later, requestedBy: { ...later.requestedBy, avatar: "/avatarproxy/alice" } },
      ],
    });

    const body = await expectJson<{ user: { avatar: string | null } }>(
      await callRouteWithParams(GET, { userKey: "alice" }),
      200,
    );
    expect(body.user.avatar).toBe("/avatarproxy/alice");
  });

  it("links each request to its media page on the instance it came from, preferring the external URL", async () => {
    const user = await createTestUser();
    await createTestSeerrInstance(user.id, {
      name: "A",
      url: "http://seerr-a:5055",
      externalUrl: "https://requests.example.com/",
    });
    await createTestSeerrInstance(user.id, { name: "B", url: "http://seerr-b:5055" });
    setMockSession({ userId: user.id, isLoggedIn: true });

    mockGetRequests
      .mockResolvedValueOnce({
        pageInfo: { page: 1, pages: 1, results: 1 },
        results: [makeRequest(1, "movie", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 603 })],
      })
      .mockResolvedValueOnce({
        pageInfo: { page: 1, pages: 1, results: 2 },
        results: [
          makeRequest(2, "tv", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 1399, tvdbId: 121361 }),
          makeRequest(3, "tv", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 0, tvdbId: 81189 }),
        ],
      });

    const body = await expectJson<{ requests: { seerrId: number; seerrUrl: string | null }[] }>(
      await callRouteWithParams(GET, { userKey: "alice" }),
      200
    );

    const urlOf = (id: number) => body.requests.find((r) => r.seerrId === id)?.seerrUrl;
    expect(urlOf(1)).toBe("https://requests.example.com/movie/603");
    expect(urlOf(2)).toBe("http://seerr-b:5055/tv/1399");
    // No TMDB id: Seerr has no page to open.
    expect(urlOf(3)).toBeNull();
  });

  it("accepts a userKey containing '%' (Next has already decoded the param)", async () => {
    const user = await createTestUser();
    await createTestSeerrInstance(user.id);
    setMockSession({ userId: user.id, isLoggedIn: true });

    // Both lookups below walk the same request list.
    mockGetRequests.mockResolvedValue({
      pageInfo: { page: 1, pages: 1, results: 2 },
      results: [
        makeRequest(1, "movie", { id: 1, username: "100%Dad" }, { tmdbId: 100 }),
        makeRequest(2, "movie", { id: 2, username: "a%41b" }, { tmdbId: 101 }),
      ],
    });

    const body = await expectJson<{ requests: { seerrId: number }[] }>(
      await callRouteWithParams(GET, { userKey: "100%Dad" }),
      200
    );
    expect(body.requests.map((r) => r.seerrId)).toEqual([1]);

    const literal = await expectJson<{ requests: { seerrId: number }[] }>(
      await callRouteWithParams(GET, { userKey: "a%41b" }),
      200
    );
    expect(literal.requests.map((r) => r.seerrId)).toEqual([2]);
  });

  it("resolves only the requester keyed by userKey, not one whose display name equals it", async () => {
    const user = await createTestUser();
    await createTestSeerrInstance(user.id);
    setMockSession({ userId: user.id, isLoggedIn: true });

    mockGetRequests.mockResolvedValueOnce({
      pageInfo: { page: 1, pages: 1, results: 2 },
      results: [
        // User A: keyed "jsmith", display name "John".
        makeRequest(1, "movie", { id: 1, username: "John", plexUsername: "jsmith" }, { tmdbId: 100 }),
        // User B: keyed "John".
        makeRequest(2, "movie", { id: 2, username: "bee", plexUsername: "John" }, { tmdbId: 101 }),
      ],
    });

    const body = await expectJson<{
      user: { plexUsername: string };
      requests: { seerrId: number }[];
    }>(await callRouteWithParams(GET, { userKey: "John" }), 200);

    expect(body.requests.map((r) => r.seerrId)).toEqual([2]);
    expect(body.user.plexUsername).toBe("John");
  });

  it("resolves a TV request with no TVDB id through the show's TMDB id", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    const library = await createTestLibrary(server.id, { type: "SERIES" });
    const ep = await createTestMediaItem(library.id, {
      type: "SERIES",
      title: "Pilot",
      parentTitle: "Some Show",
      // A show with only a TMDB id is keyed by it (see series-key.ts).
      seriesKey: "tmdb:12345",
      seasonNumber: 1,
      episodeNumber: 1,
    });
    await getTestPrisma().mediaItem.update({ where: { id: ep.id }, data: { dedupKey: "show-s01e01" } });
    await createTestExternalId(ep.id, "TMDB", "12345");

    await createTestSeerrInstance(user.id);
    setMockSession({ userId: user.id, isLoggedIn: true });

    mockGetRequests.mockResolvedValueOnce({
      pageInfo: { page: 1, pages: 1, results: 1 },
      results: [
        makeRequest(1, "tv", { id: 1, username: "alice", plexUsername: "alice" }, { tmdbId: 12345, tvdbId: null }),
      ],
    });

    const body = await expectJson<{
      requests: { mediaItem: { id: string } | null; watch: { episodesAvailable: number } }[];
    }>(await callRouteWithParams(GET, { userKey: "alice" }), 200);

    expect(body.requests[0].mediaItem).toEqual({ id: ep.id, route: "show" });
    expect(body.requests[0].watch.episodesAvailable).toBe(1);
    expect(mockGetTvShow).not.toHaveBeenCalled();
  });
});
