import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import {
  baseOf,
  createRootResolver,
  joinPath,
  learnPathMappings,
  normalizePath,
  parentOf,
  parsePathMappingOverrides,
  type FileObservation,
} from "@/lib/lifecycle/path-mapping";
import type { ArrDataMap, ArrMetadata } from "@/lib/rules/lifecycle-engine";

function record(path: string, file: string, fileSize: number | null = null): ArrMetadata {
  return { path, filePath: `${path}/${file}`, fileSize } as unknown as ArrMetadata;
}

const obs = (tmdbId: string, path: string, size: number | null = null, serverId = "s1"): FileObservation => ({ serverId, tmdbId, path, size });

describe("paths", () => {
  it("normalizes separators and trailing slashes, and splits", () => {
    expect(normalizePath("D:\\Media\\\\Movies\\")).toBe("D:/Media/Movies");
    expect(normalizePath("/")).toBe("/");
    expect(parentOf("/data/movies/Movie 1/a.mkv")).toBe("/data/movies/Movie 1");
    expect(parentOf("/movies")).toBe("/");
    expect(baseOf("/data/movies/Movie 1/")).toBe("Movie 1");
    expect(joinPath("/data/movies/", "Movie 1")).toBe("/data/movies/Movie 1");
    expect(joinPath("/", "Movie 1")).toBe("/Movie 1");
  });
});

describe("learnPathMappings", () => {
  const arr: ArrDataMap = {
    "1": record("/movies/Movie 1 (2020)", "Movie 1 (2020).mkv"),
    "2": record("/movies/Movie 2 (2021)", "Movie 2 (2021).mkv"),
    "3": record("/movies4k/Movie 3 (2022)", "Movie 3 (2022) [2160p].mkv"),
  };

  it("pairs each root folder with the server folder holding its movie folders", () => {
    const learned = learnPathMappings(arr, [
      obs("1", "/data/media/movies/Movie 1 (2020)/Movie 1 (2020).mkv"),
      obs("2", "/data/media/movies/Movie 2 (2021)/Movie 2 (2021).mkv"),
      obs("3", "/data/media/movies-4k/Movie 3 (2022)/Movie 3 (2022) [2160p].mkv"),
    ]);
    expect(learned).toEqual([
      { serverId: "s1", radarrRoot: "/movies", serverRoot: "/data/media/movies", votes: 2, agreeing: 2, status: "learned" },
      { serverId: "s1", radarrRoot: "/movies4k", serverRoot: "/data/media/movies-4k", votes: 1, agreeing: 1, status: "learned" },
    ]);
  });

  it("learns per server", () => {
    const learned = learnPathMappings(arr, [
      obs("1", "/data/media/movies/Movie 1 (2020)/Movie 1 (2020).mkv", null, "s1"),
      obs("1", "/mnt/films/Movie 1 (2020)/Movie 1 (2020).mkv", null, "s2"),
    ]);
    expect(learned.map((m) => [m.serverId, m.serverRoot])).toEqual([["s1", "/data/media/movies"], ["s2", "/mnt/films"]]);
  });

  it("settles versions with the same folder name by Radarr's file name, then its size", () => {
    const named = learnPathMappings({ "3": record("/movies4k/Movie 3 (2022)", "Movie 3 (2022) [2160p].mkv") }, [
      obs("3", "/data/media/movies/Movie 3 (2022)/Movie 3 (2022) [1080p].mkv"),
      obs("3", "/data/media/movies-4k/Movie 3 (2022)/Movie 3 (2022) [2160p].mkv"),
    ]);
    expect(named[0]).toMatchObject({ radarrRoot: "/movies4k", serverRoot: "/data/media/movies-4k", status: "learned" });

    const sized = learnPathMappings({ "3": record("/movies/Movie 3 (2022)", "Movie 3 (2022).mkv", 60_000) }, [
      obs("3", "/data/media/movies/Movie 3 (2022)/Movie 3 (2022).mkv", 8_000),
      obs("3", "/data/media/movies-4k/Movie 3 (2022)/Movie 3 (2022).mkv", 60_000),
    ]);
    expect(sized[0]).toMatchObject({ radarrRoot: "/movies", serverRoot: "/data/media/movies-4k" });
  });

  it("takes no vote from a movie it cannot settle", () => {
    // Same folder and file name, and no size that tells them apart (a file a
    // tool rewrote since): the movie does not vote.
    const learned = learnPathMappings({ "3": record("/movies/Movie 3 (2022)", "Movie 3 (2022).mkv", 1_000) }, [
      obs("3", "/data/media/movies/Movie 3 (2022)/Movie 3 (2022).mkv", 8_000),
      obs("3", "/data/media/movies-4k/Movie 3 (2022)/Movie 3 (2022).mkv", 60_000),
    ]);
    expect(learned).toEqual([]);
  });

  it("is ambiguous below the agreement threshold, and ignores files outside a matching folder", () => {
    const records: ArrDataMap = {};
    const files: FileObservation[] = [];
    for (let i = 0; i < 10; i++) {
      records[String(i)] = record(`/movies/Movie ${i}`, `Movie ${i}.mkv`);
      files.push(obs(String(i), `${i < 8 ? "/a" : "/b"}/Movie ${i}/Movie ${i}.mkv`));
    }
    files.push(obs("0", "/elsewhere/Another Folder/Movie 0.mkv"));
    const [mapping] = learnPathMappings(records, files);
    expect(mapping).toMatchObject({ serverRoot: "/a", votes: 10, agreeing: 8, status: "ambiguous" });
  });
});

describe("createRootResolver", () => {
  const learned = [
    { serverId: "s1", radarrRoot: "/movies", serverRoot: "/data/movies", votes: 3, agreeing: 3, status: "learned" as const },
    { serverId: "s1", radarrRoot: "/movies4k", serverRoot: "/x", votes: 3, agreeing: 1, status: "ambiguous" as const },
  ];

  it("uses a learned mapping on its own server only, and never an ambiguous one", () => {
    const resolve = createRootResolver(learned, []);
    expect(resolve("s1", "/movies/")).toBe("/data/movies");
    expect(resolve("s2", "/movies")).toBeNull();
    expect(resolve("s1", "/movies4k")).toBeNull();
  });

  it("puts a mapping set by hand first, on every server", () => {
    const resolve = createRootResolver(learned, [{ radarrRoot: "/MOVIES", serverRoot: "/srv/films/" }]);
    expect(resolve("s1", "/movies")).toBe("/srv/films");
    expect(resolve("s2", "/movies")).toBe("/srv/films");
  });
});

describe("parsePathMappingOverrides", () => {
  it("keeps well-formed mappings, normalized, and drops the rest", () => {
    expect(
      parsePathMappingOverrides([
        { radarrRoot: " /movies/ ", serverRoot: "D:\\Films" },
        { radarrRoot: "", serverRoot: "/x" },
        { radarrRoot: 1, serverRoot: "/x" },
        null,
      ]),
    ).toEqual([{ radarrRoot: "/movies", serverRoot: "D:/Films" }]);
    expect(parsePathMappingOverrides(null)).toEqual([]);
    expect(parsePathMappingOverrides({})).toEqual([]);
  });
});
