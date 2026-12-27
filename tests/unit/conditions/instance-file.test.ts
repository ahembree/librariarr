import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { CONDITION_FIELDS } from "@/lib/conditions/fields";
import {
  applyInstanceVersions,
  groupFileFlags,
  isFileField,
  isFileUnknown,
  VERSION_FILE_COLUMNS,
  type VersionFile,
} from "@/lib/conditions/instance-file";
import { evaluateAllRulesInMemory, readsArrInstance } from "@/lib/rules/lifecycle-engine";
import type { LifecycleRuleGroup } from "@/lib/rules/types";

const rules = (field: string, operator: string, value: string, negate = false) => [
  { id: "g", condition: "AND", rules: [{ id: "r", field, operator, value, condition: "AND", negate }], groups: [] },
] as unknown as LifecycleRuleGroup[];

const version = (values: Partial<VersionFile>): VersionFile =>
  ({ ...Object.fromEntries(VERSION_FILE_COLUMNS.map((c) => [c, null])), ...values }) as VersionFile;

const row = () => ({
  id: "a", type: "MOVIE", title: "Movie 1", playCount: 0, resolution: "4k", fileSize: "3000",
  streams: [{ streamType: 2, language: "English", codec: "aac" }],
});

describe("isFileField", () => {
  it("is every criterion on the file, and nothing else", () => {
    // A new field in the video, audio, stream or file section is one unless it is listed here as not.
    expect(CONDITION_FIELDS.map((f) => f.value).filter(isFileField).sort()).toEqual([
      "aspectRatio", "audioBitrate", "audioChannels", "audioCodec", "audioLanguage", "audioProfile",
      "audioSamplingRate", "audioStreamCount", "container", "duration", "dynamicRange", "edition", "fileSize",
      "resolution", "scanType", "streamAudioCodec", "subtitleLanguage", "subtitleStreamCount", "videoBitDepth",
      "videoBitrate", "videoCodec", "videoFrameRate", "videoProfile",
    ]);
    expect(isFileField("versionCount")).toBe(false);
  });

  it("every column one reads is a version's too", () => {
    const streams = new Set(["audioLanguage", "subtitleLanguage", "streamAudioCodec", "audioStreamCount", "subtitleStreamCount"]);
    for (const { value } of CONDITION_FIELDS) {
      if (isFileField(value) && !streams.has(value)) expect(VERSION_FILE_COLUMNS).toContain(value);
    }
  });
});

describe("applyInstanceVersions", () => {
  it("puts the judged version's values and tracks on its row alone", () => {
    const [a, b] = [row(), { ...row(), id: "b" }];
    applyInstanceVersions([a, b], new Map([["a", version({ resolution: "1080", streams: [{ streamType: 2, language: "French", codec: "ac3" }] })]]));
    expect(evaluateAllRulesInMemory(rules("resolution", "equals", "1080P"), a)).toBe(true);
    expect(evaluateAllRulesInMemory(rules("audioLanguage", "equals", "French"), a)).toBe(true);
    expect(evaluateAllRulesInMemory(rules("resolution", "equals", "4K"), b)).toBe(true);
  });

  it("an unknown file matches no file criterion, whatever the operator or NOT", () => {
    const item = row();
    applyInstanceVersions([item], new Map([["a", null]]));
    const copy = { ...item };
    for (const negate of [false, true]) {
      expect(evaluateAllRulesInMemory(rules("resolution", "equals", "4K", negate), copy)).toBe(false);
      expect(evaluateAllRulesInMemory(rules("edition", "isNull", "", negate), copy)).toBe(false);
      expect(evaluateAllRulesInMemory(rules("audioLanguage", "equals", "English", negate), copy)).toBe(false);
      expect(evaluateAllRulesInMemory(rules("audioStreamCount", "greaterThan", "0", negate), copy)).toBe(false);
    }
    expect(evaluateAllRulesInMemory(rules("playCount", "equals", "0"), copy)).toBe(true);
    for (const quantifier of ["any", "none", "all"]) {
      const query = [{
        id: "s", condition: "AND", groups: [], streamQuery: { streamType: "audio", quantifier },
        rules: [{ id: "r", field: "sqLanguage", operator: "equals", value: "English", condition: "AND" }],
      }] as unknown as LifecycleRuleGroup[];
      expect(evaluateAllRulesInMemory(query, copy)).toBe(false);
    }
  });

  it("a version whose tracks are not stored still answers everything else", () => {
    const item = row();
    applyInstanceVersions([item], new Map([["a", version({ resolution: "1080", streams: null })]]));
    expect(evaluateAllRulesInMemory(rules("resolution", "equals", "1080P"), item)).toBe(true);
    expect(evaluateAllRulesInMemory(rules("audioLanguage", "notEquals", "French"), item)).toBe(false);
    expect(isFileUnknown(groupFileFlags([row(), item]), "streams")).toBe(true);
    expect(isFileUnknown(groupFileFlags([row(), item]), "file")).toBe(false);
  });
});

describe("readsArrInstance", () => {
  it("is Arr criteria, and file criteria outside music", () => {
    expect(readsArrInstance("MUSIC", rules("foundInArr", "equals", "true"))).toBe(true);
    expect(readsArrInstance("MOVIE", rules("resolution", "equals", "4K"))).toBe(true);
    expect(readsArrInstance("MUSIC", rules("audioCodec", "equals", "flac"))).toBe(false);
    expect(readsArrInstance("MOVIE", rules("playCount", "equals", "0"))).toBe(false);
  });
});
