import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import {
  chooseVersion,
  pickVersionForFile,
  projectOntoVersion,
  versionMatchingApplies,
  type MatchableVersion,
} from "@/lib/lifecycle/version-match";
import type { ArrMetadata } from "@/lib/rules/lifecycle-engine";

const version = (position: number, files: string[], itemColumns: Record<string, unknown> | null = null): MatchableVersion => ({
  position,
  files,
  itemColumns,
  streams: [{ id: `s${position}`, streamType: 2, language: position === 0 ? "English" : "French" }],
});

const UHD = version(0, ["/data/media/movies/Movie 1 (2020)/Movie 1 (2020) [2160p].mkv"], { resolution: "4K", fileSize: "60000000000" });
const HD = version(1, ["/data/media/movies-hd/Movie 1 (2020)/Movie 1 (2020) [1080p].mkv"], { resolution: "1080", fileSize: "8000000000" });

const arr = (filePath: string | null) => ({ filePath } as unknown as ArrMetadata);

describe("pickVersionForFile", () => {
  it("matches Radarr's path to a version's file under another mount point", () => {
    expect(pickVersionForFile([UHD, HD], "/movies/Movie 1 (2020)/Movie 1 (2020) [1080p].mkv")).toBe(HD);
    expect(pickVersionForFile([UHD, HD], "/movies4k/Movie 1 (2020)/Movie 1 (2020) [2160p].mkv")).toBe(UHD);
  });

  it("ignores separators and case", () => {
    expect(pickVersionForFile([UHD, HD], "D:\\MOVIES\\movie 1 (2020)\\movie 1 (2020) [1080P].MKV")).toBe(HD);
  });

  it("needs the folder as well as the file name", () => {
    expect(pickVersionForFile([UHD, HD], "/movies/Another Folder/Movie 1 (2020) [1080p].mkv")).toBeNull();
  });

  it("prefers the version sharing the longer tail, and refuses a tie", () => {
    const a = version(0, ["/a/movies/Movie 1/Movie 1.mkv"]);
    const b = version(1, ["/b/movies-hd/Movie 1/Movie 1.mkv"]);
    expect(pickVersionForFile([a, b], "/x/movies-hd/Movie 1/Movie 1.mkv")).toBe(b);
    expect(pickVersionForFile([a, b], "/x/other/Movie 1/Movie 1.mkv")).toBeNull();
  });

  it("matches any file of a version split across several", () => {
    const split = version(1, ["/m/Movie 1/Movie 1 cd1.avi", "/m/Movie 1/Movie 1 cd2.avi"]);
    expect(pickVersionForFile([UHD, split], "/movies/Movie 1/Movie 1 cd2.avi")).toBe(split);
  });

  it("matches nothing for an empty path", () => {
    expect(pickVersionForFile([UHD, HD], "/")).toBeNull();
  });
});

describe("chooseVersion", () => {
  it("keeps the item's own values with one version, no record, or no file", () => {
    expect(chooseVersion(undefined, arr("/movies/x.mkv"))).toEqual({ kind: "own" });
    expect(chooseVersion([UHD], arr("/movies/x.mkv"))).toEqual({ kind: "own" });
    expect(chooseVersion([UHD, HD], undefined)).toEqual({ kind: "own" });
    expect(chooseVersion([UHD, HD], arr(null))).toEqual({ kind: "own" });
  });

  it("judges the matched version, the first one as the item itself", () => {
    expect(chooseVersion([UHD, HD], arr("/movies/Movie 1 (2020)/Movie 1 (2020) [1080p].mkv"))).toEqual({ kind: "version", version: HD });
    expect(chooseVersion([UHD, HD], arr("/m/Movie 1 (2020)/Movie 1 (2020) [2160p].mkv"))).toEqual({ kind: "own" });
  });

  it("is unresolved when the instance's file is none of the versions'", () => {
    expect(chooseVersion([UHD, HD], arr("/movies/Movie 1 (2020)/Movie 1 (2020) [720p].mkv"))).toEqual({ kind: "unresolved" });
  });
});

describe("projectOntoVersion", () => {
  it("replaces only the version's item columns, and the streams when loaded", () => {
    const item = { id: "m1", title: "Movie 1", resolution: "4K", fileSize: BigInt(1), playCount: 3, streams: [] as unknown[] };
    const projected = projectOntoVersion(item, version(1, [], { resolution: "1080", fileSize: "8", title: "Not a column it replaces" }));
    expect(projected).toMatchObject({ id: "m1", title: "Movie 1", resolution: "1080", fileSize: "8", playCount: 3 });
    expect(projected.streams).toEqual([{ id: "s1", streamType: 2, language: "French" }]);
    expect(item.resolution).toBe("4K");
  });

  it("adds no streams to a record loaded without them", () => {
    expect("streams" in projectOntoVersion({ id: "m1" }, HD)).toBe(false);
  });
});

describe("versionMatchingApplies", () => {
  const rules = [{ id: "g", condition: "AND", rules: [{ id: "r", field: "resolution", operator: "equals", value: "4K" }], groups: [] }];
  it("needs a movie rule set bound to an instance that reads a version's values", () => {
    expect(versionMatchingApplies("MOVIE", rules, "radarr-1")).toBe(true);
    expect(versionMatchingApplies("MOVIE", rules, null)).toBe(false);
    expect(versionMatchingApplies("SERIES", rules, "sonarr-1")).toBe(false);
  });
});
