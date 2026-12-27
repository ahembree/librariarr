import { describe, it, expect, vi, beforeEach } from "vitest";

const radarr = vi.hoisted(() => ({ getMovies: vi.fn() }));
const sonarr = vi.hoisted(() => ({ getSeries: vi.fn(), getEpisodes: vi.fn(), getEpisodeFiles: vi.fn() }));
const findArrInstance = vi.hoisted(() => vi.fn());
vi.mock("@/lib/arr/radarr-client", () => ({ RadarrClient: vi.fn(function () { return radarr; }) }));
vi.mock("@/lib/arr/sonarr-client", () => ({ SonarrClient: vi.fn(function () { return sonarr; }) }));
vi.mock("@/lib/arr/instances", () => ({ findArrInstance }));

import { createArrFileReader, fileNameOf } from "@/lib/arr/instance-files";
import { appCache } from "@/lib/cache/memory-cache";

beforeEach(() => {
  appCache.clear();
  findArrInstance.mockResolvedValue({ url: "http://arr.test", apiKey: "k" });
  sonarr.getSeries.mockResolvedValue([{ id: 5, tvdbId: 50 }, { id: 6, tvdbId: 60 }]);
  sonarr.getEpisodes.mockResolvedValue([
    { seasonNumber: 1, episodeNumber: 1, episodeFileId: 9 },
    { seasonNumber: 1, episodeNumber: 2, episodeFileId: 0 },
    { seasonNumber: 1, episodeNumber: 3, episodeFileId: 8 },
  ]);
  sonarr.getEpisodeFiles.mockResolvedValue([{ id: 9, relativePath: "Season 1\\e1.mkv", size: 10 }]);
});

describe("fileNameOf", () => {
  it("is the last segment under either separator", () => {
    expect(fileNameOf("/m/a/b.mkv")).toBe("b.mkv");
    expect(fileNameOf("D:\\m\\b.mkv")).toBe("b.mkv");
    expect(fileNameOf(null)).toBeNull();
    expect(fileNameOf("")).toBeNull();
  });
});

describe("createArrFileReader", () => {
  it("reads a Radarr once: a movie's file, null without one, nothing for a movie it lacks", async () => {
    radarr.getMovies.mockResolvedValue([
      { tmdbId: 1, hasFile: true, movieFile: { path: "/r/m1.mkv", size: 5 } },
      { tmdbId: 2, hasFile: false },
      { tmdbId: 3, hasFile: true },
    ]);
    const reader = createArrFileReader();
    const [movies] = await Promise.all([reader.movies("i1"), reader.movies("i1")]);
    expect(movies.get("1")).toEqual({ name: "m1.mkv", size: 5 });
    expect(movies.get("2")).toBeNull();
    expect(movies.get("3")).toEqual({ name: null, size: null });
    expect(movies.has("4")).toBe(false);
    expect(radarr.getMovies).toHaveBeenCalledTimes(1);
  });

  it("reads only the shows asked for, each once, by season and episode", async () => {
    const reader = createArrFileReader();
    const shows = await reader.shows("s1", ["50", "50", "99"]);
    await reader.shows("s1", ["50"]);
    expect([...shows.keys()]).toEqual(["50"]);
    expect([...shows.get("50")!]).toEqual([
      ["1:1", { name: "e1.mkv", size: 10 }],
      ["1:2", null],
      ["1:3", { name: null, size: null }],
    ]);
    expect(sonarr.getEpisodes).toHaveBeenCalledExactlyOnceWith(5);
  });

  it("asks nothing for no show", async () => {
    expect((await createArrFileReader().shows("s1", [])).size).toBe(0);
    expect(sonarr.getSeries).not.toHaveBeenCalled();
  });

  it("a failed read throws for every caller, and a new reader asks again", async () => {
    radarr.getMovies.mockRejectedValueOnce(new Error("down")).mockResolvedValue([]);
    const reader = createArrFileReader();
    await expect(reader.movies("i1")).rejects.toThrow("down");
    await expect(reader.movies("i1")).rejects.toThrow("down");
    await expect(createArrFileReader().movies("i1")).resolves.toEqual(new Map());
    findArrInstance.mockResolvedValue(null);
    await expect(createArrFileReader().movies("gone")).rejects.toThrow("no longer exists");
  });

  it("the previews share a read across readers", async () => {
    radarr.getMovies.mockResolvedValue([]);
    await createArrFileReader({ cached: true }).movies("i1");
    await createArrFileReader({ cached: true }).movies("i1");
    expect(radarr.getMovies).toHaveBeenCalledTimes(1);
  });
});
