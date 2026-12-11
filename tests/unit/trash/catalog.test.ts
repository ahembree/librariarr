import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }));
vi.mock("axios", () => ({
  default: {
    // configureRetry attaches a response interceptor at module load, so the
    // mocked instance must expose the interceptors API (a no-op here).
    create: vi.fn(() => ({
      get: mockGet,
      interceptors: { response: { use: vi.fn() } },
    })),
    isAxiosError: () => false,
  },
}));

import { fetchTrashCatalog, catalogHasResource, deriveCategories } from "@/lib/trash/catalog";
import { commitUrl, treeUrl, rawUrl } from "@/lib/trash/constants";
import { appCache } from "@/lib/cache/memory-cache";
import { logger } from "@/lib/logger";
import type { TrashCatalog } from "@/lib/trash/types";

/** The commit the guides branch names; every request of a build goes to it. */
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

const tree = {
  tree: [
    { path: "docs/json/radarr/cf/amzn.json", type: "blob" },
    { path: "docs/json/radarr/cf/bad.json", type: "blob" },
    { path: "docs/json/radarr/cf-groups/audio.json", type: "blob" },
    { path: "docs/json/radarr/quality-profiles/hd.json", type: "blob" },
    { path: "docs/json/radarr/quality-size/movie.json", type: "blob" },
    { path: "docs/json/radarr/naming/radarr-naming.json", type: "blob" },
    { path: "docs/json/sonarr/cf/other.json", type: "blob" },
    { path: "docs/json/radarr/cf", type: "tree" },
  ],
};

const files: Record<string, unknown> = {
  "cf/amzn.json": { trash_id: "amzn", name: "AMZN", specifications: [] },
  "cf/bad.json": { name: "no trash id" },
  "cf-groups/audio.json": {
    name: "[Audio] Audio Formats",
    trash_id: "g1",
    custom_formats: [{ name: "AMZN", trash_id: "amzn" }, { trash_id: "other-cf" }],
  },
  "quality-profiles/hd.json": { trash_id: "hd", name: "HD", items: [] },
  "quality-size/movie.json": { trash_id: "qs", type: "movie", qualities: [] },
  "naming/radarr-naming.json": { folder: {}, file: {} },
};

beforeEach(() => {
  appCache.clear();
  mockGet.mockReset();
  mockGet.mockImplementation((url: string) => {
    if (url.includes("/commits/")) return Promise.resolve({ data: { sha: COMMIT } });
    if (url.includes("git/trees")) return Promise.resolve({ data: tree });
    const key = Object.keys(files).find((k) => url.endsWith(k));
    if (key) return Promise.resolve({ data: files[key] });
    return Promise.reject(new Error("404"));
  });
});

describe("fetchTrashCatalog", () => {
  it("fetches, filters and parses guide files for a service", async () => {
    const cat = await fetchTrashCatalog("RADARR");
    // bad.json has no trash_id/specifications and is filtered out.
    expect(cat.customFormats.map((c) => c.name)).toEqual(["AMZN"]);
    expect(cat.qualityProfiles.map((p) => p.name)).toEqual(["HD"]);
    expect(cat.qualitySize).toEqual({ trash_id: "qs", type: "movie", qualities: [] });
    expect(cat.naming).toEqual({ folder: {}, file: {} });
    // One tree listing, then each Radarr guide file from the raw CDN — Sonarr
    // files (and the `cf` directory entry) are never requested.
    const urls = mockGet.mock.calls.map((c) => c[0] as string);
    // The branch is resolved to a commit once; the tree and every file are
    // then read from THAT commit, so a push midway cannot mix two revisions.
    expect(urls[0]).toBe(commitUrl());
    expect(urls[1]).toBe(treeUrl(COMMIT));
    expect(urls.slice(2).sort()).toEqual(
      tree.tree
        .filter((e) => e.type === "blob" && e.path.startsWith("docs/json/radarr/"))
        .map((e) => rawUrl(e.path, COMMIT))
        .sort(),
    );
    expect(urls.slice(1).every((url) => url.includes(COMMIT))).toBe(true);
    expect(cat.ref).toBe("master");
    expect(cat.commit).toBe(COMMIT);
    // cf-groups become categories mapping to their custom-format trash_ids.
    expect(cat.cfGroups).toHaveLength(1);
    expect(cat.cfGroups[0].name).toBe("[Audio] Audio Formats");
    expect(cat.cfGroups[0].customFormats).toEqual(["amzn", "other-cf"]);
  });

  it("serves the cached catalog on subsequent calls", async () => {
    await fetchTrashCatalog("RADARR");
    const after = mockGet.mock.calls.length;
    await fetchTrashCatalog("RADARR");
    expect(mockGet.mock.calls.length).toBe(after);
  });

  // The default media type sends the whole commit — every changed file with
  // its patch — to learn forty characters.
  it("asks GitHub for the commit id alone, and reads it as text or as an object", async () => {
    const serve = mockGet.getMockImplementation()!;
    mockGet.mockImplementation((url: string) =>
      url.includes("/commits/") ? Promise.resolve({ data: `${COMMIT}\n` }) : serve(url),
    );

    const cat = await fetchTrashCatalog("RADARR");

    expect(cat.commit).toBe(COMMIT);
    const [url, config] = mockGet.mock.calls[0];
    expect(url).toBe(commitUrl());
    expect(config).toEqual({ headers: { Accept: "application/vnd.github.sha" } });
    expect(mockGet.mock.calls[1][0]).toBe(treeUrl(COMMIT));
  });

  it("fails the build, uncached, when the branch cannot be resolved to a commit", async () => {
    const serve = mockGet.getMockImplementation()!;
    mockGet.mockImplementation((url: string) =>
      url.includes("/commits/") ? Promise.resolve({ data: { sha: "not-a-commit" } }) : serve(url),
    );
    await expect(fetchTrashCatalog("RADARR")).rejects.toThrow("GitHub did not name a commit");

    mockGet.mockImplementation((url: string) =>
      url.includes("/commits/") ? Promise.reject(new Error("rate limited")) : serve(url),
    );
    await expect(fetchTrashCatalog("RADARR")).rejects.toThrow("Failed to resolve guide revision master: rate limited");

    // Nothing was cached: the next call builds, and succeeds.
    mockGet.mockImplementation(serve);
    expect((await fetchTrashCatalog("RADARR")).commit).toBe(COMMIT);
  });

  it("re-fetches when force is set", async () => {
    await fetchTrashCatalog("RADARR");
    const before = mockGet.mock.calls.length;
    await fetchTrashCatalog("RADARR", { force: true });
    // The whole build again: the commit, the tree and every file.
    expect(mockGet.mock.calls.length).toBe(2 * before);
  });
});

describe("catalogHasResource (cross-service gate)", () => {
  const cat: TrashCatalog = {
    service: "RADARR",
    ref: "master",
    fetchedAt: "2026-01-01T00:00:00Z",
    customFormats: [{ trash_id: "cf1", name: "AMZN", specifications: [] }],
    cfGroups: [],
    qualityProfiles: [{ trash_id: "qp1", name: "HD", cutoff: "Bluray-1080p", items: [] }],
    qualitySize: { trash_id: "qs1", type: "movie", qualities: [] },
    naming: { folder: {}, file: {} },
  };

  it("accepts ids present in this service's catalog", () => {
    expect(catalogHasResource(cat, "CUSTOM_FORMAT", "cf1")).toBe(true);
    expect(catalogHasResource(cat, "QUALITY_PROFILE", "qp1")).toBe(true);
    expect(catalogHasResource(cat, "QUALITY_DEFINITION", "qs1")).toBe(true);
    expect(catalogHasResource(cat, "NAMING", "naming")).toBe(true);
  });

  it("rejects ids from another service's catalog", () => {
    // A Sonarr custom-format trash_id is not in the Radarr catalog.
    expect(catalogHasResource(cat, "CUSTOM_FORMAT", "sonarr-cf")).toBe(false);
    expect(catalogHasResource(cat, "QUALITY_PROFILE", "sonarr-qp")).toBe(false);
    expect(catalogHasResource(cat, "QUALITY_DEFINITION", "series")).toBe(false);
  });

  it("rejects the wrong resource type for an id", () => {
    // cf1 is a custom format, not a quality profile.
    expect(catalogHasResource(cat, "QUALITY_PROFILE", "cf1")).toBe(false);
  });

  it("rejects naming when the catalog has none", () => {
    expect(catalogHasResource({ ...cat, naming: null }, "NAMING", "naming")).toBe(false);
  });
});

describe("deriveCategories", () => {
  it("uses the [Bracket] prefix as the category and merges groups that share it", () => {
    const cats = deriveCategories([
      { name: "[Audio] Audio Formats", customFormats: ["a1", "a2"] },
      { name: "[Audio] Audio Channels", customFormats: ["a3"] },
      { name: "[HDR Formats] HDR", customFormats: ["h1"] },
    ]);
    // Sorted by name; the two [Audio] groups merge into one "Audio" category.
    expect(cats.map((c) => c.name)).toEqual(["Audio", "HDR Formats"]);
    expect(cats.find((c) => c.name === "Audio")?.trashIds.sort()).toEqual(["a1", "a2", "a3"]);
  });

  it("falls back to the full name when there is no bracket", () => {
    const cats = deriveCategories([{ name: "Unwanted", customFormats: ["x"] }]);
    expect(cats[0].name).toBe("Unwanted");
  });
});

// Each test here serves its own tree and files instead of the shared ones above.
describe("empty trees, Sonarr paths, failed fetches and quality definitions", () => {
  function serve(tree: unknown, files: Record<string, unknown>) {
    mockGet.mockImplementation((url: string) => {
      if (url.includes("/commits/")) return Promise.resolve({ data: { sha: COMMIT } });
      if (url.includes("git/trees")) return Promise.resolve({ data: tree });
      const key = Object.keys(files).find((k) => url.endsWith(k));
      if (key) return Promise.resolve({ data: files[key] });
      return Promise.reject(new Error("Request failed with status code 404"));
    });
  }

  const blob = (path: string) => ({ path, type: "blob" });

  beforeEach(() => {
    appCache.clear();
    mockGet.mockReset();
    vi.clearAllMocks();
  });

  describe("fetchTrashCatalog", () => {
    it("builds an empty catalog when the tree has no entries", async () => {
      serve({}, {});
      const cat = await fetchTrashCatalog("SONARR");
      expect(cat.service).toBe("SONARR");
      expect(cat.customFormats).toEqual([]);
      expect(cat.cfGroups).toEqual([]);
      expect(cat.qualityProfiles).toEqual([]);
      expect(cat.qualitySize).toBeNull();
      expect(cat.naming).toBeNull();
      // Only the commit the branch names, and its tree, were requested.
      expect(mockGet).toHaveBeenCalledTimes(2);
      expect(logger.info).toHaveBeenCalledWith(
        "TrashSync",
        expect.stringContaining("0 quality-size, 0 naming"),
      );
    });

    it("uses the Sonarr paths, prefers the series quality-size, and sorts everything by name", async () => {
      serve(
        {
          tree: [
            blob("docs/json/sonarr/cf/z.json"),
            blob("docs/json/sonarr/cf/a.json"),
            blob("docs/json/sonarr/cf/readme.md"),
            blob("docs/json/sonarr/cf-groups/g2.json"),
            blob("docs/json/sonarr/cf-groups/g1.json"),
            blob("docs/json/sonarr/cf-groups/broken.json"),
            blob("docs/json/sonarr/quality-profiles/web.json"),
            blob("docs/json/sonarr/quality-profiles/bad.json"),
            blob("docs/json/sonarr/quality-profiles/anime.json"),
            blob("docs/json/sonarr/quality-size/anime.json"),
            blob("docs/json/sonarr/quality-size/series.json"),
            blob("docs/json/sonarr/quality-size/junk.json"),
            blob("docs/json/radarr/cf/radarr-only.json"),
          ],
        },
        {
          "cf/z.json": { trash_id: "z", name: "Zulu", specifications: [] },
          "cf/a.json": { trash_id: "a", name: "Alpha", specifications: [] },
          "cf-groups/g2.json": { name: "[Unwanted] Bad", custom_formats: [null, { trash_id: "z" }, {}] },
          "cf-groups/g1.json": { name: "[Audio] Good", trash_id: "g1", custom_formats: [] },
          "cf-groups/broken.json": { name: "No list" },
          "quality-profiles/web.json": { trash_id: "w", name: "WEB", items: [] },
          "quality-profiles/bad.json": { trash_id: "x", name: "No items" },
          "quality-profiles/anime.json": { trash_id: "an", name: "Anime", items: [] },
          "quality-size/anime.json": { trash_id: "qa", type: "anime", qualities: [] },
          "quality-size/series.json": { trash_id: "qs", type: "series", qualities: [] },
          "quality-size/junk.json": { trash_id: "qj", type: "series" },
        },
      );

      const cat = await fetchTrashCatalog("SONARR");
      expect(cat.customFormats.map((c) => c.name)).toEqual(["Alpha", "Zulu"]);
      expect(cat.cfGroups.map((g) => g.name)).toEqual(["[Audio] Good", "[Unwanted] Bad"]);
      // Null/empty entries in a group's list are dropped.
      expect(cat.cfGroups[1].customFormats).toEqual(["z"]);
      expect(cat.cfGroups[1].trash_id).toBeUndefined();
      expect(cat.qualityProfiles.map((p) => p.trash_id)).toEqual(["an", "w"]);
      expect(cat.qualitySize?.trash_id).toBe("qs");
      expect(cat.naming).toBeNull();
      // A non-JSON file and another service's file are never fetched.
      const urls = mockGet.mock.calls.map((c) => c[0] as string);
      expect(urls.some((u) => u.endsWith("readme.md"))).toBe(false);
      expect(urls.some((u) => u.includes("radarr-only"))).toBe(false);
    });

    it("falls back to the first valid quality-size when none matches the service type", async () => {
      serve(
        { tree: [blob("docs/json/radarr/quality-size/sqp.json"), blob("docs/json/radarr/quality-size/anime.json")] },
        {
          "quality-size/sqp.json": { trash_id: "sqp", type: "sqp-streaming", qualities: [] },
          "quality-size/anime.json": { trash_id: "anime", type: "anime", qualities: [] },
        },
      );
      const cat = await fetchTrashCatalog("RADARR");
      expect(cat.qualitySize?.trash_id).toBe("sqp");
    });

    it("fails the whole build (and caches nothing) when one guide file cannot be fetched", async () => {
      serve(
        { tree: [blob("docs/json/radarr/cf/ok.json"), blob("docs/json/radarr/cf/missing.json")] },
        { "cf/ok.json": { trash_id: "ok", name: "OK", specifications: [] } },
      );
      await expect(fetchTrashCatalog("RADARR")).rejects.toThrow(
        "Failed to fetch guide file docs/json/radarr/cf/missing.json: Request failed with status code 404",
      );
      expect(logger.warn).toHaveBeenCalledWith(
        "TrashSync",
        expect.stringContaining("docs/json/radarr/cf/missing.json"),
      );

      // Not cached: the next call rebuilds and succeeds once the file is back.
      serve(
        { tree: [blob("docs/json/radarr/cf/ok.json")] },
        { "cf/ok.json": { trash_id: "ok", name: "OK", specifications: [] } },
      );
      const cat = await fetchTrashCatalog("RADARR");
      expect(cat.customFormats.map((c) => c.trash_id)).toEqual(["ok"]);
    });

    it("propagates a tree fetch failure", async () => {
      mockGet.mockRejectedValue(new Error("rate limited"));
      await expect(fetchTrashCatalog("RADARR")).rejects.toThrow("rate limited");
    });

    it("fetches more files than the concurrency limit, keeping every result in order", async () => {
      const tree = { tree: [] as { path: string; type: string }[] };
      const files: Record<string, unknown> = {};
      for (let i = 0; i < 30; i++) {
        const id = `cf${String(i).padStart(2, "0")}`;
        tree.tree.push(blob(`docs/json/radarr/cf/${id}.json`));
        files[`cf/${id}.json`] = { trash_id: id, name: id.toUpperCase(), specifications: [] };
      }
      serve(tree, files);
      const cat = await fetchTrashCatalog("RADARR");
      expect(cat.customFormats).toHaveLength(30);
      expect(cat.customFormats[0].trash_id).toBe("cf00");
      expect(cat.customFormats[29].trash_id).toBe("cf29");
    });
  });

  describe("catalogHasResource", () => {
    const empty: TrashCatalog = {
      service: "RADARR",
      ref: "master",
      fetchedAt: "2026-01-01T00:00:00Z",
      customFormats: [],
      cfGroups: [],
      qualityProfiles: [],
      qualitySize: null,
      naming: null,
    };

    it("rejects a quality definition when the catalog has no quality-size", () => {
      expect(catalogHasResource(empty, "QUALITY_DEFINITION", "qs1")).toBe(false);
    });

    it("rejects a quality definition whose id differs", () => {
      const cat = { ...empty, qualitySize: { trash_id: "qs1", type: "movie", qualities: [] } };
      expect(catalogHasResource(cat, "QUALITY_DEFINITION", "other")).toBe(false);
      expect(catalogHasResource(cat, "QUALITY_DEFINITION", "qs1")).toBe(true);
    });

    it("rejects PROFILE_CF, which names a profile rather than a guide item", () => {
      // The assignment route validates a PROFILE_CF overlay by its custom formats.
      expect(catalogHasResource(empty, "PROFILE_CF", "x")).toBe(false);
    });
  });
});
