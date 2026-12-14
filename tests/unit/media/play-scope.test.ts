import { describe, it, expect } from "vitest";
import {
  parsePlaySource,
  playLabelSql,
  playSourceCacheKey,
  playValueLabel,
  playWhereSql,
} from "@/lib/media/play-scope";
import { getDimensionMeta } from "@/lib/dashboard/custom-dimensions";

describe("play scope", () => {
  it("reads `source`: tracearr only, nothing for every play, anything else refused", () => {
    expect(parsePlaySource(new URLSearchParams())).toBe(false);
    expect(parsePlaySource(new URLSearchParams({ source: "tracearr" }))).toBe(true);
    expect(parsePlaySource(new URLSearchParams({ source: "native" }))).toBe("invalid");
    expect(playSourceCacheKey(true)).not.toBe(playSourceCacheKey(false));
  });

  it("selects the plays in scope with positional parameters", () => {
    const params: unknown[] = [];
    expect(playWhereSql(["s1"], {}, params)).toBe(`wh."mediaServerId" = ANY($1::text[])`);
    expect(params).toEqual([["s1"]]);

    const since = new Date("2025-01-01T00:00:00.000Z");
    const scoped: unknown[] = ["first"];
    expect(playWhereSql(["s1"], { username: "", since, tracearrOnly: true }, scoped)).toBe(
      `wh."mediaServerId" = ANY($2::text[]) AND wh."serverUsername" = $3 AND wh."watchedAt" >= $4 AND wh."source" <> 'NATIVE'`,
    );
    expect(scoped).toEqual(["first", ["s1"], "", since]);
  });

  it("labels a play's value: its own expression, its buckets, or its column", () => {
    expect(playLabelSql(getDimensionMeta("streamDecision")!)).toContain("'Transcode'");
    expect(playLabelSql(getDimensionMeta("playPlayer")!)).toBe(`NULLIF(BTRIM(wh."player"::text), '')`);
    const bitrate = playLabelSql(getDimensionMeta("streamBitrate")!);
    expect(bitrate).toContain(`WHEN wh."bitrate" < 2000 THEN '< 2 Mbps'`);
    expect(bitrate).toContain(`WHEN wh."bitrate" >= 40000 THEN '40+ Mbps'`);
    expect(() => playLabelSql(getDimensionMeta("genre")!)).toThrow();
  });

  it("names a value, through the value map where there is one", () => {
    expect(playValueLabel(getDimensionMeta("playPlayer")!, null)).toBe("Unknown");
    expect(playValueLabel(getDimensionMeta("playPlayer")!, "Player 1")).toBe("Player 1");
    expect(playValueLabel(getDimensionMeta("streamResolution")!, "1080p")).toBe("1080P");
  });
});
