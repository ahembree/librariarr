import { describe, it, expect } from "vitest";
import { topPlayedListTypes, visibleTopPlayedTypes } from "@/lib/dashboard/top-played-lists";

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
