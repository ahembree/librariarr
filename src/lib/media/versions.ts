import type { MediaInfo } from "@/lib/media-server/types";
import { dynamicRangeChipLabel, resolutionChipLabel, versionQualities } from "@/lib/media/quality-chips";

/**
 * Versions of one media item: a 1080p beside a 4K, an extended cut beside the
 * theatrical one. They reach the app two ways:
 *
 * - several files inside one server item (Plex `Media[]`, Jellyfin/Emby
 *   `MediaSources[]`), stored in `MediaItemVersion` when there are two or more;
 * - separate server items sharing a `dedupKey` (Plex editions, a 4K library of
 *   its own, a copy on another server), each a `MediaItem` row.
 *
 * An item's own per-file columns and its `MediaStream` rows always describe its
 * MAIN version (the first one the server lists): the rule engine reads those,
 * so a second version never changes what a rule judges.
 *
 * Pure and client-safe.
 */

/** Plex's `proxyType` of a version its Optimize feature made from another one. */
const PLEX_OPTIMIZED_PROXY_TYPE = 42;

/**
 * An item's versions, main one first. Plex's optimized copies are renditions
 * of a real version, not versions of the title, so they are left out — unless
 * nothing else is left.
 */
export function mediaVersions(media: readonly MediaInfo[] | null | undefined): MediaInfo[] {
  const all = [...(media ?? [])];
  const real = all.filter((m) => Number(m.proxyType) !== PLEX_OPTIMIZED_PROXY_TYPE);
  return real.length > 0 ? real : all;
}

/** Edition words release names carry, and the one label each is shown as. */
const EDITION_WORDS: ReadonlyArray<[RegExp, string]> = [
  [/\bdirector'?s[ .]cut\b/i, "Director's Cut"],
  [/\b(?:the[ .])?final[ .]cut\b/i, "Final Cut"],
  [/\bextended\b/i, "Extended"],
  [/\btheatrical\b/i, "Theatrical"],
  [/\bunrated\b/i, "Unrated"],
  [/\buncut\b/i, "Uncut"],
  [/\bultimate[ .](?:cut|edition)\b/i, "Ultimate Edition"],
  [/\bspecial[ .]edition\b/i, "Special Edition"],
  [/\bcollector'?s[ .]edition\b/i, "Collector's Edition"],
  [/\banniversary[ .]edition\b/i, "Anniversary Edition"],
  [/\bopen[ .]matte\b/i, "Open Matte"],
  [/\bcriterion\b/i, "Criterion"],
  [/\bimax\b/i, "IMAX"],
  [/\b(?:4k[ .])?remastered\b/i, "Remastered"],
];

const EDITION_TAG = /\{edition-([^{}]+)\}/i;
const YEAR_IN_BRACKETS = /[([](?:19|20)\d{2}[)\]]/;
const BARE_YEAR = /(?<![0-9])(?:19|20)\d{2}(?![0-9])/;

/** Longest edition kept: a tag is free text the app did not write. */
const MAX_EDITION_LENGTH = 100;

function cleanEdition(value: string | null | undefined): string | null {
  const text = value?.replace(/\s+/g, " ").trim().slice(0, MAX_EDITION_LENGTH).trim();
  return text ? text : null;
}

/**
 * The edition a file's path names: Plex's `{edition-…}` tag on the file or its
 * folder, else, for a movie, an edition word in the file name AFTER its year —
 * before it the words are the title ("The Extended Family (2010)"). A name
 * with no year is not read for words.
 */
export function editionFromPath(
  path: string | null | undefined,
  { words }: { words: boolean },
): string | null {
  if (!path) return null;
  const segments = path.split(/[\\/]/).filter(Boolean);
  const file = segments.at(-1) ?? "";
  const tag = EDITION_TAG.exec(file) ?? EDITION_TAG.exec(segments.at(-2) ?? "");
  if (tag) return cleanEdition(tag[1]);
  if (!words) return null;

  const year = YEAR_IN_BRACKETS.exec(file) ?? BARE_YEAR.exec(file);
  if (!year) return null;
  const rest = file.slice(year.index + year[0].length).replace(/_/g, " ");
  let first: { index: number; label: string } | null = null;
  for (const [pattern, label] of EDITION_WORDS) {
    const match = pattern.exec(rest);
    if (match && (!first || match.index < first.index)) first = { index: match.index, label };
  }
  return first?.label ?? null;
}

/**
 * The edition of one version. The server's own title (Plex `editionTitle`)
 * names the ITEM, so where the item holds several versions the file's own name
 * is asked first: a merged extended and theatrical cut share one title.
 */
export function editionOf(input: {
  editionTitle?: string | null;
  path?: string | null;
  isMovie: boolean;
  several: boolean;
}): string | null {
  const fromPath = editionFromPath(input.path, { words: input.isMovie });
  const fromServer = cleanEdition(input.editionTitle);
  return input.several ? (fromPath ?? fromServer) : (fromServer ?? fromPath);
}

/** What the chips of a card, table row or hover card read of each version. */
export interface VersionSummary {
  edition: string | null;
  resolution: string | null;
  dynamicRange: string | null;
  audioProfile: string | null;
  /** The server's order; 0 is the main version. */
  position: number;
}

/**
 * The Prisma `select` behind `VersionSummary`. Unordered on purpose: a whole
 * listing (`limit=0`) loads the relation for more items than one statement's
 * bind parameters, which Prisma splits only without an `orderBy`.
 * `versionQualities` (quality-chips.ts) puts them in order.
 */
export const VERSION_SUMMARY_SELECT = {
  select: { edition: true, resolution: true, dynamicRange: true, audioProfile: true, position: true },
} as const;

/** One version as `GET /api/media/[id]` lists it. */
export interface MediaVersion {
  id: string;
  /** The media item the version belongs to: another copy's when it is stored on its own. */
  mediaItemId: string;
  serverId: string;
  serverName: string;
  serverType: string;
  libraryTitle: string;
  /** The version the item's own columns, streams and rules read. */
  isMain: boolean;
  edition: string | null;
  name: string | null;
  resolution: string | null;
  videoWidth: number | null;
  videoHeight: number | null;
  videoCodec: string | null;
  videoProfile: string | null;
  videoBitDepth: number | null;
  videoBitrate: number | null;
  dynamicRange: string | null;
  audioCodec: string | null;
  audioProfile: string | null;
  audioChannels: number | null;
  container: string | null;
  /** Bytes, as a string (BigInt). */
  fileSize: string | null;
  filePath: string | null;
  duration: number | null;
}

/** A version's title: its edition, else its quality, else the server's name for it. */
export function versionTitle(
  version: Pick<MediaVersion, "edition" | "name" | "resolution" | "dynamicRange">,
): string {
  if (version.edition) return version.edition;
  const resolution = resolutionChipLabel(version.resolution);
  const range = dynamicRangeChipLabel(version.dynamicRange);
  const quality = [resolution, range && range.toUpperCase() !== "SDR" ? range : null].filter(Boolean).join(" ");
  return quality || version.name || "Version";
}

/**
 * The one line a card or hover card gives an item that is more than a plain
 * single file: how many versions it holds, and its editions. Null for an item
 * with neither.
 */
export function versionsLine(source: {
  edition?: string | null;
  versionCount?: number | null;
  versions?: readonly Partial<VersionSummary>[] | null;
}): string | null {
  const { editions } = versionQualities(source);
  const count = source.versionCount ?? 0;
  const parts = [count > 1 ? `${count} versions` : null, editions.join(", ") || null].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}
