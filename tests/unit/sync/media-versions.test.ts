import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import {
  backupPredatesMediaVersions,
  buildVersionRows,
  hasStreamDetail,
  PART_COLUMNS,
  STREAM_COLUMNS,
  toBool,
  toFloat,
  toInt,
  toText,
  VERSION_COLUMNS,
} from "@/lib/sync/media-versions";
import type { MediaInfo, MediaMetadataItem } from "@/lib/media-server/types";

const NOW = new Date("2026-01-01T00:00:00Z");

/** Stands in for `versionItemColumns`: what a version's item columns are. */
const columnsOf = (media: MediaInfo) => ({
  resolution: media.videoResolution === "4k" ? "4K" : null,
  dynamicRange: media.id === 7 ? "HDR10" : "SDR",
  fileSize: String(media.Part?.[0]?.size ?? ""),
});

function column(columns: Array<{ name: string }>, row: unknown[], name: string): unknown {
  const i = columns.findIndex((c) => c.name === name);
  if (i < 0) throw new Error(`no column ${name}`);
  return row[i];
}

const ITEM: MediaMetadataItem = {
  ratingKey: "1",
  key: "/library/metadata/1",
  type: "movie",
  title: "Movie 1",
  Media: [
    {
      id: 7,
      videoResolution: "4k",
      Part: [{ id: 70, key: "/library/parts/70/a.mkv", file: "/a.mkv", size: 10, Stream: [{ id: 1, streamType: 1, videoRangeType: "HDR10" }, { id: 2, streamType: 4 }] }],
    },
    { id: 8, sourceId: "abc", title: "Director's Cut", Part: [{ id: 0, key: "", Stream: [{ id: 3, streamType: 2 }] }] },
  ],
};

describe("coercions", () => {
  it("turns server values into column values", () => {
    expect(toInt("1080")).toBe(1080);
    expect(toInt(23.976)).toBe(24);
    expect(toInt("x")).toBeNull();
    expect(toInt(2 ** 40)).toBeNull();
    expect(toFloat("5.1")).toBe(5.1);
    expect(toBool("1")).toBe(true);
    expect(toBool(0)).toBe(false);
    expect(toBool("maybe")).toBeNull();
    expect(toText(true)).toBe("true");
    expect(toText("")).toBeNull();
    expect(toText({})).toBeNull();
    expect(toText("a\u0000b")).toBe("ab");
    expect(toText("\u0000")).toBeNull();
  });
});

describe("buildVersionRows", () => {
  it("builds one row per version, part and stream, matching the column lists", () => {
    const rows = buildVersionRows(ITEM, "item-1", columnsOf, NOW);
    expect(rows.versions).toHaveLength(2);
    expect(rows.parts).toHaveLength(2);
    expect(rows.streams).toHaveLength(3);
    for (const row of rows.versions) expect(row).toHaveLength(VERSION_COLUMNS.length);
    for (const row of rows.parts) expect(row).toHaveLength(PART_COLUMNS.length);
    for (const row of rows.streams) expect(row).toHaveLength(STREAM_COLUMNS.length);
  });

  it("names each version by the server's id and keeps its position", () => {
    const rows = buildVersionRows(ITEM, "item-1", columnsOf, NOW);
    expect(rows.versions.map((r) => column(VERSION_COLUMNS, r, "serverMediaId"))).toEqual(["7", "abc"]);
    expect(rows.versions.map((r) => column(VERSION_COLUMNS, r, "position"))).toEqual([0, 1]);
    expect(column(VERSION_COLUMNS, rows.versions[1], "name")).toBe("Director's Cut");
    expect(column(VERSION_COLUMNS, rows.versions[0], "resolution")).toBe("4K");
    // A part id of 0 (Jellyfin/Emby) is no id.
    expect(column(PART_COLUMNS, rows.parts[1], "serverPartId")).toBeNull();
  });

  it("gives the item only the video, audio and subtitle streams of its first version's first part", () => {
    const rows = buildVersionRows(ITEM, "item-1", columnsOf, NOW);
    const owners = rows.streams.map((r) => [column(STREAM_COLUMNS, r, "streamType"), column(STREAM_COLUMNS, r, "mediaItemId")]);
    expect(owners).toEqual([
      [1, "item-1"],
      [4, null],
      [2, null],
    ]);
  });

  it("stores each version's item columns whole, and its resolution and dynamic range beside them", () => {
    const spy = vi.fn(columnsOf);
    const rows = buildVersionRows({ ...ITEM, duration: 5_400_000 }, "item-1", spy, NOW);
    expect(spy).toHaveBeenNthCalledWith(1, ITEM.Media![0], 5_400_000);
    expect(spy).toHaveBeenNthCalledWith(2, ITEM.Media![1], 5_400_000);
    expect(JSON.parse(column(VERSION_COLUMNS, rows.versions[0], "itemColumns") as string)).toEqual({
      resolution: "4K",
      dynamicRange: "HDR10",
      fileSize: "10",
    });
    expect(rows.versions.map((r) => column(VERSION_COLUMNS, r, "dynamicRange"))).toEqual(["HDR10", "SDR"]);
  });
});

describe("backupPredatesMediaVersions", () => {
  it("is true only for a backup with items and no mediaVersion table", () => {
    expect(backupPredatesMediaVersions({ mediaItem: [{}] })).toBe(true);
    expect(backupPredatesMediaVersions({ mediaItem: [{}], mediaVersion: [] })).toBe(false);
    expect(backupPredatesMediaVersions({ mediaItem: [] })).toBe(false);
    expect(backupPredatesMediaVersions({})).toBe(false);
  });
});

describe("hasStreamDetail", () => {
  it("is true only when some part lists a stream", () => {
    expect(hasStreamDetail(ITEM)).toBe(true);
    expect(hasStreamDetail({ ...ITEM, Media: [{ id: 1, Part: [{ id: 1, key: "" }] }] })).toBe(false);
    expect(hasStreamDetail({ ...ITEM, Media: undefined })).toBe(false);
  });
});
