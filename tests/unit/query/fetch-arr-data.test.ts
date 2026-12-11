import { describe, it, expect, beforeEach, vi } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  radarrInstance: { findFirst: vi.fn() },
  sonarrInstance: { findFirst: vi.fn() },
  lidarrInstance: { findFirst: vi.fn() },
}));

const mockRadarrClient = vi.hoisted(() => ({
  getMovies: vi.fn(),
  getQualityProfiles: vi.fn(),
  getTags: vi.fn(),
  getCustomFormatScores: vi.fn(),
}));

const mockSonarrClient = vi.hoisted(() => ({
  getSeries: vi.fn(),
  getSeriesIdsWithUpcomingEpisodes: vi.fn().mockResolvedValue(new Set()),
  getQualityProfiles: vi.fn(),
  getTags: vi.fn(),
}));

const mockLidarrClient = vi.hoisted(() => ({
  getArtists: vi.fn(),
  getQualityProfiles: vi.fn(),
  getTags: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/arr/radarr-client", () => ({
  RadarrClient: function () { return mockRadarrClient; },
}));
vi.mock("@/lib/arr/sonarr-client", () => ({
  SonarrClient: function () { return mockSonarrClient; },
}));
vi.mock("@/lib/arr/lidarr-client", () => ({
  LidarrClient: function () { return mockLidarrClient; },
}));

import { fetchArrDataForQuery, resolveQueryArrScope } from "@/lib/query/fetch-arr-data";

describe("fetchArrDataForQuery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRadarrClient.getCustomFormatScores.mockResolvedValue(new Map());
  });

  it("returns an empty result when no arr server ids are supplied", async () => {
    const result = await fetchArrDataForQuery("u1", {}, []);
    expect(result).toEqual({});
    expect(mockPrisma.radarrInstance.findFirst).not.toHaveBeenCalled();
  });

  it("returns no MOVIE data when the selected Radarr instance is not found", async () => {
    mockPrisma.radarrInstance.findFirst.mockResolvedValue(null);
    const result = await fetchArrDataForQuery("u1", { radarr: "r1" }, ["MOVIE"]);
    expect(result.MOVIE).toBeUndefined();
  });

  it("merges customFormatScore from /moviefile, querying only movies with files", async () => {
    mockPrisma.radarrInstance.findFirst.mockResolvedValue({
      id: "r1", url: "http://radarr", apiKey: "key",
    });
    mockRadarrClient.getMovies.mockResolvedValue([
      { id: 1, tmdbId: 100, tags: [], qualityProfileId: 1, monitored: true, ratings: {}, hasFile: true, movieFile: { customFormatScore: 999 } },
      { id: 2, tmdbId: 200, tags: [], qualityProfileId: 1, monitored: true, ratings: {}, hasFile: false, movieFile: null },
    ]);
    mockRadarrClient.getQualityProfiles.mockResolvedValue([]);
    mockRadarrClient.getTags.mockResolvedValue([]);
    mockRadarrClient.getCustomFormatScores.mockResolvedValue(new Map([[1, 50]]));

    const result = await fetchArrDataForQuery("u1", { radarr: "r1" }, ["MOVIE"]);

    // Only the movie with a file is queried for scores (plus a progress reporter).
    expect(mockRadarrClient.getCustomFormatScores).toHaveBeenCalledWith([1], expect.any(Function));
    // The /moviefile score wins over the unreliable embedded /movie value.
    expect(result.MOVIE["100"].customFormatScore).toBe(50);
    // No file → no score recorded → null.
    expect(result.MOVIE["200"].customFormatScore).toBeNull();
  });

  it("reports combined progress across active fetches, ending at 1", async () => {
    mockPrisma.radarrInstance.findFirst.mockResolvedValue({ id: "r1", url: "http://radarr", apiKey: "key" });
    mockPrisma.sonarrInstance.findFirst.mockResolvedValue({ id: "n1", url: "http://sonarr", apiKey: "key" });
    mockRadarrClient.getMovies.mockResolvedValue([
      { id: 1, tmdbId: 100, tags: [], qualityProfileId: 1, monitored: true, ratings: {}, hasFile: true, movieFile: null },
    ]);
    mockRadarrClient.getQualityProfiles.mockResolvedValue([]);
    mockRadarrClient.getTags.mockResolvedValue([]);
    mockRadarrClient.getCustomFormatScores.mockResolvedValue(new Map());
    mockSonarrClient.getSeries.mockResolvedValue([
      { id: 1, tvdbId: 200, tags: [], qualityProfileId: 1, monitored: true, ratings: {}, statistics: {}, seasons: [] },
    ]);
    mockSonarrClient.getQualityProfiles.mockResolvedValue([]);
    mockSonarrClient.getTags.mockResolvedValue([]);

    const fractions: number[] = [];
    await fetchArrDataForQuery("u1", { radarr: "r1", sonarr: "n1" }, ["MOVIE", "SERIES"], (f) => fractions.push(f));

    expect(fractions[fractions.length - 1]).toBe(1);
    // Averaged across the two fetches: the first one to finish does not
    // complete the bar, so 1 is reported only once, at the very end, and the
    // combined value never goes backwards.
    expect(fractions.filter((f) => f === 1)).toHaveLength(1);
    expect(fractions).toEqual([...fractions].sort((a, b) => a - b));
  });

  it("scopes the Radarr lookup to the user and selected instance", async () => {
    mockPrisma.radarrInstance.findFirst.mockResolvedValue({
      id: "r1", url: "http://radarr", apiKey: "key",
    });
    mockRadarrClient.getMovies.mockResolvedValue([]);
    mockRadarrClient.getQualityProfiles.mockResolvedValue([]);
    mockRadarrClient.getTags.mockResolvedValue([]);

    await fetchArrDataForQuery("u1", { radarr: "r1" }, ["MOVIE"]);

    expect(mockPrisma.radarrInstance.findFirst).toHaveBeenCalledWith({
      where: { id: "r1", userId: "u1", enabled: true },
    });
  });
});

describe("resolveQueryArrScope", () => {
  beforeEach(() => {
    mockPrisma.radarrInstance.findFirst.mockReset();
    mockPrisma.sonarrInstance.findFirst.mockReset();
    mockPrisma.lidarrInstance.findFirst.mockReset();
  });

  it("keeps a type whose selected instance exists and is enabled", async () => {
    mockPrisma.radarrInstance.findFirst.mockResolvedValue({ name: "Radarr", enabled: true });
    expect(await resolveQueryArrScope("u1", { radarr: "r1" }, ["MOVIE"])).toEqual({ evaluable: ["MOVIE"], unevaluable: [] });
    expect(mockPrisma.radarrInstance.findFirst).toHaveBeenCalledWith({
      where: { id: "r1", userId: "u1" },
      select: { name: true, enabled: true },
    });
  });

  it("leaves out a type with no instance selected, a deleted one, or a disabled one", async () => {
    mockPrisma.sonarrInstance.findFirst.mockResolvedValue(null);
    mockPrisma.lidarrInstance.findFirst.mockResolvedValue({ name: "Old Lidarr", enabled: false });
    const scope = await resolveQueryArrScope("u1", { sonarr: "gone", lidarr: "l1" }, []);
    expect(scope.evaluable).toEqual([]);
    expect(scope.unevaluable.map((u) => u.type)).toEqual(["MOVIE", "SERIES", "MUSIC"]);
    expect(scope.unevaluable[0].reason).toContain("no Radarr server is selected");
    expect(scope.unevaluable[1].reason).toContain("no longer exists");
    expect(scope.unevaluable[2].reason).toContain('"Old Lidarr" is disabled');
  });
});

describe("fetchArrDataForQuery — disabled instances", () => {
  it("reads nothing from a disabled instance", async () => {
    // The lookup filters on enabled, so a disabled instance is never found.
    mockPrisma.radarrInstance.findFirst.mockResolvedValue(null);
    expect(await fetchArrDataForQuery("u1", { radarr: "r1" }, ["MOVIE"])).toEqual({});
    expect(mockPrisma.radarrInstance.findFirst).toHaveBeenCalledWith({
      where: { id: "r1", userId: "u1", enabled: true },
    });
  });
});

describe("fetchArrDataForQuery — instance scoping, mapping and progress", () => {
  const instance = { id: "i1", url: "http://arr", apiKey: "k" };

  beforeEach(() => {
    vi.resetAllMocks();
    mockRadarrClient.getCustomFormatScores.mockResolvedValue(new Map());
    mockSonarrClient.getSeriesIdsWithUpcomingEpisodes.mockResolvedValue(new Set<number>());
  });

  describe("instance scoping", () => {
    it("looks each instance up scoped to the user and skips a family whose instance is not theirs", async () => {
      mockPrisma.sonarrInstance.findFirst.mockResolvedValue(null);
      mockPrisma.lidarrInstance.findFirst.mockResolvedValue(null);

      const result = await fetchArrDataForQuery("u1", { sonarr: "s1", lidarr: "l1" }, ["SERIES", "MUSIC"]);

      expect(result).toEqual({});
      expect(mockPrisma.sonarrInstance.findFirst).toHaveBeenCalledWith({ where: { id: "s1", userId: "u1", enabled: true } });
      expect(mockPrisma.lidarrInstance.findFirst).toHaveBeenCalledWith({ where: { id: "l1", userId: "u1", enabled: true } });
      expect(mockSonarrClient.getSeries).not.toHaveBeenCalled();
      expect(mockLidarrClient.getArtists).not.toHaveBeenCalled();
    });

    it("does not fetch a family whose media type is out of scope", async () => {
      await fetchArrDataForQuery("u1", { radarr: "r1", sonarr: "s1", lidarr: "l1" }, ["MOVIE"]);
      expect(mockPrisma.radarrInstance.findFirst).toHaveBeenCalledExactlyOnceWith({
        where: { id: "r1", userId: "u1", enabled: true },
      });
      expect(mockPrisma.sonarrInstance.findFirst).not.toHaveBeenCalled();
      expect(mockPrisma.lidarrInstance.findFirst).not.toHaveBeenCalled();
    });

    it("treats an empty media-type list as every type", async () => {
      mockPrisma.radarrInstance.findFirst.mockResolvedValue(null);
      mockPrisma.sonarrInstance.findFirst.mockResolvedValue(null);
      mockPrisma.lidarrInstance.findFirst.mockResolvedValue(null);
      await fetchArrDataForQuery("u1", { radarr: "r1", sonarr: "s1", lidarr: "l1" }, []);
      expect(mockPrisma.radarrInstance.findFirst).toHaveBeenCalledExactlyOnceWith({
        where: { id: "r1", userId: "u1", enabled: true },
      });
      expect(mockPrisma.sonarrInstance.findFirst).toHaveBeenCalledExactlyOnceWith({
        where: { id: "s1", userId: "u1", enabled: true },
      });
      expect(mockPrisma.lidarrInstance.findFirst).toHaveBeenCalledExactlyOnceWith({
        where: { id: "l1", userId: "u1", enabled: true },
      });
    });
  });

  describe("mapping and progress", () => {
    it("maps Sonarr series by TVDB id with tag/profile names and reports progress through the loop", async () => {
      mockPrisma.sonarrInstance.findFirst.mockResolvedValue(instance);
      mockSonarrClient.getSeries.mockResolvedValue(
        Array.from({ length: 501 }, (_, i) => ({
          id: i + 1, tvdbId: 1000 + i, tags: i === 0 ? [7, 99] : [], qualityProfileId: 3, monitored: true,
          statistics: { totalEpisodeCount: 10, sizeOnDisk: 5 },
        })),
      );
      mockSonarrClient.getQualityProfiles.mockResolvedValue([{ id: 3, name: "HD-1080p" }]);
      mockSonarrClient.getTags.mockResolvedValue([{ id: 7, label: "keep" }]);
      const progress: number[] = [];

      const result = await fetchArrDataForQuery("u1", { sonarr: "s1" }, ["SERIES"], (f) => progress.push(f));

      expect(Object.keys(result.SERIES)).toHaveLength(501);
      expect(result.SERIES["1000"]).toMatchObject({ arrId: 1, tags: ["keep", "99"], qualityProfile: "HD-1080p", episodeCount: 10 });
      expect(progress.at(-1)).toBe(1);
      expect(progress.some((p) => p > 0.5 && p < 1)).toBe(true);
    });

    it("maps Lidarr artists by foreign artist id and reports progress", async () => {
      mockPrisma.lidarrInstance.findFirst.mockResolvedValue(instance);
      mockLidarrClient.getArtists.mockResolvedValue(
        Array.from({ length: 500 }, (_, i) => ({
          id: i + 1, foreignArtistId: `mb-${i}`, tags: [], qualityProfileId: 9, monitored: false, status: "ended",
        })),
      );
      mockLidarrClient.getQualityProfiles.mockResolvedValue([]);
      mockLidarrClient.getTags.mockResolvedValue([]);
      const progress: number[] = [];

      const result = await fetchArrDataForQuery("u1", { lidarr: "l1" }, ["MUSIC"], (f) => progress.push(f));

      expect(result.MUSIC["mb-0"]).toMatchObject({ arrId: 1, qualityProfile: "Unknown", monitored: false, status: "ended" });
      expect(progress.at(-1)).toBe(1);
    });

    it("reports Radarr mapping progress past 500 movies", async () => {
      mockPrisma.radarrInstance.findFirst.mockResolvedValue(instance);
      mockRadarrClient.getMovies.mockResolvedValue(
        Array.from({ length: 501 }, (_, i) => ({
          id: i + 1, tmdbId: i + 1, tags: [], qualityProfileId: 1, monitored: true, ratings: {}, hasFile: false,
        })),
      );
      mockRadarrClient.getQualityProfiles.mockResolvedValue([]);
      mockRadarrClient.getTags.mockResolvedValue([]);
      const progress: number[] = [];

      const result = await fetchArrDataForQuery("u1", { radarr: "r1" }, ["MOVIE"], (f) => progress.push(f));

      expect(Object.keys(result.MOVIE)).toHaveLength(501);
      expect(mockRadarrClient.getCustomFormatScores).toHaveBeenCalledWith([], expect.any(Function));
      // The mapping loop owns 0.85..1 and reports after its 500th movie.
      expect(progress.some((p) => p > 0.85 && p < 1)).toBe(true);
      expect(progress.at(-1)).toBe(1);
    });

    it("propagates an Arr failure rather than returning a partial map", async () => {
      mockPrisma.sonarrInstance.findFirst.mockResolvedValue(instance);
      mockSonarrClient.getSeries.mockRejectedValue(new Error("Sonarr down"));
      mockSonarrClient.getQualityProfiles.mockResolvedValue([]);
      mockSonarrClient.getTags.mockResolvedValue([]);
      await expect(fetchArrDataForQuery("u1", { sonarr: "s1" }, ["SERIES"])).rejects.toThrow("Sonarr down");
    });
  });
});
