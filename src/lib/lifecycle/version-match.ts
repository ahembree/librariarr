import { prisma } from "@/lib/db";
import { inChunks } from "@/lib/conditions/in-chunks";
import { judgesMoviesPerVersion } from "@/lib/conditions/version-fields";
import type { ArrMetadata } from "@/lib/rules/lifecycle-engine";
import { baseOf, joinPath, parentOf, pathKey, type RootResolver } from "@/lib/lifecycle/path-mapping";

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
 * version that lies in the instance's movie folder, translated into the
 * media server's path through the instance's root folder mapping
 * (`path-mapping.ts`, `pickVersionInFolder`): the version's stored
 * `itemColumns` and its first file's streams stand in for the item's. The
 * folder, not the file, decides, so a file a tool has rewritten (another
 * size, name or extension) is still found.
 *
 * - One version: the item's own values, as before.
 * - Several, and the instance has no record or no file for the movie, its
 *   root folder has no mapping on the item's server, no version lies in the
 *   translated folder, or more than one does and the file name does not
 *   settle it: the movie is not matched. Which version the rule set acts on
 *   cannot be told, and its first version may be another instance's file, so
 *   it is never judged on that one instead.
 */

/** A version as the matching reads it. */
export interface MatchableVersion {
  position: number;
  /** `MediaVersion.itemColumns`: the item columns this version describes. */
  itemColumns: Record<string, unknown> | null;
  /** Every file of the version (its parts'), in order. */
  files: string[];
  /** The video, audio and subtitle streams of its first file. */
  streams: Array<Record<string, unknown>>;
}

/** Why a movie with several versions could not be placed. */
export type UnresolvedReason = "no-file" | "no-mapping" | "no-version" | "ambiguous";

export type VersionChoice =
  | { kind: "own" }
  | { kind: "version"; version: MatchableVersion }
  | { kind: "unresolved"; reason: UnresolvedReason; radarrRoot?: string };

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
        files: v.parts.flatMap((p) => (p.file ? [p.file] : [])),
        streams: (firstPart?.streams ?? []) as unknown as Array<Record<string, unknown>>,
      });
      result.set(v.mediaItemId, list);
    }
  }
  return result;
}

/**
 * The version lying in `serverFolder` (the instance's movie folder in the
 * media server's path), or null when none does or it cannot be told which.
 * Paths compare with separators and case aside. Two versions in that one
 * folder are told apart by the instance's file name alone.
 */
export function pickVersionInFolder(
  versions: readonly MatchableVersion[],
  serverFolder: string,
  arrFileName: string | null,
): MatchableVersion | null {
  const folder = pathKey(serverFolder);
  const inFolder = versions.filter((version) => version.files.some((file) => pathKey(parentOf(file)) === folder));
  if (inFolder.length === 1) return inFolder[0];
  if (inFolder.length > 1 && arrFileName) {
    const name = arrFileName.toLowerCase();
    const named = inFolder.filter((version) => version.files.some((file) => baseOf(file).toLowerCase() === name));
    if (named.length === 1) return named[0];
  }
  return null;
}

/**
 * Which version a movie on server `serverId` is judged on for the instance
 * whose record is `arrMeta`, its root folders placed by `resolveRoot` (see the
 * file comment).
 */
export function chooseVersion(
  versions: readonly MatchableVersion[] | undefined,
  arrMeta: ArrMetadata | undefined,
  serverId: string | null | undefined,
  resolveRoot: RootResolver,
): VersionChoice {
  if (!versions || versions.length < 2) return { kind: "own" };
  // No record or no file on the instance: none of the versions is known to be
  // its own, and the first may be another instance's.
  if (!arrMeta?.filePath || !arrMeta.path) return { kind: "unresolved", reason: "no-file" };
  const radarrRoot = parentOf(arrMeta.path);
  const serverRoot = serverId ? resolveRoot(serverId, radarrRoot) : null;
  if (!serverRoot) return { kind: "unresolved", reason: "no-mapping", radarrRoot };
  const serverFolder = joinPath(serverRoot, baseOf(arrMeta.path));
  const version = pickVersionInFolder(versions, serverFolder, baseOf(arrMeta.filePath));
  if (!version) {
    const anyInFolder = versions.some((v) => v.files.some((file) => pathKey(parentOf(file)) === pathKey(serverFolder)));
    return { kind: "unresolved", reason: anyInFolder ? "ambiguous" : "no-version", radarrRoot };
  }
  return version.position === 0 ? { kind: "own" } : { kind: "version", version };
}

/** One line naming why movies were left unmatched, for the engine's warning. */
export function describeUnresolved(choices: ReadonlyArray<Extract<VersionChoice, { kind: "unresolved" }>>): string {
  const counts = new Map<string, number>();
  for (const choice of choices) {
    const label =
      choice.reason === "no-file"
        ? "the instance has no file for them"
        : choice.reason === "no-mapping"
          ? `no path mapping for Radarr root folder ${choice.radarrRoot} on their server`
          : choice.reason === "no-version"
            ? `no version lies in the instance's movie folder (root folder ${choice.radarrRoot})`
            : `several versions lie in the instance's movie folder and the file name does not tell which (root folder ${choice.radarrRoot})`;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts].map(([label, n]) => `${n}: ${label}`).join("; ");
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
  // Which version it was judged on: kept in the stored match (`itemData`), so
  // whatever reads the match later — the freed bytes, the pending estimate,
  // the Pending page — reads that version's values, not the item's first's.
  projected[MATCHED_VERSION_KEY] = version.position;
  return projected as T;
}

/** The key a judged record and its stored match carry the version under. */
export const MATCHED_VERSION_KEY = "matchedVersion";

/** The version a stored match (`RuleMatch.itemData`) was judged on, when not the item's first. */
export function matchedVersionOf(itemData: unknown): number | null {
  if (!itemData || typeof itemData !== "object") return null;
  const value = (itemData as Record<string, unknown>)[MATCHED_VERSION_KEY];
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

const pairKey = (ruleSetId: string, mediaItemId: string) => `${ruleSetId}\u0000${mediaItemId}`;

/**
 * The item columns (`MediaVersion.itemColumns`, as they are now) of the
 * version each stored match was judged on, for the matches of these
 * (rule set, item) pairs judged on another version than the item's first.
 * Look one up with `matchedVersionColumnsFor`.
 */
export async function loadMatchedVersionColumns(
  pairs: ReadonlyArray<{ ruleSetId: string | null; mediaItemId: string | null }>,
): Promise<Map<string, Record<string, unknown>>> {
  const wanted = pairs.filter((p): p is { ruleSetId: string; mediaItemId: string } => !!p.ruleSetId && !!p.mediaItemId);
  const result = new Map<string, Record<string, unknown>>();
  if (wanted.length === 0) return result;
  const keys = new Set(wanted.map((p) => pairKey(p.ruleSetId, p.mediaItemId)));
  const rows = await prisma.$queryRawUnsafe<Array<{ ruleSetId: string; mediaItemId: string; itemColumns: unknown }>>(
    `SELECT rm."ruleSetId", rm."mediaItemId", v."itemColumns"
       FROM "RuleMatch" rm
       JOIN "MediaVersion" v
         ON v."mediaItemId" = rm."mediaItemId"
        AND jsonb_typeof(rm."itemData"->'${MATCHED_VERSION_KEY}') = 'number'
        AND v."position" = (rm."itemData"->>'${MATCHED_VERSION_KEY}')::numeric
      WHERE rm."ruleSetId" = ANY($1::text[])
        AND rm."mediaItemId" = ANY($2::text[])
        AND v."itemColumns" IS NOT NULL`,
    [...new Set(wanted.map((p) => p.ruleSetId))],
    [...new Set(wanted.map((p) => p.mediaItemId))],
  );
  for (const row of rows) {
    const key = pairKey(row.ruleSetId, row.mediaItemId);
    if (keys.has(key) && row.itemColumns && typeof row.itemColumns === "object") {
      result.set(key, row.itemColumns as Record<string, unknown>);
    }
  }
  return result;
}

/** One pair's columns from `loadMatchedVersionColumns`. */
export function matchedVersionColumnsFor(
  columns: ReadonlyMap<string, Record<string, unknown>>,
  ruleSetId: string | null,
  mediaItemId: string | null,
): Record<string, unknown> | undefined {
  return ruleSetId && mediaItemId ? columns.get(pairKey(ruleSetId, mediaItemId)) : undefined;
}

/** A version's stored file size (`itemColumns.fileSize`, bytes as a string), or null. */
export function versionFileSize(columns: Record<string, unknown> | undefined): bigint | null {
  const value = columns?.fileSize;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  return BigInt(value);
}

/**
 * The file size the action of one stored match frees when it is a movie's
 * own file: the version it was judged on, null when it was judged on the
 * item's first (the caller then counts the item's own size).
 */
export async function matchedVersionFileSize(ruleSetId: string | null, mediaItemId: string | null): Promise<bigint | null> {
  const columns = await loadMatchedVersionColumns([{ ruleSetId, mediaItemId }]);
  return versionFileSize(matchedVersionColumnsFor(columns, ruleSetId, mediaItemId));
}
