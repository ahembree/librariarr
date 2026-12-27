import { describe, it, expect, vi, afterEach } from "vitest";
import {
  applyCommonFilters,
  applyStartsWithFilter,
  intEqualsFilter,
  INT_MAX,
  INT_MIN,
} from "@/lib/filters/build-where";
import { RESOLUTION_DB_VALUES } from "@/lib/conditions/constants";
import { escapeLike } from "@/lib/filters/escape-like";
import { escapeLike as reExportedEscapeLike } from "@/lib/conditions/where-builder";
import type { Prisma } from "@/generated/prisma/client";

/**
 * What a file is, is matched against the item's own columns OR one of its
 * stored versions with the same clause ("versions" below). Checks that the two
 * halves are the same and folds the item's half back into `where`, so each
 * test reads the clause a filter builds.
 */
function foldVersions(where: Prisma.MediaItemWhereInput): Prisma.MediaItemWhereInput {
  const and = (where.AND ?? []) as Prisma.MediaItemWhereInput[];
  const i = and.findIndex((c) => Array.isArray(c.OR) && c.OR.length === 2 && c.OR[1].versions);
  if (i < 0) return where;
  const [file, inVersions] = and[i].OR as Prisma.MediaItemWhereInput[];
  expect(inVersions).toEqual({ versions: { some: file } });
  const { AND: fileAnd = [], ...columns } = file;
  const rest = [...(fileAnd as Prisma.MediaItemWhereInput[]), ...and.filter((_, n) => n !== i)];
  const folded = { ...where, ...columns };
  if (rest.length > 0) folded.AND = rest;
  else delete folded.AND;
  return folded;
}

function buildWhere(params: Record<string, string>): Prisma.MediaItemWhereInput {
  const where: Prisma.MediaItemWhereInput = {};
  applyCommonFilters(where, new URLSearchParams(params));
  return foldVersions(where);
}

function build(qs: string, where: Prisma.MediaItemWhereInput = {}, ...rest: unknown[]) {
  (applyCommonFilters as (...a: unknown[]) => void)(where, new URLSearchParams(qs), ...rest);
  return foldVersions(where) as Record<string, unknown>;
}

const ALL_KNOWN = Object.values(RESOLUTION_DB_VALUES).flat();

afterEach(() => {
  vi.useRealTimers();
});

describe("applyCommonFilters", () => {
  describe("versions", () => {
    const raw = (qs: string) => {
      const where: Prisma.MediaItemWhereInput = {};
      applyCommonFilters(where, new URLSearchParams(qs));
      return where;
    };

    it("asks several file filters of one version, the main one or a stored one", () => {
      const file = {
        dynamicRange: "Dolby Vision",
        resolution: { in: ["4k", "2160", "2160p"], mode: "insensitive" },
      };
      expect(raw("resolution=4K&dynamicRange=Dolby Vision")).toEqual({
        AND: [{ OR: [file, { versions: { some: file } }] }],
      });
    });

    it("leaves what the versions do not store on the item alone", () => {
      expect(raw("studio=A24&contentRating=R")).toEqual({
        studio: { contains: "A24", mode: "insensitive" },
        contentRating: "R",
      });
    });

    it("asks every column a version stores of that same version", () => {
      const file = {
        scanType: { contains: "progressive", mode: "insensitive" },
        videoFrameRate: "24p",
        aspectRatio: "1.85",
        audioSamplingRate: 48000,
        audioBitrate: { gte: 3000 },
      };
      expect(raw("scanType=progressive&videoFrameRate=24p&aspectRatio=1.85&audioSamplingRate=48000&audioBitrateConditions=gte:3000")).toEqual({
        AND: [{ OR: [file, { versions: { some: file } }] }],
      });
    });

    it("matches an edition on any version", () => {
      expect(raw("edition=Extended")).toEqual({
        AND: [{ OR: [{ edition: "Extended" }, { versions: { some: { edition: "Extended" } } }] }],
      });
      expect(foldVersions(raw("edition=Extended|IMAX"))).toEqual({ edition: { in: ["Extended", "IMAX"] } });
    });

    it("filters on holding several versions", () => {
      expect(raw("multipleVersions=true")).toEqual({ versionCount: { gt: 1 } });
      expect(raw("multipleVersions=false")).toEqual({ versionCount: { lte: 1 } });
      expect(raw("multipleVersions=junk")).toEqual({});
    });
  });

  describe("resolution filter", () => {
    it("maps 4K to database values", () => {
      const where = buildWhere({ resolution: "4K" });
      expect(where.resolution).toEqual({ in: ["4k", "2160", "2160p"], mode: "insensitive" });
    });

    it("maps 1080P to database values", () => {
      const where = buildWhere({ resolution: "1080P" });
      expect(where.resolution).toEqual({ in: ["1080", "1080p"], mode: "insensitive" });
    });

    it("handles multi-select resolution with OR", () => {
      const where = buildWhere({ resolution: "4K|1080P" });
      expect(where.resolution).toBeUndefined();
      expect(where.AND).toEqual([
        {
          OR: [
            { resolution: { in: ["4k", "2160", "2160p"], mode: "insensitive" } },
            { resolution: { in: ["1080", "1080p"], mode: "insensitive" } },
          ],
        },
      ]);
    });

    it("handles Other resolution as a non-null value outside every known spelling", () => {
      const allKnown = ["4k", "2160", "2160p", "1080", "1080p", "720", "720p", "480", "480p", "sd", "360", "360p"];
      expect(buildWhere({ resolution: "Other" }).AND).toEqual([
        { resolution: { not: null } },
        { NOT: { resolution: { in: allKnown, mode: "insensitive" } } },
      ]);
      // Inside a multi-select it is the same pair, as one OR branch.
      expect(buildWhere({ resolution: "4K|Other" }).AND).toEqual([
        {
          OR: [
            { resolution: { in: ["4k", "2160", "2160p"], mode: "insensitive" } },
            { AND: [{ resolution: { not: null } }, { NOT: { resolution: { in: allKnown, mode: "insensitive" } } }] },
          ],
        },
      ]);
    });

    // With the stored values grouped by label (`loadResolutionSpellings`), a
    // label matches what `normalizeResolutionLabel` calls it — the label the
    // quality chips show — not only its fixed spellings.
    describe("with resolution spellings", () => {
      const spellings = new Map([
        ["480P", ["480", "576"]],
        ["1080P", ["1080", "1024"]],
        ["Other", ["", "weird"]],
      ]);
      const build = (resolution: string) => {
        const where: Prisma.MediaItemWhereInput = {};
        applyCommonFilters(where, new URLSearchParams({ resolution }), undefined, spellings);
        return foldVersions(where).AND as Prisma.MediaItemWhereInput[];
      };

      it("matches every stored value the label covers", () => {
        expect(build("480P")).toEqual([{ resolution: { in: ["480", "576"] } }]);
      });

      it("ORs a multi-select", () => {
        expect(build("480P|1080P")).toEqual([
          { OR: [{ resolution: { in: ["480", "576"] } }, { resolution: { in: ["1080", "1024"] } }] },
        ]);
      });

      // A movie, episode or track card shows no chip for a missing resolution,
      // so on those listings it is not Other.
      it("leaves a missing resolution out of Other by default", () => {
        expect(build("Other")).toEqual([{ resolution: { in: ["", "weird"] } }]);
      });

      it("takes a missing resolution as Other where the chips count it so", () => {
        const where: Prisma.MediaItemWhereInput = {};
        applyCommonFilters(where, new URLSearchParams({ resolution: "Other" }), undefined, spellings, {
          resolutionOtherIncludesNull: true,
        });
        expect(foldVersions(where).AND).toEqual([
          { OR: [{ resolution: { in: ["", "weird"] } }, { resolution: null }] },
        ]);
      });

      it("matches nothing for a label no stored value has", () => {
        expect(build("4K")).toEqual([{ resolution: { in: [] } }]);
      });

      it("matches a value that is not a label as a stored value", () => {
        expect(build("1440")).toEqual([{ resolution: { in: ["1440"] } }]);
      });
    });
  });

  describe("string contains filters", () => {
    it("applies videoCodec filter", () => {
      const where = buildWhere({ videoCodec: "h264" });
      expect(where.videoCodec).toEqual({ contains: "h264", mode: "insensitive" });
    });

    it("applies multi-select videoCodec with OR", () => {
      const where = buildWhere({ videoCodec: "h264|hevc" });
      expect(where.videoCodec).toBeUndefined();
      expect(where.AND).toEqual([
        {
          OR: [
            { videoCodec: { contains: "h264", mode: "insensitive" } },
            { videoCodec: { contains: "hevc", mode: "insensitive" } },
          ],
        },
      ]);
    });
  });

  describe("LIKE metacharacter escaping", () => {
    // Prisma's `contains` / `startsWith` compile to LIKE without escaping,
    // so live `?search=1_ Things` matched "10 Things…" and `?search=%`
    // matched everything. The escaped value must be what reaches Prisma.
    it("escapes % _ and \\ in a single contains filter", () => {
      const where = buildWhere({ videoCodec: "h_264%\\" });
      expect(where.videoCodec).toEqual({ contains: "h\\_264\\%\\\\", mode: "insensitive" });
    });

    it("escapes every value of a multi-select contains filter", () => {
      const where = buildWhere({ videoCodec: "h_264|%" });
      const andClauses = where.AND as Prisma.MediaItemWhereInput[];
      const orClause = andClauses.find((c) => "OR" in c);
      expect(orClause).toEqual({
        OR: [
          { videoCodec: { contains: "h\\_264", mode: "insensitive" } },
          { videoCodec: { contains: "\\%", mode: "insensitive" } },
        ],
      });
    });

    it("escapes the stream audio codec contains filter", () => {
      const where = buildWhere({ streamAudioCodec: "a_c%" });
      const andClauses = where.AND as Prisma.MediaItemWhereInput[];
      expect(andClauses).toContainEqual({
        streams: { some: { streamType: 2, codec: { contains: "a\\_c\\%", mode: "insensitive" } } },
      });
    });

    it("escapes a startsWith value and leaves A-Z untouched", () => {
      const where: Prisma.MediaItemWhereInput = {};
      applyStartsWithFilter(where, "title", "%");
      expect(where.title).toEqual({ startsWith: "\\%", mode: "insensitive" });

      const letter: Prisma.MediaItemWhereInput = {};
      applyStartsWithFilter(letter, "title", "A");
      expect(letter.title).toEqual({ startsWith: "A", mode: "insensitive" });

      const merged: Prisma.MediaItemWhereInput = { parentTitle: { not: null } };
      applyStartsWithFilter(merged, "parentTitle", "_");
      expect(merged.parentTitle).toEqual({ not: null, startsWith: "\\_", mode: "insensitive" });
    });

    it("escapeLike escapes exactly the three LIKE metacharacters", () => {
      expect(escapeLike("1_ Things")).toBe("1\\_ Things");
      expect(escapeLike("%Things%Hate")).toBe("\\%Things\\%Hate");
      expect(escapeLike("a\\b")).toBe("a\\\\b");
      expect(escapeLike("plain title")).toBe("plain title");
      // The rule engine's import path is a re-export of the same function.
      expect(reExportedEscapeLike).toBe(escapeLike);
    });
  });

  describe("exact match filters", () => {
    it("applies dynamicRange filter", () => {
      const where = buildWhere({ dynamicRange: "HDR10" });
      expect(where.dynamicRange).toBe("HDR10");
    });

    it("applies multi-select dynamicRange with in", () => {
      const where = buildWhere({ dynamicRange: "HDR10|SDR" });
      expect(where.dynamicRange).toEqual({ in: ["HDR10", "SDR"] });
    });
  });

  describe("integer filters", () => {
    it("applies single audioChannels filter", () => {
      const where = buildWhere({ audioChannels: "6" });
      expect(where.audioChannels).toBe(6);
    });

    it("applies multi-select audioChannels with in", () => {
      const where = buildWhere({ audioChannels: "6|8" });
      expect(where.audioChannels).toEqual({ in: [6, 8] });
    });
  });

  describe("file size range", () => {
    it("applies min file size as BigInt", () => {
      const where = buildWhere({ fileSizeMin: "1073741824" });
      expect(where.fileSize).toEqual({ gte: BigInt("1073741824") });
    });

    it("applies max file size as BigInt", () => {
      const where = buildWhere({ fileSizeMax: "5368709120" });
      expect(where.fileSize).toEqual({ lte: BigInt("5368709120") });
    });

    it("applies both min and max file size", () => {
      const where = buildWhere({ fileSizeMin: "100", fileSizeMax: "200" });
      expect(where.fileSize).toEqual({ gte: BigInt(100), lte: BigInt(200) });
    });

    it("ignores malformed file size without throwing (BigInt() would throw)", () => {
      // Previously BigInt("abc")/BigInt("1.5") threw synchronously → unhandled 500.
      expect(() => buildWhere({ fileSizeMin: "abc" })).not.toThrow();
      expect(buildWhere({ fileSizeMin: "abc" }).fileSize).toBeUndefined();
      expect(buildWhere({ fileSizeMax: "12.5" }).fileSize).toBeUndefined();
      // A valid min alongside a malformed max keeps only the valid bound.
      expect(buildWhere({ fileSizeMin: "100", fileSizeMax: "nope" }).fileSize).toEqual({ gte: BigInt(100) });
    });
  });

  describe("duration range", () => {
    it("applies duration min and max", () => {
      const where = buildWhere({ durationMin: "3600000", durationMax: "7200000" });
      expect(where.duration).toEqual({ gte: 3600000, lte: 7200000 });
    });

    it("ignores non-numeric duration (NaN would 500 at query time)", () => {
      expect(buildWhere({ durationMin: "abc" }).duration).toBeUndefined();
    });
  });

  describe("malformed date ranges", () => {
    it("ignores invalid date range params instead of producing an Invalid Date clause", () => {
      expect(buildWhere({ lastPlayedAtMin: "not-a-date" }).lastPlayedAt).toBeUndefined();
      expect(buildWhere({ addedAtMax: "garbage" }).addedAt).toBeUndefined();
      expect(buildWhere({ originallyAvailableAtMin: "xyz" }).originallyAvailableAt).toBeUndefined();
    });
  });

  describe("condition filters", () => {
    it("applies single year condition", () => {
      const where = buildWhere({ yearConditions: "gte:2020" });
      expect(where.year).toEqual({ gte: 2020 });
    });

    it("applies multiple year conditions with AND", () => {
      const where = buildWhere({ yearConditions: "gte:2020|lte:2024", yearLogic: "and" });
      expect(where.year).toBeUndefined();
      expect(where.AND).toEqual([{ year: { gte: 2020 } }, { year: { lte: 2024 } }]);
    });

    it("applies multiple year conditions with OR", () => {
      const where = buildWhere({ yearConditions: "eq:2020|eq:2024", yearLogic: "or" });
      expect(where.AND).toEqual([{ OR: [{ year: 2020 }, { year: 2024 }] }]);
    });

    it("applies play count condition", () => {
      const where = buildWhere({ playCountConditions: "gt:5" });
      expect(where.playCount).toEqual({ gt: 5 });
    });
  });

  describe("genre filter", () => {
    it("applies genre array_contains", () => {
      const where = buildWhere({ genre: "Action" });
      const andClauses = where.AND as Prisma.MediaItemWhereInput[];
      expect(andClauses).toBeDefined();
      expect(andClauses[0]).toEqual({ genres: { array_contains: "Action" } });
    });

    it("applies multiple genres as AND", () => {
      const where = buildWhere({ genre: "Action|Comedy" });
      expect(where.AND).toEqual([
        { genres: { array_contains: "Action" } },
        { genres: { array_contains: "Comedy" } },
      ]);
    });

    it("matches any stored spelling of a genre when given them", () => {
      // `array_contains` is case-sensitive; the dropdown offers one entry per
      // genre whatever its case, so the filter must cover every spelling.
      const where: Prisma.MediaItemWhereInput = {};
      applyCommonFilters(
        where,
        new URLSearchParams({ genre: "SCI-FI|Drama" }),
        new Map([["sci-fi", ["Sci-Fi", "sci-fi"]], ["drama", ["Drama"]]]),
      );
      expect(where.AND).toEqual([
        { OR: [{ genres: { array_contains: "Sci-Fi" } }, { genres: { array_contains: "sci-fi" } }] },
        { genres: { array_contains: "Drama" } },
      ]);
    });
  });

  describe("date filters", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    // "N days" reaches back to midnight UTC N days ago, whatever the server's zone.
    it("applies lastPlayedAtDays filter", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2025-06-15T18:30:00.000Z"));
      const where = buildWhere({ lastPlayedAtDays: "30" });
      expect(where.lastPlayedAt).toEqual({ gte: new Date("2025-05-16T00:00:00.000Z") });
    });

    it("applies addedAtDays filter", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2025-06-15T00:30:00.000Z"));
      const where = buildWhere({ addedAtDays: "7" });
      expect(where.addedAt).toEqual({ gte: new Date("2025-06-08T00:00:00.000Z") });
    });

    it("ignores a non-positive day count", () => {
      expect(buildWhere({ addedAtDays: "0" }).addedAt).toBeUndefined();
      expect(buildWhere({ lastPlayedAtDays: "-5" }).lastPlayedAt).toBeUndefined();
    });

    it("ends a max date at the last millisecond of that UTC day", () => {
      expect(buildWhere({ addedAtMin: "2024-03-01", addedAtMax: "2024-03-31" }).addedAt).toEqual({
        gte: new Date("2024-03-01T00:00:00.000Z"),
        lte: new Date("2024-03-31T23:59:59.999Z"),
      });
    });
  });

  describe("no filters", () => {
    it("returns empty where when no params", () => {
      const where = buildWhere({});
      expect(where).toEqual({});
    });
  });
  describe("an existing AND", () => {
    it("keeps an existing array AND and appends to it", () => {
      const w = build("genre=Action", { AND: [{ title: "x" }] });
      expect(w.AND).toEqual([{ title: "x" }, { genres: { array_contains: "Action" } }]);
    });

    it("wraps an existing single AND object", () => {
      const w = build("genre=Action", { AND: { title: "x" } });
      expect(w.AND).toEqual([{ title: "x" }, { genres: { array_contains: "Action" } }]);
    });

    it("leaves AND untouched when nothing is added", () => {
      const w = build("", {});
      expect(w).toEqual({});
    });
  });

  describe("resolution labels, Other and spellings", () => {
    it("multi-select without spellings ORs known labels and Other, ignoring unknown labels", () => {
      const w = build("resolution=4K|Other|Bogus");
      expect(w.AND).toEqual([
        {
          OR: [
            { resolution: { in: RESOLUTION_DB_VALUES["4K"], mode: "insensitive" } },
            { AND: [{ resolution: { not: null } }, { NOT: { resolution: { in: ALL_KNOWN, mode: "insensitive" } } }] },
          ],
        },
      ]);
    });

    it("multi-select of only unknown labels adds nothing", () => {
      expect(build("resolution=Foo|Bar").AND).toBeUndefined();
    });

    it("single Other and single raw value without spellings", () => {
      expect(build("resolution=Other").AND).toEqual([
        { resolution: { not: null } },
        { NOT: { resolution: { in: ALL_KNOWN, mode: "insensitive" } } },
      ]);
      expect(build("resolution=576").resolution).toBe("576");
      expect(build("resolution=720P").resolution).toEqual({ in: RESOLUTION_DB_VALUES["720P"], mode: "insensitive" });
    });

    it("with spellings: one clause per label, unknown labels matched as stored values", () => {
      const spellings = new Map([["480P", ["480", "576"]]]);
      expect(build("resolution=480P", {}, undefined, spellings).AND).toEqual([{ resolution: { in: ["480", "576"] } }]);
      expect(build("resolution=4K|weird", {}, undefined, spellings).AND).toEqual([
        { OR: [{ resolution: { in: [] } }, { resolution: { in: ["weird"] } }] },
      ]);
    });

    it("Other includes NULL only when asked", () => {
      const spellings = new Map([["Other", ["999"]]]);
      expect(build("resolution=Other", {}, undefined, spellings, { resolutionOtherIncludesNull: true }).AND).toEqual([
        { OR: [{ resolution: { in: ["999"] } }, { resolution: null }] },
      ]);
      expect(build("resolution=Other", {}, undefined, spellings).AND).toEqual([{ resolution: { in: ["999"] } }]);
    });
  });

  describe("contains and exact string filters", () => {
    it("contains filters: single value sets the field, several OR into AND", () => {
      const w = build("videoCodec=h_264&studio=A|B");
      expect(w.videoCodec).toEqual({ contains: "h\\_264", mode: "insensitive" });
      expect(w.AND).toEqual([{ OR: [{ studio: { contains: "A", mode: "insensitive" } }, { studio: { contains: "B", mode: "insensitive" } }] }]);
    });

    it("exact filters: single value or `in`", () => {
      const w = build("dynamicRange=HDR10&contentRating=PG|R");
      expect(w.dynamicRange).toBe("HDR10");
      expect(w.contentRating).toEqual({ in: ["PG", "R"] });
    });

    it("parseMulti ignores an all-empty pipe list", () => {
      expect(build("container=||")).toEqual({});
    });
  });

  describe("integer multi-select", () => {
    it("single, several, junk and out-of-range values", () => {
      expect(build("audioChannels=6").audioChannels).toBe(6);
      expect(build("audioChannels=2|6|x").audioChannels).toEqual({ in: [2, 6] });
      expect(build("videoBitDepth=99999999999").videoBitDepth).toEqual({ in: [] });
      expect(build("audioSamplingRate=abc").audioSamplingRate).toBeUndefined();
    });
  });

  describe("condition operators and bounds", () => {
    it("bare numbers are equality, invalid parts are dropped", () => {
      expect(build("yearConditions=2001").year).toBe(2001);
      expect(build("yearConditions=gt:abc|xyz").year).toBeUndefined();
    });

    it("each operator maps to its Prisma comparison", () => {
      expect(build("yearConditions=gt:1").year).toEqual({ gt: 1 });
      expect(build("yearConditions=lt:1").year).toEqual({ lt: 1 });
      expect(build("yearConditions=gte:1").year).toEqual({ gte: 1 });
      expect(build("yearConditions=lte:1").year).toEqual({ lte: 1 });
      expect(build("yearConditions=eq:1").year).toBe(1);
      expect(build("yearConditions=weird:1").year).toBe(1);
    });

    it("out-of-range bounds keep their meaning", () => {
      expect(build("yearConditions=lt:3000000000").year).toEqual({ lte: INT_MAX });
      expect(build("yearConditions=gt:3000000000").year).toEqual({ in: [] });
      expect(build("yearConditions=gte:-3000000000").year).toEqual({ gte: INT_MIN });
      expect(build("yearConditions=eq:-3000000000").year).toEqual({ in: [] });
      expect(build("ratingConditions=lt:1e309").rating).toEqual({ lte: 1e308 });
    });

    it("several conditions combine with AND by default, or OR", () => {
      expect(build("playCountConditions=gte:1|lte:5").AND).toEqual([{ playCount: { gte: 1 } }, { playCount: { lte: 5 } }]);
      expect(build("audienceRatingConditions=lt:2|gt:8&audienceRatingLogic=or").AND).toEqual([
        { OR: [{ audienceRating: { lt: 2 } }, { audienceRating: { gt: 8 } }] },
      ]);
      expect(build("videoBitrateConditions=gt:100&audioBitrateConditions=lt:9").videoBitrate).toEqual({ gt: 100 });
    });

    it("filters on each of Plex's per-provider ratings", () => {
      const where = build("imdbRatingConditions=gte:7&tmdbRatingConditions=lt:5&rtCriticRatingConditions=gt:9&rtAudienceRatingConditions=lt:2|gt:8&rtAudienceRatingLogic=or");
      expect(where.imdbRating).toEqual({ gte: 7 });
      expect(where.tmdbRating).toEqual({ lt: 5 });
      expect(where.rtCriticRating).toEqual({ gt: 9 });
      expect(where.AND).toEqual([{ OR: [{ rtAudienceRating: { lt: 2 } }, { rtAudienceRating: { gt: 8 } }] }]);
    });
  });

  describe("genre spellings", () => {
    it("each genre is required; spellings make it case-insensitive", () => {
      const spellings = new Map([["sci-fi", ["Sci-Fi", "sci-fi"]]]);
      expect(build("genre=SCI-FI|Drama", {}, spellings).AND).toEqual([
        { OR: [{ genres: { array_contains: "Sci-Fi" } }, { genres: { array_contains: "sci-fi" } }] },
        { genres: { array_contains: "Drama" } },
      ]);
    });
  });

  describe("file size and duration bounds", () => {
    it("file size bounds, clamped, and junk skipped", () => {
      expect(build("fileSizeMin=10&fileSizeMax=20").fileSize).toEqual({ gte: 10n, lte: 20n });
      expect(build("fileSizeMax=99999999999999999999").fileSize).toEqual({ lte: 2n ** 63n - 1n });
      expect(build("fileSizeMin=-99999999999999999999").fileSize).toEqual({ gte: -(2n ** 63n) });
      expect(build("fileSizeMin=1.5&fileSizeMax=%20").fileSize).toBeUndefined();
    });

    it("duration bounds", () => {
      expect(build("durationMin=5").duration).toEqual({ gte: 5 });
      expect(build("durationMax=9999999999").duration).toEqual({ lte: INT_MAX });
      expect(build("durationMin=x").duration).toBeUndefined();
    });
  });

  describe("date windows and ranges", () => {
    it("days-ago windows start at UTC midnight", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2025-06-15T15:30:00Z"));
      expect(build("lastPlayedAtDays=5").lastPlayedAt).toEqual({ gte: new Date("2025-06-10T00:00:00Z") });
      expect(build("addedAtDays=1").addedAt).toEqual({ gte: new Date("2025-06-14T00:00:00Z") });
      expect(build("originallyAvailableAtDays=2").originallyAvailableAt).toEqual({ gte: new Date("2025-06-13T00:00:00Z") });
    });

    it("non-positive or junk day counts are ignored, not treated as ranges", () => {
      const w = build("lastPlayedAtDays=0&lastPlayedAtMin=2020-01-01&addedAtDays=x&originallyAvailableAtDays=-3");
      expect(w.lastPlayedAt).toBeUndefined();
      expect(w.addedAt).toBeUndefined();
      expect(w.originallyAvailableAt).toBeUndefined();
    });

    it("huge day counts clamp to the earliest storable date", () => {
      expect(build("addedAtDays=300000000").addedAt).toEqual({ gte: new Date("0001-01-01T00:00:00.000Z") });
    });

    it("min/max ranges; max is the end of its UTC day", () => {
      expect(build("lastPlayedAtMin=2024-01-01&lastPlayedAtMax=2024-01-31").lastPlayedAt).toEqual({
        gte: new Date("2024-01-01T00:00:00Z"),
        lte: new Date("2024-01-31T23:59:59.999Z"),
      });
      expect(build("addedAtMax=2024-02-01").addedAt).toEqual({ lte: new Date("2024-02-01T23:59:59.999Z") });
      expect(build("addedAtMin=2024-02-01").addedAt).toEqual({ gte: new Date("2024-02-01T00:00:00Z") });
      expect(build("originallyAvailableAtMin=1999-01-01&originallyAvailableAtMax=1999-12-31").originallyAvailableAt).toEqual({
        gte: new Date("1999-01-01T00:00:00Z"),
        lte: new Date("1999-12-31T23:59:59.999Z"),
      });
      expect(build("originallyAvailableAtMax=nope&addedAtMin=%20").originallyAvailableAt).toBeUndefined();
    });

    it("dates outside the storable range are clamped", () => {
      expect(build("addedAtMin=-200000-01-01").addedAt).toEqual({ gte: new Date("0001-01-01T00:00:00.000Z") });
    });
  });

  describe("isWatchlisted", () => {
    it("only true/false are honoured", () => {
      expect(build("isWatchlisted=true").isWatchlisted).toBe(true);
      expect(build("isWatchlisted=false").isWatchlisted).toBe(false);
      expect(build("isWatchlisted=yes").isWatchlisted).toBeUndefined();
    });
  });

  describe("stream relation filters", () => {
    it("single and multiple audio/subtitle languages and codecs, escaped", () => {
      const w = build("audioLanguage=Engl_sh&subtitleLanguage=English|French&streamAudioCodec=dts|ac3");
      expect(w.AND).toEqual([
        { streams: { some: { streamType: 2, language: { equals: "Engl\\_sh", mode: "insensitive" } } } },
        { OR: [
          { streams: { some: { streamType: 3, language: { equals: "English", mode: "insensitive" } } } },
          { streams: { some: { streamType: 3, language: { equals: "French", mode: "insensitive" } } } },
        ] },
        { OR: [
          { streams: { some: { streamType: 2, codec: { contains: "dts", mode: "insensitive" } } } },
          { streams: { some: { streamType: 2, codec: { contains: "ac3", mode: "insensitive" } } } },
        ] },
      ]);
    });

    it("multiple audio languages, single subtitle language and single codec", () => {
      const w = build("audioLanguage=A|B&subtitleLanguage=C&streamAudioCodec=%25");
      expect(w.AND).toEqual([
        { OR: [
          { streams: { some: { streamType: 2, language: { equals: "A", mode: "insensitive" } } } },
          { streams: { some: { streamType: 2, language: { equals: "B", mode: "insensitive" } } } },
        ] },
        { streams: { some: { streamType: 3, language: { equals: "C", mode: "insensitive" } } } },
        { streams: { some: { streamType: 2, codec: { contains: "\\%", mode: "insensitive" } } } },
      ]);
    });
  });

});

describe("applyStartsWithFilter", () => {
  it("# excludes every A-Z start, preserving existing AND (array or object)", () => {
    const a: Prisma.MediaItemWhereInput = { AND: [{ year: 1 }] };
    applyStartsWithFilter(a, "title", "#");
    const andA = a.AND as Prisma.MediaItemWhereInput[];
    expect(andA[0]).toEqual({ year: 1 });
    const not = (andA[1] as { NOT: { OR: unknown[] } }).NOT.OR;
    expect(not).toHaveLength(26);
    expect(not[0]).toEqual({ title: { startsWith: "A", mode: "insensitive" } });

    const b: Prisma.MediaItemWhereInput = { AND: { year: 2 } };
    applyStartsWithFilter(b, "parentTitle", "#");
    expect((b.AND as unknown[])[0]).toEqual({ year: 2 });

    const c: Prisma.MediaItemWhereInput = {};
    applyStartsWithFilter(c, "title", "#");
    expect(c.AND as unknown[]).toHaveLength(1);
  });

  it("a letter merges with an existing field filter and escapes the prefix", () => {
    const w: Prisma.MediaItemWhereInput = { parentTitle: { not: null } };
    applyStartsWithFilter(w, "parentTitle", "B");
    expect(w.parentTitle).toEqual({ not: null, startsWith: "B", mode: "insensitive" });

    const v: Prisma.MediaItemWhereInput = { title: "exact" };
    applyStartsWithFilter(v, "title", "_");
    expect(v.title).toEqual({ startsWith: "\\_", mode: "insensitive" });
  });
});

describe("intEqualsFilter", () => {
  it("passes in-range integers and refuses out-of-range ones", () => {
    expect(intEqualsFilter(5)).toBe(5);
    expect(intEqualsFilter(INT_MAX)).toBe(INT_MAX);
    expect(intEqualsFilter(INT_MAX + 1)).toEqual({ in: [] });
    expect(intEqualsFilter(INT_MIN - 1)).toEqual({ in: [] });
  });
});
