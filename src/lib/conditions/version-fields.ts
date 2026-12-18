import { isStreamQueryField } from "@/lib/conditions/stream-query";

/**
 * Condition fields whose value belongs to one version of an item: its file's
 * video, audio and container properties, its size and length, and its
 * streams. A movie with several versions has one value of each per version;
 * a rule set bound to a Radarr instance judges them on the version whose file
 * that instance holds (`src/lib/lifecycle/version-match.ts`). Every other
 * field (title, play state, ratings, Arr, Seerr…) belongs to the item and is
 * the same whichever version is read.
 *
 * Client-safe.
 */
export const VERSION_FIELDS: ReadonlySet<string> = new Set([
  // Video
  "resolution",
  "videoCodec",
  "videoProfile",
  "dynamicRange",
  "videoBitDepth",
  "videoBitrate",
  "videoFrameRate",
  "aspectRatio",
  "scanType",
  // Audio
  "audioCodec",
  "audioProfile",
  "audioChannels",
  "audioSamplingRate",
  "audioBitrate",
  // File
  "fileSize",
  "container",
  "duration",
  // Streams
  "audioLanguage",
  "subtitleLanguage",
  "streamAudioCodec",
  "audioStreamCount",
  "subtitleStreamCount",
]);

export function isVersionField(field: string): boolean {
  return VERSION_FIELDS.has(field) || isStreamQueryField(field);
}

/**
 * Whether a rule set of this type judges its movies per version, given an
 * instance: a MOVIE rule set reading a version's values. Its matches then
 * depend on the instance it is bound to, as they do with Arr criteria.
 */
export function judgesMoviesPerVersion(type: string, rules: unknown): boolean {
  return type === "MOVIE" && readsVersionValues(rules);
}

/**
 * Whether any enabled criterion reads a version's value, at any depth, in
 * either rule shape (groups or a legacy flat list). A stream query group
 * always does.
 */
export function readsVersionValues(rules: unknown): boolean {
  const walk = (items: unknown): boolean => {
    if (!Array.isArray(items)) return false;
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if (obj.enabled === false) continue;
      if (Array.isArray(obj.rules)) {
        if (obj.streamQuery) return true;
        if (walk(obj.rules) || walk(obj.groups)) return true;
      } else if (typeof obj.field === "string" && isVersionField(obj.field)) {
        return true;
      }
    }
    return false;
  };
  return walk(rules);
}
