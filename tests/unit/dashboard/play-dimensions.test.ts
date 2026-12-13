import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import {
  DIMENSION_REGISTRY,
  PLAY_DATE_DIMENSION,
  canColorTimeline,
  canCrossTabulate,
  customCardCountsPlays,
  getDimensionMeta,
  isPlayDimension,
  isSubmittableCustomCard,
} from "@/lib/dashboard/custom-dimensions";
import { isValidCustomConfig } from "@/lib/dashboard/card-registry";
import { customCardRequest } from "@/lib/dashboard/custom-card-data";
import { countCardFilters, customDimensionFilter } from "@/lib/dashboard/breakdown-query";
import { customStatsBatchSchema } from "@/lib/validation";
import { PLAUSIBLE_PLAY_FLOOR } from "@/lib/media/user-profile";

const meta = (id: string) => getDimensionMeta(id)!;
const PLAY_IDS = DIMENSION_REGISTRY.filter((d) => isPlayDimension(d)).map((d) => d.id);

describe("play dimensions", () => {
  it("are the playback group and the played date", () => {
    expect(PLAY_IDS).toEqual([
      "playedAt",
      "streamDecision",
      "playPlayer",
      "playProduct",
      "playPlatform",
      "playDevice",
      "streamResolution",
      "streamVideoCodec",
      "streamAudioCodec",
      "streamBitrate",
      "playCompletion",
      "playFinished",
      "playSource",
    ]);
    for (const d of DIMENSION_REGISTRY.filter((x) => x.group === "Playback")) expect(isPlayDimension(d)).toBe(true);
    // Each reads its value through a fixed expression or column of the play.
    for (const id of PLAY_IDS) expect(Boolean(meta(id).playSql || meta(id).playColumn), id).toBe(true);
  });

  it("give a play dated before the plausible floor no Played Date month", () => {
    expect(meta("playedAt").playSql).toContain(`'${PLAUSIBLE_PLAY_FLOOR.toISOString().slice(0, 10)}'`);
  });

  it("are valid custom card dimensions", () => {
    for (const id of PLAY_IDS) expect(isValidCustomConfig({ chartType: "bar", dimension: id }), id).toBe(true);
    expect(isValidCustomConfig({ chartType: "timeline", dimension: "playedAt", timelineBin: "week" })).toBe(true);
    expect(isValidCustomConfig({ chartType: "bar", dimension: "streamDecision", excludeNative: true })).toBe(true);
    expect(isValidCustomConfig({ chartType: "bar", dimension: "streamDecision", excludeNative: "yes" })).toBe(false);
  });

  it("colour only a timeline of plays", () => {
    expect(canColorTimeline(PLAY_DATE_DIMENSION, meta("streamDecision"))).toBe(true);
    expect(canColorTimeline(PLAY_DATE_DIMENSION, meta("resolution"))).toBe(true);
    expect(canColorTimeline("addedAt", meta("streamDecision"))).toBe(false);
    expect(canColorTimeline("addedAt", meta("resolution"))).toBe(true);
    expect(canColorTimeline(PLAY_DATE_DIMENSION, meta("playedAt"))).toBe(false);
    expect(isSubmittableCustomCard("timeline", "playedAt", "streamDecision")).toBe(true);
    expect(isSubmittableCustomCard("timeline", "addedAt", "streamDecision")).toBe(false);
  });

  it("cross with item dimensions but not with streams", () => {
    expect(canCrossTabulate(meta("streamDecision"), meta("resolution"))).toBe(true);
    expect(canCrossTabulate(meta("genre"), meta("playPlayer"))).toBe(true);
    expect(canCrossTabulate(meta("streamDecision"), meta("playPlatform"))).toBe(true);
    expect(canCrossTabulate(meta("streamDecision"), meta("audioLanguage"))).toBe(false);
    expect(canCrossTabulate(meta("subtitleLanguage"), meta("playedAt"))).toBe(false);
  });

  it("make a card count plays when either dimension is one", () => {
    expect(customCardCountsPlays({ dimension: "streamDecision" })).toBe(true);
    expect(customCardCountsPlays({ dimension: "resolution", dimension2: "playDevice" })).toBe(true);
    expect(customCardCountsPlays({ dimension: "resolution", dimension2: "videoCodec" })).toBe(false);
  });

  it("have no Query page search", () => {
    expect(customDimensionFilter("streamDecision", "Transcode")).toBeNull();
    expect(customDimensionFilter("playedAt", "2025-01")).toBeNull();
    expect(countCardFilters("streamDecision", ["Transcode"])).toBeNull();
  });

  it("ask for Tracearr's plays only when the card says so and counts plays", () => {
    const tracearr = customCardRequest({ chartType: "bar", dimension: "streamDecision", excludeNative: true }, {});
    expect(tracearr).toEqual({ kind: "custom", dimension: "streamDecision", source: "tracearr" });
    expect(customCardRequest({ chartType: "bar", dimension: "streamDecision" }, {})).not.toHaveProperty("source");
    // A card over items has no plays to narrow.
    expect(customCardRequest({ chartType: "bar", dimension: "genre", excludeNative: true }, {})).not.toHaveProperty("source");
    const timeline = customCardRequest(
      { chartType: "timeline", dimension: "playedAt", dimension2: "streamDecision", timelineBin: "month", excludeNative: true },
      { user: { username: "alice", since: null } },
    );
    expect(timeline).toMatchObject({ kind: "timeline", dateField: "playedAt", breakdown: "streamDecision", user: "alice", source: "tracearr" });
    expect(customStatsBatchSchema.safeParse({ cards: [tracearr, timeline] }).success).toBe(true);
  });
});
