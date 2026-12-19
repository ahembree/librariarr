import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import {
  matchedVersionOf,
  versionFileSize,
  chooseVersion,
  describeUnresolved,
  pickVersionInFolder,
  projectOntoVersion,
  versionMatchingApplies,
  type MatchableVersion,
} from "@/lib/lifecycle/version-match";
import { createRootResolver } from "@/lib/lifecycle/path-mapping";
import type { ArrMetadata } from "@/lib/rules/lifecycle-engine";

const version = (position: number, files: string[], itemColumns: Record<string, unknown> | null = null): MatchableVersion => ({
  position,
  files,
  itemColumns,
  streams: [{ id: `s${position}`, streamType: 2, language: position === 0 ? "English" : "French" }],
});

const HD = version(0, ["/media/movies/Movie 1 (2020)/Movie 1 (2020).mkv"], { resolution: "1080", fileSize: "8000000000" });
const UHD = version(1, ["/media/movies-4k/Movie 1 (2020)/Movie 1 (2020).mkv"], { resolution: "4K", fileSize: "60000000000" });

const arr = (path: string | null, file: string | null) =>
  ({ path, filePath: path && file ? `${path}/${file}` : null } as unknown as ArrMetadata);

// The 4K instance's root /movies is /media/movies-4k on server s1.
const resolve = createRootResolver([], [{ radarrRoot: "/movies", serverRoot: "/media/movies-4k" }]);

describe("pickVersionInFolder", () => {
  it("takes the version lying in the folder, whatever its file is called now", () => {
    expect(pickVersionInFolder([HD, UHD], "/media/movies-4k/Movie 1 (2020)", "Movie 1 (2020).mkv")).toBe(UHD);
    // Rewritten by a tool since Radarr last looked: another name and extension.
    expect(pickVersionInFolder([HD, UHD], "/media/movies-4k/Movie 1 (2020)", "Movie 1 (2020).avi")).toBe(UHD);
  });

  it("ignores separators and case", () => {
    expect(pickVersionInFolder([HD, UHD], "\\MEDIA\\movies-4k\\movie 1 (2020)\\", null)).toBe(UHD);
  });

  it("tells two versions in one folder apart by the file name only", () => {
    const a = version(0, ["/m/Movie 1/Movie 1 [1080p].mkv"]);
    const b = version(1, ["/m/Movie 1/Movie 1 [2160p].mkv"]);
    expect(pickVersionInFolder([a, b], "/m/Movie 1", "Movie 1 [2160p].mkv")).toBe(b);
    expect(pickVersionInFolder([a, b], "/m/Movie 1", "Movie 1.mkv")).toBeNull();
    expect(pickVersionInFolder([a, b], "/m/Movie 1", null)).toBeNull();
  });

  it("matches any file of a version split across several, and nothing outside the folder", () => {
    const split = version(1, ["/m/Movie 1/Movie 1 cd1.avi", "/m/Movie 1/Movie 1 cd2.avi"]);
    expect(pickVersionInFolder([HD, split], "/m/Movie 1", null)).toBe(split);
    expect(pickVersionInFolder([HD, split], "/m/Other", null)).toBeNull();
  });
});

describe("chooseVersion", () => {
  it("keeps the item's own values with one version", () => {
    expect(chooseVersion(undefined, arr("/movies/x", "x.mkv"), "s1", resolve)).toEqual({ kind: "own" });
    expect(chooseVersion([HD], undefined, "s1", resolve)).toEqual({ kind: "own" });
  });

  it("judges the version in the instance's translated movie folder, the first one as the item itself", () => {
    expect(chooseVersion([HD, UHD], arr("/movies/Movie 1 (2020)", "Movie 1 (2020).mkv"), "s1", resolve)).toEqual({ kind: "version", version: UHD });
    const hdResolve = createRootResolver([], [{ radarrRoot: "/films", serverRoot: "/media/movies" }]);
    expect(chooseVersion([HD, UHD], arr("/films/Movie 1 (2020)", "Movie 1 (2020).mkv"), "s1", hdResolve)).toEqual({ kind: "own" });
  });

  it("never falls back to the first version", () => {
    expect(chooseVersion([HD, UHD], undefined, "s1", resolve)).toMatchObject({ kind: "unresolved", reason: "no-file" });
    expect(chooseVersion([HD, UHD], arr("/movies/Movie 1 (2020)", null), "s1", resolve)).toMatchObject({ kind: "unresolved", reason: "no-file" });
    expect(chooseVersion([HD, UHD], arr("/other/Movie 1 (2020)", "a.mkv"), "s1", resolve)).toEqual({ kind: "unresolved", reason: "no-mapping", radarrRoot: "/other" });
    expect(chooseVersion([HD, UHD], arr("/movies/Movie 1 (2020)", "a.mkv"), null, resolve)).toMatchObject({ kind: "unresolved", reason: "no-mapping" });
    expect(chooseVersion([HD, UHD], arr("/movies/Movie 9", "a.mkv"), "s1", resolve)).toMatchObject({ kind: "unresolved", reason: "no-version" });
    const twins = [version(0, ["/media/movies-4k/Movie 1 (2020)/a.mkv"]), version(1, ["/media/movies-4k/Movie 1 (2020)/b.mkv"])];
    expect(chooseVersion(twins, arr("/movies/Movie 1 (2020)", "c.mkv"), "s1", resolve)).toMatchObject({ kind: "unresolved", reason: "ambiguous" });
  });

  it("names why movies were left unmatched", () => {
    expect(
      describeUnresolved([
        { kind: "unresolved", reason: "no-mapping", radarrRoot: "/movies" },
        { kind: "unresolved", reason: "no-mapping", radarrRoot: "/movies" },
        { kind: "unresolved", reason: "no-file" },
      ]),
    ).toBe("2: no path mapping for Radarr root folder /movies on their server; 1: the instance has no file for them");
  });
});

describe("projectOntoVersion", () => {
  it("replaces only the version's item columns, and the streams when loaded", () => {
    const item = { id: "m1", title: "Movie 1", resolution: "4K", fileSize: BigInt(1), playCount: 3, streams: [] as unknown[] };
    const projected = projectOntoVersion(item, version(1, [], { resolution: "1080", fileSize: "8", filePath: "/m/a.mkv", title: "Not a column it replaces" }));
    expect(projected).toMatchObject({ id: "m1", title: "Movie 1", resolution: "1080", fileSize: "8", playCount: 3 });
    // A column the record was read without stays out.
    expect("filePath" in projected).toBe(false);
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

describe("the matched version", () => {
  it("is recorded on a record judged on another version than the first", () => {
    expect(projectOntoVersion({ id: "m1" }, UHD)).toMatchObject({ matchedVersion: 1 });
  });

  it("is read back from a stored match, and only when not the first", () => {
    expect(matchedVersionOf({ matchedVersion: 2 })).toBe(2);
    expect(matchedVersionOf({ matchedVersion: 0 })).toBeNull();
    expect(matchedVersionOf({ matchedVersion: "2" })).toBeNull();
    expect(matchedVersionOf({})).toBeNull();
    expect(matchedVersionOf(null)).toBeNull();
  });

  it("reads a version's stored size", () => {
    expect(versionFileSize({ fileSize: "8000000000" })).toBe(BigInt(8_000_000_000));
    expect(versionFileSize({ fileSize: null })).toBeNull();
    expect(versionFileSize({ fileSize: "-1" })).toBeNull();
    expect(versionFileSize(undefined)).toBeNull();
  });
});
