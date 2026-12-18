import { describe, it, expect } from "vitest";
import { isVersionField, judgesMoviesPerVersion, readsVersionValues, VERSION_FIELDS } from "@/lib/conditions/version-fields";
import { CONDITION_FIELDS } from "@/lib/conditions/fields";

const rule = (field: string, extra: Record<string, unknown> = {}) => ({ id: field, field, operator: "equals", value: "x", ...extra });
const group = (rules: unknown[], extra: Record<string, unknown> = {}) => ({ id: "g", condition: "AND", rules, groups: [], ...extra });

describe("version fields", () => {
  it("names only real condition fields", () => {
    const known = new Set(CONDITION_FIELDS.map((f) => f.value));
    for (const field of VERSION_FIELDS) expect(known.has(field), field).toBe(true);
  });

  it("counts a version's file, video, audio and stream values, and nothing of the item's", () => {
    for (const field of ["resolution", "dynamicRange", "fileSize", "audioLanguage", "subtitleStreamCount"]) {
      expect(isVersionField(field), field).toBe(true);
    }
    for (const field of ["title", "playCount", "addedAt", "arrQualityName", "rating", "genre"]) {
      expect(isVersionField(field), field).toBe(false);
    }
  });
});

describe("readsVersionValues", () => {
  it("finds an enabled version criterion at any depth, in either rule shape", () => {
    expect(readsVersionValues([group([rule("title")], { groups: [group([rule("resolution")])] })])).toBe(true);
    expect(readsVersionValues([rule("container")])).toBe(true);
    expect(readsVersionValues([group([rule("title"), rule("playCount")])])).toBe(false);
  });

  it("ignores disabled rules and groups", () => {
    expect(readsVersionValues([group([rule("resolution", { enabled: false })])])).toBe(false);
    expect(readsVersionValues([group([rule("resolution")], { enabled: false })])).toBe(false);
  });

  it("counts every stream query group", () => {
    expect(readsVersionValues([group([], { streamQuery: { streamType: "audio", quantifier: "any" } })])).toBe(true);
  });

  it("applies to movies only", () => {
    const rules = [group([rule("resolution")])];
    expect(judgesMoviesPerVersion("MOVIE", rules)).toBe(true);
    expect(judgesMoviesPerVersion("SERIES", rules)).toBe(false);
    expect(judgesMoviesPerVersion("MUSIC", rules)).toBe(false);
  });
});
