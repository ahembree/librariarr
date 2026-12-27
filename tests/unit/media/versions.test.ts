import { describe, expect, it } from "vitest";
import { editionFromPath, editionOf, mediaVersions, versionTitle, versionsLine } from "@/lib/media/versions";
import { qualityChips, versionQualities } from "@/lib/media/quality-chips";
import { listVersions, type VersionCopy } from "@/lib/media/item-versions";

const words = { words: true };

describe("mediaVersions", () => {
  it("lists every version and leaves Plex's optimized copies out", () => {
    const media = [{ id: 1 }, { id: 2, proxyType: 42 }, { id: 3 }];
    expect(mediaVersions(media as never).map((m) => (m as unknown as { id: number }).id)).toEqual([1, 3]);
  });

  it("keeps an optimized copy that is all there is", () => {
    expect(mediaVersions([{ proxyType: 42 }] as never)).toHaveLength(1);
    expect(mediaVersions(undefined)).toEqual([]);
  });
});

describe("editions", () => {
  it("reads an edition tag, for a show too", () => {
    expect(editionFromPath("/m/Movie 1 (2001) {edition-Extended}/Movie 1.mkv", { words: false })).toBe("Extended");
  });

  it("reads the usual words in a movie's file name only", () => {
    expect(editionFromPath("/m/Movie 1 (2001)/Movie.1.2001.Extended.1080p.mkv", words)).toMatch(/extended/i);
    expect(editionFromPath("/m/Movie 1 (2001)/Movie.1.2001.Extended.1080p.mkv", { words: false })).toBeNull();
    expect(editionFromPath("/m/Movie 1 (2001)/Movie 1.mkv", words)).toBeNull();
    expect(editionFromPath(null, words)).toBeNull();
  });

  it("prefers the server's edition for one version, the file's own among several", () => {
    const path = "/m/Movie 1 {edition-Extended}.mkv";
    expect(editionOf({ editionTitle: "Theatrical", path, isMovie: true, several: false })).toBe("Theatrical");
    expect(editionOf({ editionTitle: "Theatrical", path, isMovie: true, several: true })).toBe("Extended");
  });
});

describe("what a list row shows of its versions", () => {
  const row = {
    resolution: "4k", dynamicRange: "HDR10", audioProfile: null, edition: "Extended", versionCount: 2,
    versions: [
      { position: 1, resolution: "1080", dynamicRange: "SDR", audioProfile: "Dolby Atmos", edition: "Theatrical" },
      { position: 0, resolution: "4k", dynamicRange: "HDR10", audioProfile: null, edition: "Extended" },
    ],
  };

  it("gives each distinct value once, the main version's first", () => {
    expect(versionQualities(row)).toEqual({
      resolutions: ["4K", "1080P"], dynamicRanges: ["HDR10", "SDR"],
      audioProfiles: ["Dolby Atmos"], editions: ["Extended", "Theatrical"],
    });
    expect(qualityChips(row, "video").map((c) => c.label)).toEqual(["4K", "1080P", "HDR10", "SDR", "Dolby Atmos"]);
  });

  it("names the editions and the count, and nothing for a plain single file", () => {
    expect(versionsLine(row)).toBe("2 versions · Extended, Theatrical");
    expect(versionsLine({ edition: "Extended", versionCount: 1 })).toBe("Extended");
    expect(versionsLine({ versionCount: 3, versions: [] })).toBe("3 versions");
    expect(versionsLine({ edition: null, versionCount: 1 })).toBeNull();
    expect(versionsLine({ versionCount: null })).toBeNull();
  });

  it("titles a version by its edition, its quality, then the server's name", () => {
    const none = { edition: null, name: null, resolution: null, dynamicRange: null };
    expect(versionTitle({ ...none, edition: "IMAX", resolution: "4k" })).toBe("IMAX");
    expect(versionTitle({ ...none, resolution: "2160", dynamicRange: "HDR10" })).toBe("4K HDR10");
    expect(versionTitle({ ...none, resolution: "1080", dynamicRange: "SDR" })).toBe("1080P");
    expect(versionTitle({ ...none, name: "Remux" })).toBe("Remux");
    expect(versionTitle(none)).toBe("Version");
  });
});

describe("listVersions", () => {
  const file = (id: string, resolution: string) => ({
    id, edition: null, resolution, videoWidth: null, videoHeight: null, videoCodec: null, videoProfile: null,
    videoBitDepth: null, videoBitrate: null, dynamicRange: null, audioCodec: null, audioProfile: null,
    audioChannels: null, container: "mkv", fileSize: BigInt(5), filePath: "/m/a.mkv", duration: 1,
  });
  const copy = (id: string, extra: Partial<VersionCopy> = {}): VersionCopy => ({
    ...file(id, "720"), versionCount: 1, versions: [],
    library: { title: "Movies", mediaServer: { id: `s-${id}`, name: "Server A", type: "PLEX" } }, ...extra,
  });

  it("lists an item's stored set in order, and a single file from its own columns", () => {
    const versions = listVersions([
      copy("a", {
        versionCount: 2,
        versions: [
          { ...file("v2", "1080"), name: null, position: 1 },
          { ...file("v1", "4k"), name: "UHD", position: 0 },
        ],
      }),
      copy("b"),
    ]);
    expect(versions.map((v) => [v.id, v.mediaItemId, v.resolution, v.isMain, v.fileSize])).toEqual([
      ["v1", "a", "4k", true, "5"], ["v2", "a", "1080", false, "5"], ["b", "b", "720", true, "5"],
    ]);
  });

  it("leaves out a copy the server holds no file for", () => {
    expect(listVersions([copy("a", { versionCount: 0 })])).toEqual([]);
    expect(listVersions([copy("a", { versionCount: null })])).toHaveLength(1);
  });
});
