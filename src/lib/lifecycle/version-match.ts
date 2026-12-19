import { prisma } from "@/lib/db";
import { inChunks } from "@/lib/conditions/in-chunks";
import { judgesMoviesPerVersion } from "@/lib/conditions/version-fields";
import type { ArrMetadata } from "@/lib/rules/lifecycle-engine";

/**
 * Judging a movie with several versions on the version its rule set's Radarr
 * instance holds.
 *
 * A media-server item can hold several versions (a 4K and a 1080p copy), and
 * each can sit on a different Radarr instance. The item's own columns and
 * streams describe its first version only, so a rule set bound to the 1080p
 * instance reading "Resolution is 4K" would match on the 4K copy's values and
 * then act on the 1080p file. Instead, when the rule set's criteria read a
 * version's values (`readsVersionValues`), each such movie is judged on the
 * version whose file is the instance's movie file, matched by path and size
 * (`pickVersionForFile`): the version's stored `itemColumns` and its first
 * file's streams stand in for the item's.
 *
 * - One version: the item's own values, as before.
 * - Several, and the instance has no record or no file for the movie, its
 *   file is none of the versions', or more than one could be it: the movie is
 *   not matched. Which version the rule set acts on cannot be told, and its
 *   first version may be another instance's file, so it is never judged on
 *   that one instead.
 */

/** A version as the matching reads it. */
export interface MatchableVersion {
  position: number;
  /** `MediaVersion.itemColumns`: the item columns this version describes. */
  itemColumns: Record<string, unknown> | null;
  /** Every file of the version (its parts'), in order, with its size in bytes when known. */
  files: Array<{ path: string; size: number | null }>;
  /** The video, audio and subtitle streams of its first file. */
  streams: Array<Record<string, unknown>>;
}

export type VersionChoice =
  | { kind: "own" }
  | { kind: "version"; version: MatchableVersion }
  | { kind: "unresolved" };

/**
 * The item columns a version may replace: what `mediaColumnsOf` (sync-server)
 * derives from one version. Nothing else of the item is ever replaced, and
 * nothing the record was read without is added.
 */
export const VERSION_ITEM_COLUMNS = [
  "resolution", "videoWidth", "videoHeight", "videoCodec", "videoProfile", "videoFrameRate",
  "videoBitDepth", "videoBitrate", "videoColorPrimaries", "videoColorRange", "videoChromaSubsampling",
  "aspectRatio", "scanType", "audioCodec", "audioChannels", "audioProfile", "audioBitrate",
  "audioSamplingRate", "container", "dynamicRange", "optimizedForStreaming", "fileSize", "filePath",
  "duration", "videoRangeType",
] as const;

/** Version, part and stream type ids the item's own streams are drawn from. */
const ITEM_STREAM_TYPES = [1, 2, 3];

/**
 * Whether a rule set's movies are judged per version: a MOVIE rule set bound
 * to a Radarr instance whose enabled criteria read a version's values.
 */
export function versionMatchingApplies(type: string, rules: unknown, arrInstanceId: string | null | undefined): boolean {
  return !!arrInstanceId && judgesMoviesPerVersion(type, rules);
}

/** Whether any movie on these servers holds more than one version. */
export async function hasMultiVersionItems(serverIds: readonly string[]): Promise<boolean> {
  if (serverIds.length === 0) return false;
  const rows = await prisma.$queryRawUnsafe<unknown[]>(
    `SELECT 1
       FROM "MediaVersion" v
       JOIN "MediaItem" mi ON mi."id" = v."mediaItemId"
       JOIN "Library" l ON l."id" = mi."libraryId"
      WHERE v."position" > 0
        AND mi."type" = 'MOVIE'
        AND l."mediaServerId" = ANY($1::text[])
      LIMIT 1`,
    [...serverIds],
  );
  return rows.length > 0;
}

/**
 * `versionMatchingApplies`, and the servers hold a movie with several
 * versions: whether evaluating the rule set needs the instance's movie files.
 */
export async function versionMatchingNeeded(
  type: string,
  rules: unknown,
  arrInstanceId: string | null | undefined,
  serverIds: readonly string[],
): Promise<boolean> {
  return versionMatchingApplies(type, rules, arrInstanceId) && hasMultiVersionItems(serverIds);
}

/**
 * The versions of every item among `itemIds` that holds more than one; an
 * item with one version (or none stored) is absent.
 */
export async function loadMatchableVersions(itemIds: readonly string[]): Promise<Map<string, MatchableVersion[]>> {
  const result = new Map<string, MatchableVersion[]>();
  if (itemIds.length === 0) return result;
  const multi: string[] = [];
  for (const chunk of inChunks(itemIds)) {
    const rows = await prisma.$queryRawUnsafe<Array<{ mediaItemId: string }>>(
      `SELECT DISTINCT "mediaItemId" FROM "MediaVersion" WHERE "position" > 0 AND "mediaItemId" = ANY($1::text[])`,
      chunk,
    );
    for (const row of rows) multi.push(row.mediaItemId);
  }
  for (const chunk of inChunks(multi)) {
    const versions = await prisma.mediaVersion.findMany({
      where: { mediaItemId: { in: chunk } },
      orderBy: [{ mediaItemId: "asc" }, { position: "asc" }],
      select: {
        mediaItemId: true,
        position: true,
        itemColumns: true,
        parts: {
          orderBy: { position: "asc" },
          select: {
            position: true,
            file: true,
            size: true,
            streams: { where: { streamType: { in: ITEM_STREAM_TYPES } } },
          },
        },
      },
    });
    for (const v of versions) {
      const list = result.get(v.mediaItemId) ?? [];
      const firstPart = v.parts.find((p) => p.position === 0);
      list.push({
        position: v.position,
        itemColumns: v.itemColumns && typeof v.itemColumns === "object" && !Array.isArray(v.itemColumns)
          ? (v.itemColumns as Record<string, unknown>)
          : null,
        files: v.parts.flatMap((p) => (p.file ? [{ path: p.file, size: p.size != null ? Number(p.size) : null }] : [])),
        streams: (firstPart?.streams ?? []) as unknown as Array<Record<string, unknown>>,
      });
      result.set(v.mediaItemId, list);
    }
  }
  return result;
}

/** A path's segments, separators and case aside. */
function segmentsOf(path: string): string[] {
  return path.replace(/\\/g, "/").split("/").filter(Boolean).map((s) => s.toLowerCase());
}

/** How many trailing segments two paths share. */
function sharedTail(a: string[], b: string[]): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

/**
 * The version whose file is the instance's movie file, or null when none is
 * or it cannot be told which.
 *
 * The media server and Radarr usually see the library under different mount
 * points (`/data/movies/…` and `/movies/…`), and the folders above the movie's
 * own differ between them, so only the end of a path is compared: a version
 * is a candidate when one of its files has Radarr's file name and folder (the
 * file name alone when Radarr's path has no folder), separators and case
 * aside. How far the shared tail reaches beyond that decides nothing, since
 * those segments are the mount points.
 *
 * Radarr's file size (`arrFileSize`) then decides, where both sides know it:
 * a candidate's matching file must have that size, so two versions with the
 * same folder and file name under different roots are told apart, and a
 * candidate that only looks like the instance's file is refused. Without a
 * size, a single candidate is the version, and several are none.
 */
export function pickVersionForFile(
  versions: readonly MatchableVersion[],
  arrFilePath: string,
  arrFileSize?: number | null,
): MatchableVersion | null {
  const target = segmentsOf(arrFilePath);
  if (target.length === 0) return null;
  const required = Math.min(2, target.length);
  const knownSize = arrFileSize != null && arrFileSize > 0 ? arrFileSize : null;
  const candidates: MatchableVersion[] = [];
  for (const version of versions) {
    const matching = version.files.filter((file) => sharedTail(segmentsOf(file.path), target) >= required);
    if (matching.length === 0) continue;
    // A known size on both sides that differs: not the instance's file.
    if (knownSize != null && matching.every((file) => file.size != null && file.size !== knownSize)) continue;
    candidates.push(version);
  }
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1 && knownSize != null) {
    const sized = candidates.filter((version) =>
      version.files.some((file) => file.size === knownSize && sharedTail(segmentsOf(file.path), target) >= required),
    );
    if (sized.length === 1) return sized[0];
  }
  return null;
}

/**
 * Which version a movie is judged on for the instance whose record is
 * `arrMeta` (see the file comment).
 */
export function chooseVersion(versions: readonly MatchableVersion[] | undefined, arrMeta: ArrMetadata | undefined): VersionChoice {
  if (!versions || versions.length < 2) return { kind: "own" };
  // No record or no file on the instance: none of the versions is known to be
  // its own, and the first may be another instance's.
  const filePath = arrMeta?.filePath;
  if (!filePath) return { kind: "unresolved" };
  const version = pickVersionForFile(versions, filePath, arrMeta?.fileSize);
  if (!version) return { kind: "unresolved" };
  return version.position === 0 ? { kind: "own" } : { kind: "version", version };
}

/**
 * The record with the version's item columns and streams in place of the
 * item's own. A version stored without `itemColumns` (none is) keeps the
 * item's columns but still reads its own streams.
 */
export function projectOntoVersion<T extends object>(record: T, version: MatchableVersion): T {
  const projected: Record<string, unknown> = { ...(record as Record<string, unknown>) };
  if (version.itemColumns) {
    for (const column of VERSION_ITEM_COLUMNS) {
      // Only a column the record was read with: one the caller left out
      // (`UNREAD_ITEM_COLUMNS`) stays out.
      if (column in projected && column in version.itemColumns) projected[column] = version.itemColumns[column] ?? null;
    }
  }
  if ("streams" in projected) projected.streams = version.streams;
  return projected as T;
}
