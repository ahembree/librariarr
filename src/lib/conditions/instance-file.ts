/**
 * The file a rule set's criteria are judged on. An item's own per-file columns
 * and streams are its MAIN version's; a rule set acting through one Radarr or
 * Sonarr instance deletes the file THAT instance manages, which can be another
 * version of the item, or another item's altogether. Which one it is comes from
 * `loadInstanceVersions` (src/lib/lifecycle/instance-versions.ts); this is how
 * the engine reads it. Pure and client-safe.
 */
import { CONDITION_FIELDS } from "@/lib/conditions/fields";
import { anyEnabled } from "@/lib/conditions/helpers";
import { isStreamQueryField, isStreamQueryGroup } from "@/lib/conditions/stream-query";
import type { ConditionGroup } from "@/lib/conditions/types";

/**
 * Every criterion answered from a file. `versionCount` is not one: it counts
 * the item's files, and is the same whichever of them is judged.
 */
const FILE_FIELDS: ReadonlySet<string> = new Set(
  CONDITION_FIELDS
    .filter((f) => ["video", "audio", "streams", "file"].includes(f.section) && f.value !== "versionCount")
    .map((f) => f.value),
);

/** Whether a criterion reads the file: its quality, tracks, size, container, length or edition. */
export function isFileField(field: string): boolean {
  return FILE_FIELDS.has(field) || isStreamQueryField(field);
}

export function hasFileRules(groups: ConditionGroup[]): boolean {
  return anyEnabled(groups, (r) => isFileField(r.field), (g) => isStreamQueryGroup(g));
}

/** The item columns a file criterion reads, each one a column of `MediaItemVersion` too. */
export const VERSION_FILE_COLUMNS = [
  "edition", "resolution", "videoWidth", "videoHeight", "videoCodec", "videoProfile", "videoFrameRate",
  "videoBitDepth", "videoBitrate", "aspectRatio", "scanType", "dynamicRange", "audioCodec", "audioProfile",
  "audioChannels", "audioBitrate", "audioSamplingRate", "container", "fileSize", "duration",
] as const;

/** One version's values of those columns, and its tracks when the rules read them. */
export type VersionFile = Record<(typeof VERSION_FILE_COLUMNS)[number], unknown> & {
  streams?: unknown[] | null;
};

/**
 * Item id → the version to judge it on, for the items whose own columns are not
 * the instance's file. `null`: the instance's file is not this item's, or which
 * file it is cannot be told, so no file criterion may match it. An item left
 * out is judged on its own columns.
 */
export type InstanceVersions = ReadonlyMap<string, VersionFile | null>;

// Symbol keys, from the global registry so every bundle's copy of this module
// reads the same one: a spread keeps them, JSON drops them.
const FILE_UNKNOWN = Symbol.for("librariarr.conditions.fileUnknown");
const STREAMS_UNKNOWN = Symbol.for("librariarr.conditions.streamsUnknown");

/** Puts the judged version's values on `rows` (media item rows), in place. */
export function applyInstanceVersions(rows: readonly object[], versions: InstanceVersions | undefined): void {
  if (!versions || versions.size === 0) return;
  for (const row of rows as ReadonlyArray<Record<string | symbol, unknown>>) {
    const version = versions.get(row.id as string);
    if (version === undefined) continue;
    if (version === null) {
      row[FILE_UNKNOWN] = true;
      continue;
    }
    for (const column of VERSION_FILE_COLUMNS) row[column] = version[column];
    // A version whose tracks no sync has read: unknown, not "no tracks".
    if (version.streams) row.streams = version.streams;
    else row[STREAMS_UNKNOWN] = true;
  }
}

/**
 * What a group record (a show rolled up from its episodes) carries of its
 * members' flags: with one member's file unknown, so is the group's size.
 */
export function groupFileFlags(members: readonly object[]): object {
  const any = (key: symbol) => members.some((m) => (m as Record<symbol, unknown>)[key] === true);
  return { [FILE_UNKNOWN]: any(FILE_UNKNOWN), [STREAMS_UNKNOWN]: any(STREAMS_UNKNOWN) };
}

/**
 * Whether `record` cannot answer a file criterion. Such a criterion matches
 * nothing, and `negate` does not flip that: a negated "unknown" would match
 * every title whose file nobody could tell.
 */
export function isFileUnknown(record: object, reads: "file" | "streams"): boolean {
  const flags = record as Record<symbol, unknown>;
  return flags[FILE_UNKNOWN] === true || (reads === "streams" && flags[STREAMS_UNKNOWN] === true);
}
