/**
 * End-to-end safety guarantees for the lifecycle rule engine.
 *
 * Unlike the unit tests in tests/unit/rules/, these run the WHOLE Phase 1
 * (Prisma WHERE) + Phase 2 (in-memory) pipeline against a real Postgres
 * test database. The point is to verify that the hazards we hardened against
 * — empty/whitespace contains, unknown operators, type mismatches, NaN
 * values, malformed `between`, vacuous-truth wildcards — never produce a
 * match-all in the actual deletion path, even when negate=true.
 *
 * The first suite spells a handful of cases out on movies. The second walks
 * every field and operator of the registry on all three library types, so a
 * field added later is covered without anyone listing it here.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { CONDITION_FIELDS, CONDITION_OPERATORS } from "@/lib/conditions";
import { hasSeriesAggregateRules, isNonNullableField, isOperatorApplicable } from "@/lib/conditions/helpers";
import type { Prisma } from "@/generated/prisma/client";
import type { ArrDataMap, ArrMetadata, SeerrDataMap, SeerrMetadata } from "@/lib/rules/lifecycle-engine";
import type { LifecycleRule, LifecycleRuleGroup } from "@/lib/rules/types";

// Critical: redirect prisma to test database
vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Import AFTER the prisma mock so the engine wires up to the test DB
const { evaluateLifecycleRules, evaluateSeriesScope } = await import("@/lib/rules/lifecycle-engine");

type LibType = "MOVIE" | "SERIES" | "MUSIC";
const TYPES: LibType[] = ["MOVIE", "SERIES", "MUSIC"];

const SEED_COUNT = 50;
/** Shows seeded in the Series library. */
const SERIES_SHOWS = 3;
/** The user whose plays the seed records (User Last Played needs one). */
const WATCHER = "alice";
/** Another user, who requested nothing (Last Played by Others needs one). */
const OTHER_WATCHER = "bob";
/** The person the seed credits (the people criteria name one by identity key). */
const PERSON_KEY = "plex:seeded-person";
let serverId: string;

/**
 * What a seeded row carries, by its position. A guard can fail on a value and
 * hold on NULL, or the reverse, so every field needs rows of both kinds:
 *  - bare:   optional columns NULL, no streams, ids, plays or Arr/Seerr record
 *  - full:   every column, stream, id, play and Arr/Seerr value present
 *  - sparse: known to Arr and Seerr, which report nothing about it; its
 *            streams have no language
 */
type Profile = "bare" | "full" | "sparse";
const profileOf = (i: number): Profile => (["bare", "full", "sparse"] as const)[i % 3];

const FULL_COLUMNS = {
  contentRating: "PG-13",
  rating: 7.5,
  audienceRating: 8.1,
  ratingCount: 1200,
  imdbRating: 7.4,
  tmdbRating: 7.2,
  rtCriticRating: 88,
  rtAudienceRating: 91,
  isWatchlisted: true,
  lastPlayedAt: new Date("2024-06-01T12:00:00Z"),
  addedAt: new Date("2023-01-15T12:00:00Z"),
  originallyAvailableAt: new Date("2010-05-05T00:00:00Z"),
  resolution: "1080",
  videoCodec: "h264",
  videoProfile: "high",
  dynamicRange: "SDR",
  videoBitDepth: 8,
  videoBitrate: 8000,
  videoFrameRate: "24p",
  aspectRatio: "1.78",
  scanType: "progressive",
  audioCodec: "aac",
  audioProfile: "lc",
  audioChannels: 6,
  audioSamplingRate: 48000,
  audioBitrate: 384,
  fileSize: BigInt(4_000_000_000),
  filePath: "/media/file.mkv",
  container: "mkv",
  duration: 7_200_000,
  versionCount: 2,
  edition: "Extended",
  labels: ["Favourite"],
  countries: ["United States"],
};

const FULL_ARR: ArrMetadata = {
  arrId: 1,
  tags: ["keep"],
  qualityProfile: "HD-1080p",
  monitored: true,
  rating: 7.1,
  tmdbRating: 7.2,
  rtCriticRating: 88,
  dateAdded: "2023-01-15T12:00:00Z",
  path: "/media/item",
  sizeOnDisk: 4_000_000_000,
  originalLanguage: "English",
  releaseDate: "2010-08-01T00:00:00Z",
  inCinemasDate: "2010-05-05T00:00:00Z",
  runtime: 120,
  qualityName: "Bluray-1080p",
  qualityCutoffMet: true,
  customFormatScore: 100,
  downloadDate: "2023-01-15T12:00:00Z",
  firstAired: "2010-05-05T00:00:00Z",
  seasonCount: 2,
  episodeCount: 4,
  status: "ended",
  ended: true,
  seriesType: "standard",
  hasUnaired: false,
  monitoredSeasonCount: 2,
  monitoredEpisodeCount: 4,
};

const SPARSE_ARR: ArrMetadata = {
  arrId: 2,
  tags: [],
  qualityProfile: "",
  monitored: false,
  rating: null,
  tmdbRating: null,
  rtCriticRating: null,
  dateAdded: null,
  path: null,
  sizeOnDisk: null,
  originalLanguage: null,
  releaseDate: null,
  inCinemasDate: null,
  runtime: null,
  qualityName: null,
  qualityCutoffMet: null,
  customFormatScore: null,
  downloadDate: null,
  firstAired: null,
  seasonCount: null,
  episodeCount: null,
  status: null,
  ended: null,
  seriesType: null,
  hasUnaired: null,
  monitoredSeasonCount: null,
  monitoredEpisodeCount: null,
};

const FULL_SEERR: SeerrMetadata = {
  requested: true,
  requestCount: 2,
  requestDate: "2023-01-10T12:00:00Z",
  requestedBy: [WATCHER],
  requesters: [{ name: WATCHER, accounts: [{ kind: "plex", name: WATCHER }] }],
  approvalDate: "2023-01-11T12:00:00Z",
  declineDate: "2023-01-12T12:00:00Z",
};

const SPARSE_SEERR: SeerrMetadata = {
  requested: false,
  requestCount: 0,
  requestDate: null,
  requestedBy: [],
  approvalDate: null,
  declineDate: null,
};

/** The Arr and Seerr answers the sweep evaluates with, filled in by the seed. */
const arrData: Record<LibType, ArrDataMap> = { MOVIE: {}, SERIES: {}, MUSIC: {} };
const seerrData: Record<LibType, SeerrDataMap> = { MOVIE: {}, SERIES: {}, MUSIC: {} };
const baselines: Record<LibType, number> = { MOVIE: 0, SERIES: 0, MUSIC: 0 };

/** The id each Arr looks a title up by, and the source Seerr is keyed on. */
const ARR_ID_SOURCE: Record<LibType, string> = { MOVIE: "TMDB", SERIES: "TVDB", MUSIC: "MUSICBRAINZ" };

/** Record what Arr and Seerr say about one title (a movie, a show or an artist). */
function registerExternal(type: LibType, externalId: string, profile: Profile) {
  if (profile === "bare") return;
  arrData[type][externalId] = profile === "full" ? FULL_ARR : SPARSE_ARR;
  if (type !== "MUSIC") {
    seerrData[type][`${ARR_ID_SOURCE[type]}:${externalId}`] = profile === "full" ? FULL_SEERR : SPARSE_SEERR;
  }
}

beforeAll(async () => {
  await cleanDatabase();
  const prisma = getTestPrisma();
  const user = await prisma.user.create({
    data: { username: "test-engine-safety", passwordHash: "x" },
  });
  const server = await prisma.mediaServer.create({
    data: {
      userId: user.id,
      name: "Test Server", type: "PLEX", url: "http://test:32400",
      watchHistorySyncedAt: new Date(), accessToken: "x", machineId: "rules-engine-safety-test",
    },
  });
  serverId = server.id;
  const libraries = {
    MOVIE: await prisma.library.create({ data: { mediaServerId: server.id, key: "1", title: "Movies", type: "MOVIE" } }),
    SERIES: await prisma.library.create({ data: { mediaServerId: server.id, key: "2", title: "Shows", type: "SERIES" } }),
    MUSIC: await prisma.library.create({ data: { mediaServerId: server.id, key: "3", title: "Music", type: "MUSIC" } }),
  };

  const rows: Array<{
    type: LibType;
    ratingKey: string;
    columns: Omit<Prisma.MediaItemUncheckedCreateInput, "libraryId" | "ratingKey" | "type">;
    /** Decides the item's streams, plays, rule match and pending action. */
    profile: Profile;
    /** The title's Arr id, absent for a title Arr does not know. */
    externalId?: string;
  }> = [];

  // The first suite counts on these titles, studios, genres, years and plays.
  for (let i = 0; i < SEED_COUNT; i++) {
    const profile = profileOf(i);
    const externalId = profile === "bare" ? undefined : String(1000 + i);
    if (externalId) registerExternal("MOVIE", externalId, profile);
    rows.push({
      type: "MOVIE",
      ratingKey: `mv${i}`,
      profile,
      externalId,
      columns: {
        ...(profile === "full" ? { ...FULL_COLUMNS, parentTitle: "Collection", albumTitle: "Edition" } : {}),
        title: `Movie ${i}`,
        year: 2000 + (i % 25),
        studio: i % 2 === 0 ? "Warner Bros" : "Disney",
        genres: i % 3 === 0 ? ["Action"] : ["Comedy"],
        playCount: i,
      },
    });
  }

  // Three shows of two seasons of two episodes. Arr and Seerr answer per show;
  // the columns alternate per episode, so every show has episodes of both kinds.
  for (let show = 0; show < SERIES_SHOWS; show++) {
    const showProfile = profileOf(show);
    const externalId = showProfile === "bare" ? undefined : String(2000 + show);
    if (externalId) registerExternal("SERIES", externalId, showProfile);
    for (let episode = 0; episode < 4; episode++) {
      const full = episode % 2 === 1;
      rows.push({
        type: "SERIES",
        ratingKey: `ep${show}-${episode}`,
        profile: full ? "full" : showProfile === "full" ? "sparse" : showProfile,
        externalId,
        columns: {
          ...(full ? { ...FULL_COLUMNS, albumTitle: "Edition", studio: "HBO", genres: ["Drama"], playCount: 2 } : {}),
          title: `Episode ${episode}`,
          parentTitle: `Show ${show}`,
          seriesKey: externalId ? `tvdb:${externalId}` : `title:show ${show}`,
          seasonNumber: 1 + Math.floor(episode / 2),
          episodeNumber: 1 + (episode % 2),
          year: 2010 + show,
        },
      });
    }
  }

  // Three artists of four tracks, laid out the same way.
  for (let artist = 0; artist < 3; artist++) {
    const artistProfile = profileOf(artist);
    const externalId = artistProfile === "bare" ? undefined : `mbid-artist-${artist}`;
    if (externalId) registerExternal("MUSIC", externalId, artistProfile);
    for (let track = 0; track < 4; track++) {
      const full = track % 2 === 1;
      rows.push({
        type: "MUSIC",
        ratingKey: `tr${artist}-${track}`,
        profile: full ? "full" : artistProfile === "full" ? "sparse" : artistProfile,
        externalId,
        columns: {
          ...(full ? { ...FULL_COLUMNS, year: 1999, studio: "Sub Pop", genres: ["Rock"], playCount: 3 } : {}),
          title: `Track ${track}`,
          parentTitle: `Artist ${artist}`,
          albumTitle: full ? `Album ${artist}` : null,
        },
      });
    }
  }

  const ruleSets = {
    MOVIE: await prisma.ruleSet.create({ data: { userId: user.id, name: "Keep Movies", type: "MOVIE", rules: [] } }),
    SERIES: await prisma.ruleSet.create({ data: { userId: user.id, name: "Keep Shows", type: "SERIES", rules: [] } }),
    MUSIC: await prisma.ruleSet.create({ data: { userId: user.id, name: "Keep Music", type: "MUSIC", rules: [] } }),
  };

  // The person the people criteria are asked about, and the show whose own
  // cast they are in: the first seeded show with an id.
  const person = await prisma.person.create({ data: { name: "Alex Example" } });
  const personSource = await prisma.personSource.create({
    data: { key: PERSON_KEY, personId: person.id, name: "Alex Example", nameKey: "alex example" },
  });
  const seriesCast = await prisma.seriesCast.create({
    data: { libraryId: libraries.SERIES.id, showRatingKey: "show-1", seriesKey: "tvdb:2001" },
  });
  await prisma.seriesCredit.create({
    data: { seriesCastId: seriesCast.id, kind: "ACTOR", position: 0, personSourceId: personSource.id },
  });

  for (const row of rows) {
    const item = await prisma.mediaItem.create({
      data: { libraryId: libraries[row.type].id, ratingKey: row.ratingKey, type: row.type, ...row.columns },
    });
    if (row.externalId) {
      await prisma.mediaItemExternalId.create({
        data: { mediaItemId: item.id, source: ARR_ID_SOURCE[row.type], externalId: row.externalId },
      });
    }
    if (row.profile === "bare") continue;
    const language = row.profile === "full" ? "English" : null;
    await prisma.mediaStream.createMany({
      data: [
        { mediaItemId: item.id, streamType: 1, codec: "h264" },
        { mediaItemId: item.id, streamType: 2, codec: row.profile === "full" ? "aac" : null, language, channels: 6 },
        { mediaItemId: item.id, streamType: 3, codec: "srt", language },
      ],
    });
    if (row.profile !== "full") continue;
    await prisma.watchHistory.createMany({
      data: [WATCHER, OTHER_WATCHER].map((serverUsername) => ({
        mediaItemId: item.id,
        mediaServerId: server.id,
        serverUsername,
        watchedAt: new Date("2024-06-01T12:00:00Z"),
      })),
    });
    // Cast and crew: the full rows credit the seeded person under every kind.
    if (row.type !== "MUSIC") {
      await prisma.mediaItemCredit.createMany({
        data: (["ACTOR", "DIRECTOR", "WRITER"] as const).map((kind) => ({
          mediaItemId: item.id, kind, position: 0, personSourceId: personSource.id,
        })),
      });
    }
    await prisma.ruleMatch.create({
      data: { ruleSetId: ruleSets[row.type].id, mediaItemId: item.id, itemData: {} },
    });
    await prisma.lifecycleAction.create({
      data: {
        userId: user.id,
        mediaItemId: item.id,
        ruleSetId: ruleSets[row.type].id,
        actionType: "DO_NOTHING",
        scheduledFor: new Date("2030-01-01T00:00:00Z"),
      },
    });
  }

  // Every movie and episode has been read by a sync, credited or not: a row
  // never read answers no people criterion at all.
  await prisma.mediaItem.updateMany({ where: { type: { in: ["MOVIE", "SERIES"] } }, data: { creditsSyncedAt: new Date() } });

  for (const type of TYPES) {
    baselines[type] = await prisma.mediaItem.count({ where: { type } });
  }
});

afterAll(async () => {
  await disconnectTestDb();
});

function group(rules: LifecycleRuleGroup["rules"]): LifecycleRuleGroup[] {
  return [{ id: "g", condition: "AND", rules, groups: [] }];
}

async function matchCount(rules: LifecycleRuleGroup[]) {
  const items = await evaluateLifecycleRules(rules, "MOVIE", [serverId]);
  return items.length;
}

describe("Rule engine — match-all safety (E2E against real Postgres)", () => {
  it("baseline: a valid rule that should match items actually does", async () => {
    // Even-indexed items are Warner Bros.
    expect(await matchCount(group([
      { id: "r", field: "studio", operator: "equals", value: "Warner Bros", condition: "AND" },
    ]))).toBe(SEED_COUNT / 2);
  });

  it("baseline: the library has the seeded items", async () => {
    // Substring rule against the shared title prefix matches all items.
    expect(await matchCount(group([
      { id: "r", field: "title", operator: "contains", value: "Movie", condition: "AND" },
    ]))).toBe(SEED_COUNT);
  });

  it("title isNotNull matches all items (regression: non-nullable text fields)", async () => {
    // `title` is `String` (not `String?`) in the schema. The old generic
    // text WHERE builder emitted `{ title: { not: null } }`, which Prisma 7
    // rejects with "Argument `not` is missing" for non-nullable columns.
    // Fix: detect non-nullable text fields and use the empty-string inverse.
    expect(await matchCount(group([
      { id: "r", field: "title", operator: "isNotNull", value: "", condition: "AND" },
    ]))).toBe(SEED_COUNT);
  });

  it("title isNull matches 0 items (none of the seeded titles are empty)", async () => {
    expect(await matchCount(group([
      { id: "r", field: "title", operator: "isNull", value: "", condition: "AND" },
    ]))).toBe(0);
  });

  describe("contains / notContains with empty / whitespace-only values", () => {
    const operators = ["contains", "notContains"] as const;
    const emptyValues = ["", "|", "||", "  ", "  |  "];
    const fields = ["studio", "title", "genre", "labels"];

    for (const operator of operators) {
      for (const value of emptyValues) {
        for (const field of fields) {
          for (const negate of [false, true]) {
            it(`${field} ${operator} ${JSON.stringify(value)}${negate ? " + negate" : ""} matches 0`, async () => {
              expect(await matchCount(group([
                { id: "r", field, operator, value, negate, condition: "AND" },
              ]))).toBe(0);
            });
          }
        }
      }
    }
  });

  describe("wildcard with empty pattern", () => {
    for (const operator of ["matchesWildcard", "notMatchesWildcard"] as const) {
      for (const negate of [false, true]) {
        it(`title ${operator} ""${negate ? " + negate" : ""} matches 0`, async () => {
          expect(await matchCount(group([
            { id: "r", field: "title", operator, value: "", negate, condition: "AND" },
          ]))).toBe(0);
        });
      }
    }
  });

  describe("unknown operator", () => {
    for (const negate of [false, true]) {
      it(`title totallyMadeUpOp value${negate ? " + negate" : ""} matches 0`, async () => {
        expect(await matchCount(group([
          { id: "r", field: "title", operator: "totallyMadeUpOp" as never, value: "x", negate, condition: "AND" },
        ]))).toBe(0);
      });
    }
  });

  describe("operator / field-type mismatch", () => {
    for (const negate of [false, true]) {
      it(`playCount contains "5"${negate ? " + negate" : ""} matches 0`, async () => {
        expect(await matchCount(group([
          { id: "r", field: "playCount", operator: "contains", value: "5", negate, condition: "AND" },
        ]))).toBe(0);
      });

      it(`title greaterThan "x"${negate ? " + negate" : ""} matches 0`, async () => {
        expect(await matchCount(group([
          { id: "r", field: "title", operator: "greaterThan", value: "x", negate, condition: "AND" },
        ]))).toBe(0);
      });
    }
  });

  describe("malformed numeric / date values (NaN comparisons)", () => {
    for (const negate of [false, true]) {
      it(`playCount greaterThan "abc"${negate ? " + negate" : ""} matches 0`, async () => {
        expect(await matchCount(group([
          { id: "r", field: "playCount", operator: "greaterThan", value: "abc", negate, condition: "AND" },
        ]))).toBe(0);
      });

      it(`year between "2000,"${negate ? " + negate" : ""} matches 0 (malformed half)`, async () => {
        expect(await matchCount(group([
          { id: "r", field: "year", operator: "between", value: "2000,", negate, condition: "AND" },
        ]))).toBe(0);
      });

      it(`year between "2000"${negate ? " + negate" : ""} matches 0 (missing comma)`, async () => {
        expect(await matchCount(group([
          { id: "r", field: "year", operator: "between", value: "2000", negate, condition: "AND" },
        ]))).toBe(0);
      });

      it(`playCount equals ""${negate ? " + negate" : ""} matches 0 (Number('') === 0 quirk)`, async () => {
        expect(await matchCount(group([
          { id: "r", field: "playCount", operator: "equals", value: "", negate, condition: "AND" },
        ]))).toBe(0);
      });
    }
  });

  describe("unknown field name", () => {
    for (const negate of [false, true]) {
      it(`unknown field${negate ? " + negate" : ""} matches 0`, async () => {
        expect(await matchCount(group([
          { id: "r", field: "thisFieldDoesNotExist" as never, operator: "equals", value: "x", negate, condition: "AND" },
        ]))).toBe(0);
      });
    }
  });

  describe("group composition with unsatisfiable rules", () => {
    it("AND group with unconfigured rule fails the whole group (returns 0)", async () => {
      expect(await matchCount(group([
        // The first rule alone matches everything
        { id: "r1", field: "title", operator: "isNotNull", value: "", condition: "AND" },
        // The second rule is unconfigured — AND collapses to 0
        { id: "r2", field: "studio", operator: "notContains", value: "", condition: "AND" },
      ]))).toBe(0);
    });

    it("OR group with unconfigured rule defers to the configured side", async () => {
      const matched = await matchCount([{
        id: "g", condition: "AND",
        rules: [
          { id: "r1", field: "studio", operator: "equals", value: "Disney", condition: "AND" },
          // OR with an unconfigured rule should NOT lift to match-all
          { id: "r2", field: "title", operator: "contains", value: "", condition: "OR" },
        ],
        groups: [],
      }]);
      // SEED_COUNT items, half are Disney
      expect(matched).toBe(SEED_COUNT / 2);
    });
  });

  describe("legitimate enumerable multi-select (the original bug)", () => {
    it("genre contains 'Action|Comedy' matches items with either genre (the multi-select fix)", async () => {
      expect(await matchCount(group([
        { id: "r", field: "genre", operator: "contains", value: "Action|Comedy", condition: "AND" },
      ]))).toBe(SEED_COUNT);
    });

    it("studio contains 'Warner Bros' (single, enumerable) is exact match, not substring", async () => {
      // The original bug: "Warner" would have matched "Warner Bros" via substring.
      // The fix: only exact matches against the selected value.
      expect(await matchCount(group([
        { id: "r", field: "studio", operator: "contains", value: "Warner", condition: "AND" },
      ]))).toBe(0);

      expect(await matchCount(group([
        { id: "r", field: "studio", operator: "contains", value: "Warner Bros", condition: "AND" },
      ]))).toBe(SEED_COUNT / 2);
    });

    it("title contains 'ovie 1' (non-enumerable, free text) DOES substring-match", async () => {
      // The fix only changed semantics for enumerable fields. Free-text fields
      // like title still do substring matching as before: "Movie 1" and
      // "Movie 10".."Movie 19".
      expect(await matchCount(group([
        { id: "r", field: "title", operator: "contains", value: "ovie 1", condition: "AND" },
      ]))).toBe(11);
    });
  });
});

/**
 * The values no rule may match on, for one field type and operator. A value
 * that is a legitimate question is left out: `equals ""` on a text field asks
 * for the empty string, and `*` is a wildcard that means everything.
 */
function hazardValues(fieldType: string, operator: string): string[] {
  const blank = ["", "   ", "\t\n"];
  const values: string[] = [];
  if (fieldType !== "text") {
    values.push(...blank);
  } else if (["contains", "notContains", "matchesWildcard", "notMatchesWildcard"].includes(operator)) {
    values.push(...blank);
  }
  if (fieldType === "number") values.push("NaN");
  if (fieldType === "number" || fieldType === "date") values.push("abc");
  if (operator === "between") values.push("5", "5,", ",5", ",", "NaN,NaN");
  return values;
}

describe("Rule engine — every field and operator rejects an unusable rule", () => {
  /**
   * Evaluate as detection does with series scope off: a Series rule reading a
   * series aggregate goes through the series path, everything else through the
   * flat engine. Returns the number of matches.
   */
  async function count(type: LibType, rules: LifecycleRuleGroup[]): Promise<number> {
    const matches =
      type === "SERIES" && hasSeriesAggregateRules(rules)
        ? await evaluateSeriesScope(rules, [serverId], arrData.SERIES, seerrData.SERIES, true)
        : await evaluateLifecycleRules(rules, type, [serverId], arrData[type], seerrData[type]);
    return matches.length;
  }

  for (const type of TYPES) {
    describe(type, () => {
      const fields = CONDITION_FIELDS.filter((f) => !f.invalidForLibraryType?.includes(type));

      for (const field of fields) {
        const rule = (operator: string, value: string, negate = false): LifecycleRule => ({
          id: "r",
          field: field.value,
          operator,
          value,
          negate,
          condition: "AND",
          ...(field.requiresUser ? { user: WATCHER } : {}),
          ...(field.requiresPerson ? { person: { keys: [PERSON_KEY] } } : {}),
        });
        const operators = CONDITION_OPERATORS.map((o) => o.value).filter((o) => isOperatorApplicable(o, field.value));

        it(`${field.value}: the seed carries a value the engine reads`, async () => {
          // Without this a field nothing is seeded for would pass every check
          // below by matching nothing at all.
          const matched = field.type === "boolean"
            ? (await count(type, group([rule("equals", "true")]))) + (await count(type, group([rule("equals", "false")])))
            : await count(type, group([rule("isNotNull", "")]));
          expect(matched).toBeGreaterThan(0);
        });

        it(`${field.value}: no unusable rule matches`, async () => {
          const cases: Array<{ operator: string; value: string; negate: boolean }> = [];
          const add = (operator: string, value: string) => {
            for (const negate of [false, true]) cases.push({ operator, value, negate });
          };
          for (const operator of operators) {
            if (operator === "isNull" || operator === "isNotNull") continue;
            for (const value of hazardValues(field.type, operator)) add(operator, value);
          }
          add("thisOperatorDoesNotExist", "anyValue");

          // Evaluated side by side: the cases are independent reads.
          const counts = await Promise.all(
            cases.map((c) => count(type, group([rule(c.operator, c.value, c.negate)]))),
          );
          const matchedAnyway = cases
            .map((c, n) => ({ ...c, matched: counts[n] }))
            .filter((c) => c.matched > 0)
            .map((c) => `${c.operator} ${JSON.stringify(c.value)}${c.negate ? " + negate" : ""} matched ${c.matched}`);
          expect(matchedAnyway).toEqual([]);
        });

        it(`${field.value}: isNull and isNotNull never overlap, nor a rule and its negation`, async () => {
          // What the rule is counted over: shows on the series path, else items.
          const universe = type === "SERIES" && field.isSeriesAggregate ? SERIES_SHOWS : baselines[type];
          const [empty, present, notEmpty, notPresent] = await Promise.all([
            count(type, group([rule("isNull", "")])),
            count(type, group([rule("isNotNull", "")])),
            count(type, group([rule("isNull", "", true)])),
            count(type, group([rule("isNotNull", "", true)])),
          ]);

          // No item is both empty and not empty, and none matches a rule and
          // its negation. (An item may match neither: with no Arr record an
          // Arr field's rule is dead in both directions.)
          expect(empty + present).toBeLessThanOrEqual(universe);
          expect(empty + notEmpty).toBeLessThanOrEqual(universe);
          expect(present + notPresent).toBeLessThanOrEqual(universe);

          // A column that always holds a value has one right answer.
          if (isNonNullableField(field.value) && field.type !== "text") {
            expect({ empty, present, notEmpty, notPresent }).toEqual({
              empty: 0,
              present: universe,
              notEmpty: universe,
              notPresent: 0,
            });
          }
        });
      }

      describe("beside a usable rule", () => {
        const usable: LifecycleRule = type === "MUSIC"
          ? { id: "ok", field: "playCount", operator: "greaterThanOrEqual", value: "0", condition: "AND" }
          : { id: "ok", field: "year", operator: "greaterThanOrEqual", value: "1900", condition: "AND" };
        const unusable = [
          { field: "title", operator: "contains", value: "" },
          { field: "title", operator: "contains", value: "   " },
          { field: "title", operator: "notContains", value: "" },
          { field: "title", operator: "matchesWildcard", value: "" },
          { field: "year", operator: "equals", value: "abc" },
          { field: "year", operator: "between", value: "5" },
          { field: "year", operator: "between", value: "NaN,NaN" },
          { field: "playCount", operator: "greaterThan", value: "" },
        ];

        for (const bad of unusable) {
          for (const negate of [false, true]) {
            const name = `${bad.field} ${bad.operator} ${JSON.stringify(bad.value)}${negate ? " + negate" : ""}`;
            const pair = (logic: "AND" | "OR") => group([usable, { id: "bad", ...bad, negate, condition: logic }]);

            it(`AND ${name} matches 0`, async () => {
              expect(await count(type, pair("AND"))).toBe(0);
            });

            it(`OR ${name} adds nothing to the usable rule's matches`, async () => {
              const alone = await count(type, group([usable]));
              expect(alone).toBeGreaterThan(0);
              expect(await count(type, pair("OR"))).toBe(alone);
            });
          }
        }
      });
    });
  }
});

describe("Rule engine — the people criteria never match on an unanswerable rule", () => {
  const rule = (field: string, operator: string, extra: Record<string, unknown> = {}): LifecycleRuleGroup[] =>
    group([{ id: "r", field, operator, value: "Alex Example", condition: "AND", ...extra } as LifecycleRule]);
  const movies = async (rules: LifecycleRuleGroup[]) => (await evaluateLifecycleRules(rules, "MOVIE", [serverId])).length;
  const episodes = async (rules: LifecycleRuleGroup[]) => (await evaluateLifecycleRules(rules, "SERIES", [serverId])).length;
  const known = { person: { keys: [PERSON_KEY] } };

  it("is / is not split the library by whether the person is credited", async () => {
    const credited = await movies(rule("actor", "equals", known));
    expect(credited).toBeGreaterThan(0);
    expect(credited).toBeLessThan(baselines.MOVIE);
    expect(await movies(rule("actor", "notEquals", known))).toBe(baselines.MOVIE - credited);
    // Negation is the complement.
    expect(await movies(rule("actor", "equals", { ...known, negate: true }))).toBe(baselines.MOVIE - credited);
    expect(await movies(rule("director", "equals", known))).toBe(credited);
    expect(await movies(rule("writer", "equals", known))).toBe(credited);
  });

  it("a rule that names nobody matches nothing, negated or not", async () => {
    for (const field of ["actor", "director", "writer"]) {
      for (const operator of ["equals", "notEquals"]) {
        for (const negate of [false, true]) {
          expect(await movies(rule(field, operator, { negate })), `${field} ${operator} ${negate}`).toBe(0);
          expect(await movies(rule(field, operator, { negate, person: { keys: [] } }))).toBe(0);
          expect(await movies(rule(field, operator, { negate, person: { keys: ["*"] } }))).toBe(0);
        }
      }
    }
  });

  it("a rule naming someone no longer in the library matches nothing, negated or not", async () => {
    const gone = { person: { keys: ["plex:nobody-here"] } };
    for (const operator of ["equals", "notEquals"]) {
      for (const negate of [false, true]) {
        expect(await movies(rule("actor", operator, { ...gone, negate })), `${operator} ${negate}`).toBe(0);
        expect(await episodes(rule("seriesCast", operator, { ...gone, negate }))).toBe(0);
      }
    }
  });

  it("matches the person through any key they go by, and one stale key does not kill the rule", async () => {
    const credited = await movies(rule("actor", "equals", known));
    expect(await movies(rule("actor", "equals", { person: { keys: ["plex:nobody-here", PERSON_KEY] } }))).toBe(credited);
  });

  it("an operator the people criteria do not take matches nothing", async () => {
    for (const operator of ["contains", "notContains", "matchesWildcard", "notMatchesWildcard", "greaterThan"]) {
      for (const negate of [false, true]) {
        expect(await movies(rule("actor", operator, { ...known, negate })), `${operator} ${negate}`).toBe(0);
      }
    }
  });

  it("is empty / is not empty split the library by whether anyone is credited", async () => {
    const some = await movies(rule("director", "isNotNull"));
    const none = await movies(rule("director", "isNull"));
    expect(some).toBeGreaterThan(0);
    expect(some + none).toBe(baselines.MOVIE);
  });

  it("Series Cast reads the show's own cast: every episode of the show, and only those", async () => {
    // Show 1 (tvdb:2001) has four episodes.
    expect(await episodes(rule("seriesCast", "equals", known))).toBe(4);
    // The other shows' casts are not stored: nothing is known of them, so
    // "is not in the cast" does not match their episodes.
    expect(await episodes(rule("seriesCast", "notEquals", known))).toBe(0);
    expect(await episodes(rule("seriesCast", "isNotNull"))).toBe(4);
    // At series scope the show itself matches, once.
    const shows = await evaluateSeriesScope(rule("seriesCast", "equals", known), [serverId]);
    expect(shows).toHaveLength(1);
    const others = await evaluateSeriesScope(rule("seriesCast", "notEquals", known), [serverId]);
    expect(others).toHaveLength(0);
  });

  it("an episode's own credits are refused at series scope", async () => {
    // One episode's director must not decide for its show (`groupScopeViolation`).
    expect(await evaluateSeriesScope(rule("director", "equals", known), [serverId])).toEqual([]);
  });
});
