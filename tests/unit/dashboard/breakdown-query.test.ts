import { describe, it, expect } from "vitest";
import {
  QUERY_HANDOFF_KEY,
  QUERY_HANDOFF_MAX_AGE_MS,
  buildBreakdownQuery,
  countCardFilters,
  customDimensionFilter,
  dateBucketDays,
  dateSetFilter,
  foldsBlankValues,
  timelinePointFilter,
  takeQueryHandoff,
  writeQueryHandoff,
} from "@/lib/dashboard/breakdown-query";
import { executeQuerySchema } from "@/lib/validation";

/** Whether the Query page's API accepts the definition. */
function accepted(def: ReturnType<typeof buildBreakdownQuery>): boolean {
  return executeQuerySchema.safeParse({ query: def }).success;
}

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() { return this.map.size; }
  clear() { this.map.clear(); }
  getItem(key: string) { return this.map.get(key) ?? null; }
  key(i: number) { return [...this.map.keys()][i] ?? null; }
  removeItem(key: string) { this.map.delete(key); }
  setItem(key: string, value: string) { this.map.set(key, value); }
}

function rulesOf(def: ReturnType<typeof buildBreakdownQuery>) {
  return def.groups[0].rules.map(({ field, operator, value, condition }) => ({ field, operator, value, condition }));
}

describe("buildBreakdownQuery", () => {
  it("searches a value with equals, scoped to the types and server", () => {
    const def = buildBreakdownQuery({ field: "resolution", value: "4K" }, ["MOVIE"], "srv-1");
    expect(rulesOf(def)).toEqual([{ field: "resolution", operator: "equals", value: "4K", condition: "AND" }]);
    expect(def.mediaTypes).toEqual(["MOVIE"]);
    expect(def.serverIds).toEqual(["srv-1"]);
    expect(def.includeEpisodes).toBe(false);
    expect(def.groups).toHaveLength(1);
  });

  it("searches a missing value with isNull", () => {
    const def = buildBreakdownQuery({ field: "videoCodec", value: null }, []);
    expect(rulesOf(def)).toEqual([{ field: "videoCodec", operator: "isNull", value: "", condition: "AND" }]);
    expect(def.serverIds).toEqual([]);
  });

  it("admits empty rows too with orEmpty", () => {
    const def = buildBreakdownQuery({ field: "resolution", value: "Other", orEmpty: true }, ["MOVIE", "SERIES"]);
    expect(rulesOf(def)).toEqual([
      { field: "resolution", operator: "equals", value: "Other", condition: "AND" },
      { field: "resolution", operator: "isNull", value: "", condition: "OR" },
    ]);
  });

  it("lists episodes whenever series are in scope, as the cards count them", () => {
    expect(buildBreakdownQuery({ field: "videoCodec", value: "hevc" }, ["SERIES"]).includeEpisodes).toBe(true);
    expect(buildBreakdownQuery({ field: "videoCodec", value: "hevc" }, []).includeEpisodes).toBe(true);
    expect(buildBreakdownQuery({ field: "videoCodec", value: "hevc" }, ["MUSIC"]).includeEpisodes).toBe(false);
  });

  it("lists shows only when every value was counted once per show", () => {
    expect(buildBreakdownQuery({ field: "genre", value: "drama", perShow: true }, ["SERIES"]).includeEpisodes).toBe(false);
    // The same field counted per item (a heatmap) lists episodes.
    expect(buildBreakdownQuery({ field: "genre", value: "drama" }, ["SERIES"]).includeEpisodes).toBe(true);
    expect(
      buildBreakdownQuery([{ field: "genre", value: "drama", perShow: true }, { field: "resolution", value: "4K" }], []).includeEpisodes,
    ).toBe(true);
  });
});

describe("buildBreakdownQuery with several filters", () => {
  it("puts each filter in its own group, so an orEmpty stays inside its own field", () => {
    const def = buildBreakdownQuery(
      [{ field: "resolution", value: "Other", orEmpty: true }, { field: "videoCodec", value: "hevc" }],
      ["MOVIE"],
    );
    expect(def.groups).toHaveLength(2);
    expect(def.groups.every((g) => g.condition === "AND")).toBe(true);
    expect(def.groups[0].rules.map((r) => r.operator)).toEqual(["equals", "isNull"]);
    expect(def.groups[1].rules.map((r) => [r.field, r.operator, r.value])).toEqual([["videoCodec", "equals", "hevc"]]);
  });

  it("writes a range as >= min and < max, leaving an open end out", () => {
    const def = buildBreakdownQuery({ field: "fileSize", value: "1–5 GB", range: [1024, 5120] }, []);
    expect(def.groups[0].rules.map((r) => [r.operator, r.value])).toEqual([
      ["greaterThanOrEqual", "1024"],
      ["lessThan", "5120"],
    ]);
    const open = buildBreakdownQuery({ field: "playCount", value: "25+", range: [25, null] }, []);
    expect(open.groups[0].rules.map((r) => [r.operator, r.value])).toEqual([["greaterThanOrEqual", "25"]]);
  });

  it("writes a date bucket as between", () => {
    const def = buildBreakdownQuery({ field: "addedAt", value: "2024-02", between: "2024-02-01,2024-02-29" }, []);
    expect(def.groups[0].rules.map((r) => [r.operator, r.value])).toEqual([["between", "2024-02-01,2024-02-29"]]);
  });

  it("drops the types a field cannot be judged on", () => {
    expect(buildBreakdownQuery({ field: "country", value: "France" }, []).mediaTypes).toEqual(["MOVIE"]);
    expect(buildBreakdownQuery({ field: "country", value: "France" }, ["MOVIE", "SERIES"]).mediaTypes).toEqual(["MOVIE"]);
  });

  it("never narrows the types to none, which would mean every type", () => {
    expect(buildBreakdownQuery({ field: "country", value: "France" }, ["SERIES"]).mediaTypes).toEqual(["SERIES"]);
  });
});

describe("customDimensionFilter", () => {
  it("compares a direct value", () => {
    expect(customDimensionFilter("videoCodec", "hevc")).toEqual({ field: "videoCodec", value: "hevc" });
    expect(customDimensionFilter("audioLanguage", "English")).toEqual({ field: "audioLanguage", value: "English" });
    expect(customDimensionFilter("year", "2020")).toEqual({ field: "year", value: "2020" });
  });

  it("searches a text field's null label as that text or empty, which the card merges", () => {
    expect(customDimensionFilter("studio", "Unknown")).toEqual({ field: "studio", value: "Unknown", orEmpty: true });
    expect(customDimensionFilter("contentRating", "Not Rated")).toEqual({ field: "contentRating", value: "Not Rated", orEmpty: true });
  });

  it("searches a number field's and a mapped value's null label as empty", () => {
    expect(customDimensionFilter("year", "Unknown")).toEqual({ field: "year", value: null });
    expect(customDimensionFilter("resolution", "Unknown")).toEqual({ field: "resolution", value: null });
  });

  it("searches a language's null label as a stream whose language is missing or that word", () => {
    // The card counts items with such a stream; "is empty" on the criterion
    // would mean no known language at all, streamless items included.
    const unknown = customDimensionFilter("subtitleLanguage", "Unknown")!;
    expect(unknown).toEqual({
      field: "sqLanguage",
      value: null,
      anyOf: [
        { field: "sqLanguage", value: null, stream: "subtitle" },
        { field: "sqLanguage", value: "Unknown", stream: "subtitle" },
      ],
    });
    const def = buildBreakdownQuery(unknown, ["MOVIE"]);
    expect(accepted(def)).toBe(true);
    const subs = def.groups[0].groups!;
    expect(subs.map((g) => [g.condition, g.streamQuery, g.rules.map((r) => [r.field, r.operator, r.value])])).toEqual([
      ["AND", { streamType: "subtitle", quantifier: "any" }, [["sqLanguage", "isNull", ""]]],
      ["OR", { streamType: "subtitle", quantifier: "any" }, [["sqLanguage", "equals", "Unknown"]]],
    ]);
    // Another spelling of the placeholder, and a blank language, are stream queries too.
    expect(customDimensionFilter("audioLanguage", "unknown")).toEqual({ field: "sqLanguage", value: "unknown", stream: "audio" });
    expect(customDimensionFilter("audioLanguage", "")).toEqual({ field: "sqLanguage", value: null, stream: "audio" });
  });

  it("searches a JSON-array value, counted once per show, as that value", () => {
    expect(customDimensionFilter("genre", "Drama")).toEqual({ field: "genre", value: "Drama", perShow: true });
    // Never null (an item without one has no row): the null label is a stored value.
    expect(customDimensionFilter("genre", "Unknown")).toEqual({ field: "genre", value: "Unknown", perShow: true });
  });

  it("searches a blank value as empty, except a JSON-array one, which no query names", () => {
    expect(customDimensionFilter("studio", "")).toEqual({ field: "studio", value: null });
    expect(customDimensionFilter("studio", "  ")).toEqual({ field: "studio", value: null });
    expect(customDimensionFilter("genre", "")).toBeNull();
  });

  it("names the query field where it differs", () => {
    expect(customDimensionFilter("countries", "France")).toEqual({ field: "country", value: "France", perShow: true });
  });

  it("turns a numeric bucket into its range in the query field's unit", () => {
    expect(customDimensionFilter("fileSize", "1–5 GB")).toMatchObject({ field: "fileSize", range: [1024, 5120] });
    expect(customDimensionFilter("fileSize", "< 1 GB")).toMatchObject({ range: [null, 1024] });
    expect(customDimensionFilter("duration", "30 min – 1 hr")).toMatchObject({ field: "duration", range: [30, 60] });
    expect(customDimensionFilter("videoBitrate", "40+ Mbps")).toMatchObject({ field: "videoBitrate", range: [40_000, null] });
    // A bucket named like the null label is still the bucket.
    expect(customDimensionFilter("playCount", "Unplayed")).toMatchObject({ field: "playCount", range: [null, 1] });
    expect(customDimensionFilter("rating", "Unrated")).toEqual({ field: "rating", value: null });
    expect(customDimensionFilter("rating", "not a bucket")).toBeNull();
  });

  it("turns a date bucket into its days", () => {
    expect(customDimensionFilter("addedAt", "2024-02")).toMatchObject({ field: "addedAt", between: "2024-02-01,2024-02-29" });
    expect(customDimensionFilter("addedAt", "2023-12")).toMatchObject({ between: "2023-12-01,2023-12-31" });
    expect(customDimensionFilter("originallyAvailableAt", "1999")).toMatchObject({ between: "1999-01-01,1999-12-31" });
    expect(customDimensionFilter("lastPlayedAt", "Never Played")).toEqual({ field: "lastPlayedAt", value: null });
    expect(customDimensionFilter("addedAt", "2024-Q1")).toBeNull();
  });

  it("has no search for an unknown dimension", () => {
    expect(customDimensionFilter("nope", "x")).toBeNull();
  });
});

describe("dateBucketDays", () => {
  it("covers each granularity's days, both ends included", () => {
    expect(dateBucketDays("2024-02-10", "day")).toBe("2024-02-10,2024-02-10");
    expect(dateBucketDays("2024-02-26", "week")).toBe("2024-02-26,2024-03-03");
    expect(dateBucketDays("2024-02", "month")).toBe("2024-02-01,2024-02-29");
    expect(dateBucketDays("2023-02", "month")).toBe("2023-02-01,2023-02-28");
    expect(dateBucketDays("2024-Q1", "quarter")).toBe("2024-01-01,2024-03-31");
    expect(dateBucketDays("2024-Q4", "quarter")).toBe("2024-10-01,2024-12-31");
    expect(dateBucketDays("1999", "year")).toBe("1999-01-01,1999-12-31");
  });

  it("refuses a label that is not the granularity's", () => {
    expect(dateBucketDays("2024-02", "day")).toBeNull();
    expect(dateBucketDays("2024-02-30", "day")).toBeNull();
    expect(dateBucketDays("2024-13", "month")).toBeNull();
    expect(dateBucketDays("2024-Q5", "quarter")).toBeNull();
    expect(dateBucketDays("Unknown", "year")).toBeNull();
  });
});

describe("timelinePointFilter", () => {
  it("searches the card's date field over the point's bucket", () => {
    expect(timelinePointFilter("addedAt", "2024-Q2", "quarter")).toEqual({
      field: "addedAt", value: "2024-Q2", between: "2024-04-01,2024-06-30",
    });
    expect(timelinePointFilter("videoCodec", "2024-02", "month")).toBeNull();
    expect(timelinePointFilter("addedAt", "nope", "month")).toBeNull();
  });
});

describe("countCardFilters", () => {
  it("searches one selected value as itself", () => {
    expect(countCardFilters("videoCodec", ["hevc"])).toEqual([{ field: "videoCodec", value: "hevc" }]);
  });

  it("searches several selected values as any of them: single rules OR'd, rule pairs as OR'd sub-groups", () => {
    const filters = countCardFilters("fileSize", ["< 1 GB", "1–5 GB", "Unknown"]);
    expect(filters).toEqual([
      {
        field: "fileSize",
        value: null,
        anyOf: [
          { field: "fileSize", value: "< 1 GB", range: [null, 1024] },
          { field: "fileSize", value: "1–5 GB", range: [1024, 5120] },
          { field: "fileSize", value: null },
        ],
      },
    ]);
    const def = buildBreakdownQuery(filters!, ["MOVIE"]);
    expect(accepted(def)).toBe(true);
    expect(def.groups).toHaveLength(1);
    const [group] = def.groups;
    expect(group.rules.map((r) => [r.condition, r.operator, r.value])).toEqual([
      ["AND", "lessThan", "1024"],
      ["OR", "isNull", ""],
    ]);
    expect(group.groups!.map((g) => [g.condition, g.rules.map((r) => [r.condition, r.operator, r.value])])).toEqual([
      ["OR", [["AND", "greaterThanOrEqual", "1024"], ["AND", "lessThan", "5120"]]],
    ]);
  });

  it("builds a query the API accepts however many values are selected", () => {
    // A group holds at most 50 rules and 10 sub-groups: more alternatives are
    // split into OR'd sub-groups of their own.
    const years = Array.from({ length: 120 }, (_, i) => String(1900 + i));
    const many = buildBreakdownQuery(countCardFilters("year", years)!, ["MOVIE"]);
    expect(accepted(many)).toBe(true);
    const ranges = countCardFilters("rating", ["0 – 2", "2 – 4", "4 – 6", "6 – 8", "8 – 10"])!;
    const repeated = [{ ...ranges[0], anyOf: Array.from({ length: 12 }, () => ranges[0].anyOf!).flat() }];
    expect(accepted(buildBreakdownQuery(repeated, ["MOVIE"]))).toBe(true);
    expect(accepted(buildBreakdownQuery(countCardFilters("year", years.slice(0, 11))!, ["MOVIE"]))).toBe(true);
  });

  it("searches every item in scope when nothing is selected", () => {
    expect(countCardFilters("videoCodec", undefined)).toEqual([]);
    expect(countCardFilters("videoCodec", [])).toEqual([]);
    const def = buildBreakdownQuery([], ["MOVIE"]);
    expect(def.groups).toHaveLength(1);
    expect(def.groups[0].rules).toEqual([]);
    expect(def.groups[0].groups).toEqual([]);
  });

  it("has no search when a selected value has none, or for an unknown dimension", () => {
    expect(countCardFilters("rating", ["not a bucket"])).toBeNull();
    expect(countCardFilters("nope", [])).toBeNull();
  });

  it("judges the type scope by the alternatives' fields, and lists shows when each was counted per show", () => {
    const def = buildBreakdownQuery(countCardFilters("countries", ["France", "Japan"])!, []);
    expect(def.mediaTypes).toEqual(["MOVIE"]);
    const genres = buildBreakdownQuery(countCardFilters("genre", ["Drama", "Comedy"])!, ["SERIES"]);
    expect(genres.includeEpisodes).toBe(false);
  });
});

describe("query handoff", () => {
  it("is taken once", () => {
    const storage = new MemoryStorage();
    const def = buildBreakdownQuery({ field: "resolution", value: "4K" }, ["MOVIE"]);
    expect(writeQueryHandoff(def, storage, 1_000)).toBe(true);
    expect(takeQueryHandoff(storage, 2_000)).toEqual(def);
    expect(storage.getItem(QUERY_HANDOFF_KEY)).toBeNull();
    expect(takeQueryHandoff(storage, 2_000)).toBeNull();
  });

  it("drops a stale handoff, left by a navigation that never arrived", () => {
    const storage = new MemoryStorage();
    const def = buildBreakdownQuery({ field: "resolution", value: "4K" }, ["MOVIE"]);
    writeQueryHandoff(def, storage, 1_000);
    expect(takeQueryHandoff(storage, 1_000 + QUERY_HANDOFF_MAX_AGE_MS + 1)).toBeNull();
    expect(storage.getItem(QUERY_HANDOFF_KEY)).toBeNull();
    // One from the future (a clock change) is not trusted either.
    writeQueryHandoff(def, storage, 5_000);
    expect(takeQueryHandoff(storage, 1_000)).toBeNull();
  });

  it("drops a malformed handoff", () => {
    const storage = new MemoryStorage();
    storage.setItem(QUERY_HANDOFF_KEY, "{not json");
    expect(takeQueryHandoff(storage)).toBeNull();
    storage.setItem(QUERY_HANDOFF_KEY, JSON.stringify({ at: Date.now(), definition: { groups: [] } }));
    expect(takeQueryHandoff(storage)).toBeNull();
    // An untimed handoff (written before handoffs carried their time) is stale.
    storage.setItem(QUERY_HANDOFF_KEY, JSON.stringify(buildBreakdownQuery({ field: "x", value: "y" }, [])));
    expect(takeQueryHandoff(storage)).toBeNull();
    expect(storage.getItem(QUERY_HANDOFF_KEY)).toBeNull();
  });

  it("falls back when the browser's storage cannot be read at all", () => {
    // No storage passed, and reading the default throws, as a browser that denies
    // storage does. Node 25+ has a global sessionStorage of its own, so the test
    // puts a throwing one in its place rather than relying on there being none.
    const original = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      get() { throw new Error("SecurityError: storage denied"); },
    });
    try {
      expect(writeQueryHandoff(buildBreakdownQuery({ field: "x", value: "y" }, []))).toBe(false);
      expect(takeQueryHandoff()).toBeNull();
    } finally {
      if (original) Object.defineProperty(globalThis, "sessionStorage", original);
      else delete (globalThis as { sessionStorage?: Storage }).sessionStorage;
    }
  });

  it("reports unavailable storage", () => {
    const broken = new MemoryStorage();
    broken.setItem = () => { throw new Error("quota"); };
    expect(writeQueryHandoff(buildBreakdownQuery({ field: "x", value: "y" }, []), broken)).toBe(false);
  });
});

describe("dateSetFilter", () => {
  it("is the timeline's date field set", () => {
    expect(dateSetFilter("lastPlayedAt")).toEqual({ field: "lastPlayedAt", value: null, notEmpty: true });
    const def = buildBreakdownQuery(
      [customDimensionFilter("resolution", "4K")!, dateSetFilter("lastPlayedAt")!],
      ["MOVIE"],
    );
    expect(accepted(def)).toBe(true);
    expect(def.groups[1].rules.map((r) => [r.field, r.operator])).toEqual([["lastPlayedAt", "isNotNull"]]);
    expect(dateSetFilter("videoCodec")).toBeNull();
  });
});

describe("foldsBlankValues", () => {
  it("folds a direct or stream value's blank into the null label, never a JSON-array value's", () => {
    expect(foldsBlankValues("studio")).toBe(true);
    expect(foldsBlankValues("audioLanguage")).toBe(true);
    expect(foldsBlankValues("genre")).toBe(false);
    expect(foldsBlankValues("resolution")).toBe(false);
  });
});
