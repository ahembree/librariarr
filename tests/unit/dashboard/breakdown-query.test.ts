import { describe, it, expect } from "vitest";
import {
  QUERY_HANDOFF_KEY,
  buildBreakdownQuery,
  countCardFilters,
  customDimensionFilter,
  dateBucketDays,
  timelinePointFilter,
  takeQueryHandoff,
  writeQueryHandoff,
} from "@/lib/dashboard/breakdown-query";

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

  it("lists shows for a search on genre alone, which the cards count per show", () => {
    expect(buildBreakdownQuery({ field: "genre", value: "drama" }, ["SERIES"]).includeEpisodes).toBe(false);
    expect(
      buildBreakdownQuery([{ field: "genre", value: "drama" }, { field: "resolution", value: "4K" }], []).includeEpisodes,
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

  it("searches a number field's, a mapped value's and a stream's null label as empty", () => {
    expect(customDimensionFilter("year", "Unknown")).toEqual({ field: "year", value: null });
    expect(customDimensionFilter("resolution", "Unknown")).toEqual({ field: "resolution", value: null });
    expect(customDimensionFilter("audioLanguage", "Unknown")).toEqual({ field: "audioLanguage", value: null });
  });

  it("searches a JSON-array value named like the null label as that value", () => {
    expect(customDimensionFilter("genre", "Unknown")).toEqual({ field: "genre", value: "Unknown" });
  });

  it("searches a blank value as empty", () => {
    expect(customDimensionFilter("studio", "")).toEqual({ field: "studio", value: null });
    expect(customDimensionFilter("studio", "  ")).toEqual({ field: "studio", value: null });
  });

  it("names the query field where it differs", () => {
    expect(customDimensionFilter("countries", "France")).toEqual({ field: "country", value: "France" });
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

  it("searches several selected values as any of them, one OR'd sub-group each", () => {
    const filters = countCardFilters("fileSize", ["< 1 GB", "Unknown"]);
    expect(filters).toEqual([
      {
        field: "fileSize",
        value: null,
        anyOf: [
          { field: "fileSize", value: "< 1 GB", range: [null, 1024] },
          { field: "fileSize", value: null },
        ],
      },
    ]);
    const def = buildBreakdownQuery(filters!, ["MOVIE"]);
    expect(def.groups).toHaveLength(1);
    expect(def.groups[0].rules).toEqual([]);
    const subs = def.groups[0].groups!;
    expect(subs.map((g) => g.condition)).toEqual(["AND", "OR"]);
    expect(subs[0].rules.map((r) => [r.operator, r.value])).toEqual([["lessThan", "1024"]]);
    expect(subs[1].rules.map((r) => [r.operator, r.value])).toEqual([["isNull", ""]]);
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

  it("judges the type scope and per-show listing by the alternatives' fields", () => {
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
    expect(writeQueryHandoff(def, storage)).toBe(true);
    expect(takeQueryHandoff(storage)).toEqual(def);
    expect(storage.getItem(QUERY_HANDOFF_KEY)).toBeNull();
    expect(takeQueryHandoff(storage)).toBeNull();
  });

  it("drops a malformed handoff", () => {
    const storage = new MemoryStorage();
    storage.setItem(QUERY_HANDOFF_KEY, "{not json");
    expect(takeQueryHandoff(storage)).toBeNull();
    storage.setItem(QUERY_HANDOFF_KEY, JSON.stringify({ groups: [] }));
    expect(takeQueryHandoff(storage)).toBeNull();
    expect(storage.getItem(QUERY_HANDOFF_KEY)).toBeNull();
  });

  it("reports unavailable storage", () => {
    const broken = new MemoryStorage();
    broken.setItem = () => { throw new Error("quota"); };
    expect(writeQueryHandoff(buildBreakdownQuery({ field: "x", value: "y" }, []), broken)).toBe(false);
  });
});
