import { randomUUID } from "crypto";
import { prisma } from "@/lib/db";
import type { MediaInfo, MediaMetadataItem, MediaPart, MediaStream } from "@/lib/media-server/types";

/**
 * Every version (`Media` entry), part (`Part`) and stream of an item, as
 * `MediaVersion` / `MediaPart` / `MediaStream` rows.
 *
 * The item's own columns describe its first version's first part, and so do
 * its own streams: only the video, audio and subtitle streams of that part
 * carry `mediaItemId`, which is what every stream criterion, filter and
 * breakdown reads through `MediaItem.streams`. Every other stream (another
 * version or part, lyrics) belongs to its part alone.
 */

/** Stream types an item's own streams are drawn from: video, audio, subtitle. */
const ITEM_STREAM_TYPES = new Set([1, 2, 3]);

/** Postgres' bind-parameter limit per statement, with room to spare. */
const MAX_PARAMS_PER_STATEMENT = 30_000;

export function toInt(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  const i = Math.round(n);
  // INTEGER column range.
  return i >= -2147483648 && i <= 2147483647 ? i : null;
}

export function toFloat(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

export function toBool(value: unknown): boolean | null {
  if (value == null || value === "") return null;
  if (typeof value === "boolean") return value;
  if (value === 1 || value === "1" || value === "true") return true;
  if (value === 0 || value === "0" || value === "false") return false;
  return null;
}

/** NUL, which a Postgres text value cannot hold. */
const NUL = /\u0000/g;

export function toText(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "string") {
    const text = value.replace(NUL, "");
    return text === "" ? null : text;
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

/** JSON text for a jsonb column, NUL removed from every string (jsonb refuses it). */
export function jsonText(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === "string" ? v.replace(NUL, "") : v));
}

function toBigIntValue(value: unknown): bigint | null {
  const n = toFloat(value);
  return n == null || n < 0 ? null : BigInt(Math.round(n));
}

interface Column {
  name: string;
  cast?: string;
}

export const VERSION_COLUMNS: Column[] = [
  { name: "id" },
  { name: "mediaItemId" },
  { name: "position", cast: "::integer" },
  { name: "serverMediaId" },
  { name: "name" },
  { name: "duration", cast: "::integer" },
  { name: "bitrate", cast: "::integer" },
  { name: "width", cast: "::integer" },
  { name: "height", cast: "::integer" },
  { name: "aspectRatio", cast: "::double precision" },
  { name: "resolution" },
  { name: "videoCodec" },
  { name: "videoResolution" },
  { name: "videoProfile" },
  { name: "videoFrameRate" },
  { name: "audioCodec" },
  { name: "audioChannels", cast: "::integer" },
  { name: "audioProfile" },
  { name: "container" },
  { name: "has64bitOffsets", cast: "::boolean" },
  { name: "hasVoiceActivity", cast: "::boolean" },
  { name: "optimizedForStreaming", cast: "::boolean" },
  { name: "dynamicRange" },
  { name: "itemColumns", cast: "::jsonb" },
  { name: "createdAt", cast: "::timestamp(3)" },
];

export const PART_COLUMNS: Column[] = [
  { name: "id" },
  { name: "versionId" },
  { name: "position", cast: "::integer" },
  { name: "serverPartId" },
  { name: "key" },
  { name: "file" },
  { name: "size", cast: "::bigint" },
  { name: "duration", cast: "::integer" },
  { name: "container" },
  { name: "has64bitOffsets", cast: "::boolean" },
  { name: "optimizedForStreaming", cast: "::boolean" },
  { name: "audioProfile" },
  { name: "videoProfile" },
  { name: "hasThumbnail" },
  { name: "indexes" },
  { name: "createdAt", cast: "::timestamp(3)" },
];

export const STREAM_COLUMNS: Column[] = [
  { name: "id" },
  { name: "mediaItemId" },
  { name: "mediaPartId" },
  { name: "streamType", cast: "::integer" },
  { name: "index", cast: "::integer" },
  { name: "serverStreamId" },
  { name: "streamIdentifier", cast: "::integer" },
  { name: "key" },
  { name: "codec" },
  { name: "profile" },
  { name: "level", cast: "::double precision" },
  { name: "bitrate", cast: "::integer" },
  { name: "isDefault", cast: "::boolean" },
  { name: "selected", cast: "::boolean" },
  { name: "title" },
  { name: "displayTitle" },
  { name: "extendedDisplayTitle" },
  { name: "language" },
  { name: "languageCode" },
  { name: "width", cast: "::integer" },
  { name: "height", cast: "::integer" },
  { name: "codedWidth", cast: "::integer" },
  { name: "codedHeight", cast: "::integer" },
  { name: "frameRate", cast: "::double precision" },
  { name: "videoResolution" },
  { name: "scanType" },
  { name: "anamorphic" },
  { name: "refFrames", cast: "::integer" },
  { name: "hasScalingMatrix", cast: "::boolean" },
  { name: "colorSpace" },
  { name: "colorTrc" },
  { name: "colorPrimaries" },
  { name: "colorRange" },
  { name: "chromaSubsampling" },
  { name: "chromaLocation" },
  { name: "bitDepth", cast: "::integer" },
  { name: "pixelFormat" },
  { name: "videoRange" },
  { name: "videoRangeType" },
  { name: "doviPresent", cast: "::boolean" },
  { name: "doviBlPresent", cast: "::boolean" },
  { name: "doviElPresent", cast: "::boolean" },
  { name: "doviRpuPresent", cast: "::boolean" },
  { name: "doviBlCompatId", cast: "::integer" },
  { name: "doviLevel", cast: "::integer" },
  { name: "doviProfile", cast: "::integer" },
  { name: "doviVersion" },
  { name: "hdr10PlusPresent", cast: "::boolean" },
  { name: "channels", cast: "::integer" },
  { name: "samplingRate", cast: "::integer" },
  { name: "audioChannelLayout" },
  { name: "audioSpatialFormat" },
  { name: "forced", cast: "::boolean" },
  { name: "canAutoSync", cast: "::boolean" },
  { name: "headerCompression" },
  { name: "createdAt", cast: "::timestamp(3)" },
];

export interface VersionRows {
  versions: unknown[][];
  parts: unknown[][];
  streams: unknown[][];
}

/**
 * The item columns a version describes (`versionItemColumns` in
 * sync-server.ts): stored whole as `itemColumns`, and its resolution and
 * dynamic range as the version's own columns.
 */
export type VersionColumnsOf = (media: MediaInfo, itemDuration?: number) => Record<string, unknown>;

/** True when any part of any version lists a stream: the item was read in full. */
export function hasStreamDetail(item: MediaMetadataItem): boolean {
  return (item.Media ?? []).some((media) => (media.Part ?? []).some((part) => (part.Stream?.length ?? 0) > 0));
}

function versionRow(
  media: MediaInfo,
  position: number,
  versionId: string,
  mediaItemId: string,
  columnsOf: VersionColumnsOf,
  itemDuration: number | undefined,
  now: Date,
): unknown[] {
  const columns = columnsOf(media, itemDuration);
  return [
    versionId,
    mediaItemId,
    position,
    toText(media.sourceId) ?? (media.id ? String(media.id) : null),
    toText(media.title),
    toInt(media.duration),
    toInt(media.bitrate),
    toInt(media.width),
    toInt(media.height),
    toFloat(media.aspectRatio),
    toText(columns.resolution),
    toText(media.videoCodec),
    toText(media.videoResolution),
    toText(media.videoProfile),
    toText(media.videoFrameRate),
    toText(media.audioCodec),
    toInt(media.audioChannels),
    toText(media.audioProfile),
    toText(media.container),
    toBool(media.has64bitOffsets),
    toBool(media.hasVoiceActivity),
    toBool(media.optimizedForStreaming),
    toText(columns.dynamicRange),
    jsonText(columns),
    now,
  ];
}

function partRow(part: MediaPart, position: number, partId: string, versionId: string, now: Date): unknown[] {
  return [
    partId,
    versionId,
    position,
    part.id ? String(part.id) : null,
    toText(part.key),
    toText(part.file),
    toBigIntValue(part.size),
    toInt(part.duration),
    toText(part.container),
    toBool(part.has64bitOffsets),
    toBool(part.optimizedForStreaming),
    toText(part.audioProfile),
    toText(part.videoProfile),
    toText(part.hasThumbnail),
    toText(part.indexes),
    now,
  ];
}

function streamRow(s: MediaStream, mediaItemId: string | null, partId: string, now: Date): unknown[] {
  return [
    randomUUID(),
    mediaItemId,
    partId,
    toInt(s.streamType),
    toInt(s.index),
    s.id != null ? String(s.id) : null,
    toInt(s.streamIdentifier),
    toText(s.key),
    toText(s.codec),
    toText(s.profile),
    toFloat(s.level),
    toInt(s.bitrate),
    toBool(s.default) ?? false,
    toBool(s.selected),
    toText(s.title),
    toText(s.displayTitle),
    toText(s.extendedDisplayTitle),
    toText(s.language),
    toText(s.languageCode),
    toInt(s.width),
    toInt(s.height),
    toInt(s.codedWidth),
    toInt(s.codedHeight),
    toFloat(s.frameRate),
    toText(s.videoResolution),
    toText(s.scanType),
    toText(s.anamorphic),
    toInt(s.refFrames),
    toBool(s.hasScalingMatrix),
    toText(s.colorSpace),
    toText(s.colorTrc),
    toText(s.colorPrimaries),
    toText(s.colorRange),
    toText(s.chromaSubsampling),
    toText(s.chromaLocation),
    toInt(s.bitDepth),
    toText(s.pixelFormat),
    toText(s.videoRange),
    toText(s.videoRangeType),
    toBool(s.DOVIPresent),
    toBool(s.DOVIBLPresent),
    toBool(s.DOVIELPresent),
    toBool(s.DOVIRPUPresent),
    toInt(s.DOVIBLCompatID),
    toInt(s.DOVILevel),
    toInt(s.DOVIProfile),
    toText(s.DOVIVersion),
    toBool(s.HDR10PlusPresent),
    toInt(s.channels),
    toInt(s.samplingRate),
    toText(s.audioChannelLayout),
    toText(s.audioSpatialFormat),
    toBool(s.forced),
    toBool(s.canAutoSync),
    toText(s.headerCompression),
    now,
  ];
}

/**
 * The rows of every version, part and stream of one item. A stream with no
 * usable type is skipped (the column is required).
 */
export function buildVersionRows(
  item: MediaMetadataItem,
  mediaItemId: string,
  columnsOf: VersionColumnsOf,
  now: Date,
): VersionRows {
  const rows: VersionRows = { versions: [], parts: [], streams: [] };
  (item.Media ?? []).forEach((media, versionPosition) => {
    const versionId = randomUUID();
    rows.versions.push(versionRow(media, versionPosition, versionId, mediaItemId, columnsOf, item.duration, now));
    (media.Part ?? []).forEach((part, partPosition) => {
      const partId = randomUUID();
      rows.parts.push(partRow(part, partPosition, partId, versionId, now));
      const isItemPart = versionPosition === 0 && partPosition === 0;
      for (const stream of part.Stream ?? []) {
        const streamType = toInt(stream.streamType);
        if (streamType == null) continue;
        const owner = isItemPart && ITEM_STREAM_TYPES.has(streamType) ? mediaItemId : null;
        rows.streams.push(streamRow(stream, owner, partId, now));
      }
    });
  });
  return rows;
}

type RawClient = Pick<typeof prisma, "$executeRawUnsafe">;

/** The longest the rewrite of one batch may hold its transaction. */
const VERSION_WRITE_TIMEOUT_MS = 60_000;

async function insertRows(client: RawClient, table: string, columns: Column[], rows: unknown[][]): Promise<void> {
  if (rows.length === 0) return;
  const perStatement = Math.max(1, Math.floor(MAX_PARAMS_PER_STATEMENT / columns.length));
  const columnList = columns.map((c) => `"${c.name}"`).join(",");
  for (let start = 0; start < rows.length; start += perStatement) {
    const slice = rows.slice(start, start + perStatement);
    const params: unknown[] = [];
    const valueSets = slice.map((row, r) => {
      params.push(...row);
      const base = r * columns.length;
      return `(${columns.map((c, i) => `$${base + i + 1}${c.cast ?? ""}`).join(",")})`;
    });
    await client.$executeRawUnsafe(`INSERT INTO "${table}" (${columnList}) VALUES ${valueSets.join(",")}`, ...params);
  }
}

/**
 * Rewrites the versions, parts and streams of the given items. Only an item
 * read in full (`hasStreamDetail`) is rewritten: one stored from a listing
 * without streams keeps what was stored, as its streams always have.
 *
 * Returns the ids of the items it rewrote.
 */
export async function writeMediaVersions(
  entries: Array<{ mediaItemId: string; item: MediaMetadataItem }>,
  columnsOf: VersionColumnsOf,
  now: Date,
): Promise<string[]> {
  const rewritten: string[] = [];
  const all: VersionRows = { versions: [], parts: [], streams: [] };
  for (const { mediaItemId, item } of entries) {
    if (!hasStreamDetail(item)) continue;
    rewritten.push(mediaItemId);
    const rows = buildVersionRows(item, mediaItemId, columnsOf, now);
    all.versions.push(...rows.versions);
    all.parts.push(...rows.parts);
    all.streams.push(...rows.streams);
  }
  if (rewritten.length === 0) return rewritten;

  // One transaction: a reader never sees an item between its old streams and
  // its new ones.
  await prisma.$transaction(
    async (tx) => {
      // Two writers of one item (an incremental sync and the post-delete
      // re-check) would each delete the other's uncommitted rows unseen and
      // then collide on (mediaItemId, position): they take the items' rows in
      // id order, so the second waits for the first and replaces its rows.
      await tx.$executeRawUnsafe(
        `SELECT 1 FROM "MediaItem" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR UPDATE`,
        rewritten,
      );
      // Streams stored before parts were (no `mediaPartId`) go by the item;
      // the rest go with their version (cascade through the part).
      await tx.$executeRawUnsafe(`DELETE FROM "MediaStream" WHERE "mediaItemId" = ANY($1::text[])`, rewritten);
      await tx.$executeRawUnsafe(`DELETE FROM "MediaVersion" WHERE "mediaItemId" = ANY($1::text[])`, rewritten);
      await insertRows(tx, "MediaVersion", VERSION_COLUMNS, all.versions);
      await insertRows(tx, "MediaPart", PART_COLUMNS, all.parts);
      await insertRows(tx, "MediaStream", STREAM_COLUMNS, all.streams);
    },
    { timeout: VERSION_WRITE_TIMEOUT_MS, maxWait: VERSION_WRITE_TIMEOUT_MS },
  );
  return rewritten;
}

/**
 * Whether a backup's media rows were taken before versions were stored: it
 * holds items but no `mediaVersion` table. Restored, those items would keep
 * their old `serverUpdatedAt` and a full sync would never read them again.
 */
export function backupPredatesMediaVersions(data: Record<string, unknown[] | undefined>): boolean {
  return (data.mediaItem?.length ?? 0) > 0 && data.mediaVersion === undefined;
}

/**
 * Clears every item's `serverUpdatedAt` so the next full sync reads each one
 * in full and stores its versions and metadata — what migration
 * `0039_media_versions` did on upgrade. Returns the rows queued.
 */
export function requeueMediaVersions(client: RawClient): Promise<number> {
  return client.$executeRawUnsafe(`UPDATE "MediaItem" SET "serverUpdatedAt" = NULL WHERE "serverUpdatedAt" IS NOT NULL`);
}
