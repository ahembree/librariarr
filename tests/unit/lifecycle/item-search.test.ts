import { describe, expect, it } from "vitest";
import {
  filterBySearch,
  matchesItemSearch,
  parseItemSearch,
  searchGroups,
} from "@/lib/lifecycle/item-search";

const word = (text: string) => ({ text, exact: false });
const exact = (text: string) => ({ text, exact: true });

describe("parseItemSearch", () => {
  it("splits on whitespace, lower-cases and drops accents", () => {
    expect(parseItemSearch("  The   Amélie ")).toEqual([word("the"), word("amelie")]);
  });

  it("is empty for a blank query", () => {
    expect(parseItemSearch("   ")).toEqual([]);
    expect(parseItemSearch("")).toEqual([]);
  });

  it("reads a quoted phrase as one exact term, spaces collapsed", () => {
    expect(parseItemSearch('"The  Office "')).toEqual([exact("the office")]);
  });

  it("mixes quoted phrases and words", () => {
    expect(parseItemSearch('pilot "the office" 2005')).toEqual([
      word("pilot"),
      exact("the office"),
      word("2005"),
    ]);
  });

  it("takes an unclosed quote to the end of the query", () => {
    expect(parseItemSearch('"E')).toEqual([exact("e")]);
    expect(parseItemSearch('alien "the o')).toEqual([word("alien"), exact("the o")]);
  });

  it("reads curly and angle quotes as straight ones", () => {
    expect(parseItemSearch("\u201cER\u201d")).toEqual([exact("er")]);
    expect(parseItemSearch("\u201eThe Office\u201c pilot")).toEqual([exact("the office"), word("pilot")]);
    expect(parseItemSearch("\u00abAmélie\u00bb")).toEqual([exact("amelie")]);
  });

  it("ignores empty quotes", () => {
    expect(parseItemSearch('""')).toEqual([]);
    expect(parseItemSearch('"')).toEqual([]);
    expect(parseItemSearch('" " heat')).toEqual([word("heat")]);
  });
});

describe("matchesItemSearch", () => {
  it("matches everything with no terms", () => {
    expect(matchesItemSearch([], [null])).toBe(true);
  });

  it("needs every word, each in any field", () => {
    const fields = ["Pilot", "The Office", 2005];
    expect(matchesItemSearch(parseItemSearch("office pilot"), fields)).toBe(true);
    expect(matchesItemSearch(parseItemSearch("office 2005"), fields)).toBe(true);
    expect(matchesItemSearch(parseItemSearch("office finale"), fields)).toBe(false);
  });

  it("is case- and accent-insensitive and skips empty fields", () => {
    expect(matchesItemSearch([word("amelie")], [null, undefined, "", "AMÉLIE"])).toBe(true);
  });

  it("does not match a word across two fields", () => {
    expect(matchesItemSearch([word("ab")], ["a", "b"])).toBe(false);
  });

  it("matches a quoted phrase only against a whole field", () => {
    const er = ["ER", null, 1994];
    const heroes = ["Heroes", null, 2006];
    expect(matchesItemSearch(parseItemSearch("er"), heroes)).toBe(true);
    expect(matchesItemSearch(parseItemSearch('"er"'), heroes)).toBe(false);
    expect(matchesItemSearch(parseItemSearch('"er"'), er)).toBe(true);
    expect(matchesItemSearch(parseItemSearch('"1994"'), er)).toBe(true);
  });

  it("compares a quoted phrase case-, accent- and space-insensitively", () => {
    expect(matchesItemSearch(parseItemSearch('"the office"'), ["Pilot", " The  Office "])).toBe(true);
    expect(matchesItemSearch(parseItemSearch('"amelie"'), ["Amélie"])).toBe(true);
  });

  it("needs both exact phrases and words", () => {
    const fields = ["Pilot", "The Office", 2005];
    expect(matchesItemSearch(parseItemSearch('"the office" pil'), fields)).toBe(true);
    expect(matchesItemSearch(parseItemSearch('"the office" finale'), fields)).toBe(false);
    expect(matchesItemSearch(parseItemSearch('"office" pilot'), fields)).toBe(false);
  });
});

describe("filterBySearch", () => {
  const items = [{ t: "Alien" }, { t: "Aliens" }, { t: "Heat" }];
  const fields = (i: { t: string }) => [i.t];

  it("returns the same array without terms", () => {
    expect(filterBySearch(items, [], fields)).toBe(items);
  });

  it("keeps the items that answer", () => {
    expect(filterBySearch(items, [word("alien")], fields).map((i) => i.t)).toEqual(["Alien", "Aliens"]);
    expect(filterBySearch(items, parseItemSearch('"alien"'), fields).map((i) => i.t)).toEqual(["Alien"]);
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
    const out = searchGroups(groups, [word("heat")], itemsOf, fields);
    expect(out).toEqual([{ group: groups[0], items: ["Heat"] }]);
  });
});
