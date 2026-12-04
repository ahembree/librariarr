import { describe, it, expect } from "vitest";
import {
  QUERY_HANDOFF_KEY,
  buildBreakdownQuery,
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
    expect(buildBreakdownQuery({ field: "genre", value: "drama" }, ["SERIES"]).includeEpisodes).toBe(true);
    expect(buildBreakdownQuery({ field: "genre", value: "drama" }, []).includeEpisodes).toBe(true);
    expect(buildBreakdownQuery({ field: "genre", value: "drama" }, ["MUSIC"]).includeEpisodes).toBe(false);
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
