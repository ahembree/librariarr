import { describe, expect, it } from "vitest";
import {
  filterBySearch,
  matchesItemSearch,
  parseItemSearch,
  searchGroups,
} from "@/lib/lifecycle/item-search";

describe("parseItemSearch", () => {
  it("splits on whitespace, lower-cases and drops accents", () => {
    expect(parseItemSearch("  The   Amélie ")).toEqual(["the", "amelie"]);
  });

  it("is empty for a blank query", () => {
    expect(parseItemSearch("   ")).toEqual([]);
    expect(parseItemSearch("")).toEqual([]);
  });
});

describe("matchesItemSearch", () => {
  it("matches everything with no terms", () => {
    expect(matchesItemSearch([], [null])).toBe(true);
  });

  it("needs every term, each in any field", () => {
    const fields = ["Pilot", "The Office", 2005];
    expect(matchesItemSearch(parseItemSearch("office pilot"), fields)).toBe(true);
    expect(matchesItemSearch(parseItemSearch("office 2005"), fields)).toBe(true);
    expect(matchesItemSearch(parseItemSearch("office finale"), fields)).toBe(false);
  });

  it("is case- and accent-insensitive and skips empty fields", () => {
    expect(matchesItemSearch(["amelie"], [null, undefined, "", "AMÉLIE"])).toBe(true);
  });

  it("does not match across two fields' boundary", () => {
    expect(matchesItemSearch(["ab"], ["a", "b"])).toBe(false);
  });
});

describe("filterBySearch", () => {
  const items = [{ t: "Alien" }, { t: "Aliens" }, { t: "Heat" }];
  const fields = (i: { t: string }) => [i.t];

  it("returns the same array without terms", () => {
    expect(filterBySearch(items, [], fields)).toBe(items);
  });

  it("keeps the items that answer", () => {
    expect(filterBySearch(items, ["alien"], fields).map((i) => i.t)).toEqual(["Alien", "Aliens"]);
  });
});

describe("searchGroups", () => {
  const groups = [
    { id: "a", items: ["Alien", "Heat"] },
    { id: "b", items: ["Up"] },
    { id: "c", items: [] as string[] },
  ];
  const itemsOf = (g: (typeof groups)[number]) => g.items;
  const fields = (s: string) => [s];

  it("keeps every group, empty ones included, without a search", () => {
    const out = searchGroups(groups, [], itemsOf, fields);
    expect(out.map((g) => g.group.id)).toEqual(["a", "b", "c"]);
    expect(out[0].items).toEqual(["Alien", "Heat"]);
  });

  it("narrows each group and drops groups with no hit", () => {
    const out = searchGroups(groups, ["heat"], itemsOf, fields);
    expect(out).toEqual([{ group: groups[0], items: ["Heat"] }]);
  });
});
