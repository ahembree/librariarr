import { describe, it, expect } from "vitest";
import { toggleTopPlayedList, topPlayedListTypes, visibleTopPlayedTypes } from "@/lib/dashboard/top-played-lists";

describe("topPlayedListTypes", () => {
  it("lists every type when the library types are unknown", () => {
    expect(topPlayedListTypes(undefined, undefined)).toEqual(["MOVIE", "SERIES", "MUSIC"]);
    expect(topPlayedListTypes(undefined, [])).toEqual(["MOVIE", "SERIES", "MUSIC"]);
  });

  it("drops a type the library no longer has", () => {
    expect(topPlayedListTypes(undefined, ["MOVIE", "SERIES"])).toEqual(["MOVIE", "SERIES"]);
  });

  it("follows the type filter", () => {
    expect(topPlayedListTypes("SERIES", ["MOVIE", "SERIES", "MUSIC"])).toEqual(["SERIES"]);
    expect(topPlayedListTypes("MUSIC", ["MOVIE", "SERIES"])).toEqual([]);
  });
});

describe("visibleTopPlayedTypes", () => {
  it("leaves out hidden lists", () => {
    expect(visibleTopPlayedTypes(["MOVIE", "SERIES", "MUSIC"], ["MUSIC"])).toEqual(["MOVIE", "SERIES"]);
    expect(visibleTopPlayedTypes(["MOVIE", "SERIES"], undefined)).toEqual(["MOVIE", "SERIES"]);
  });

  it("never hides every list", () => {
    expect(visibleTopPlayedTypes(["MUSIC"], ["MUSIC"])).toEqual(["MUSIC"]);
    expect(visibleTopPlayedTypes(["MOVIE", "SERIES"], ["MOVIE", "SERIES"])).toEqual(["MOVIE", "SERIES"]);
  });

  it("ignores hidden values of types it cannot list", () => {
    expect(visibleTopPlayedTypes(["MOVIE"], ["MUSIC"])).toEqual(["MOVIE"]);
  });
});

describe("toggleTopPlayedList", () => {
  it("hides and shows a list", () => {
    const all = ["MOVIE", "SERIES", "MUSIC"] as const;
    expect(toggleTopPlayedList(all, all, undefined, "MUSIC", false)).toEqual(["MUSIC"]);
    expect(toggleTopPlayedList(all, ["MOVIE", "SERIES"], ["MUSIC"], "MUSIC", true)).toEqual([]);
  });

  it("works when every listable type was saved as hidden (all shown by the fallback)", () => {
    // Music only was shown, then the music library went away.
    const list = ["MOVIE", "SERIES"] as const;
    const hidden = ["MOVIE", "SERIES"];
    const shown = visibleTopPlayedTypes(list, hidden);
    expect(shown).toEqual(["MOVIE", "SERIES"]);
    const next = toggleTopPlayedList(list, shown, hidden, "MOVIE", false);
    expect(next).toEqual(["MOVIE"]);
    expect(visibleTopPlayedTypes(list, next)).toEqual(["SERIES"]);
  });

  it("keeps hidden values of types it cannot list now", () => {
    expect(toggleTopPlayedList(["MOVIE", "SERIES"], ["MOVIE", "SERIES"], ["MUSIC"], "SERIES", false)).toEqual([
      "MUSIC",
      "SERIES",
    ]);
  });

  it("never hides the last list", () => {
    expect(toggleTopPlayedList(["MOVIE", "SERIES"], ["MOVIE"], ["SERIES"], "MOVIE", false)).toEqual(["SERIES"]);
  });
});
