import type { MediaMetadataItem, MediaTag } from "@/lib/media-server/types";
import { toBool, toInt, toText } from "./media-versions";

/**
 * The metadata of an item the sync stores beside its core columns: the
 * remaining artwork, Plex's item flags and child counts, its whole `Image`
 * and `Rating` arrays, and every tag as the server sent it (ids included).
 * Column names follow the item's: `seasonHero…` is its season's (`parent…`
 * on the server), `parent…` its show's or artist's (`grandparent…`).
 */
export interface ItemExtras {
  guid: string | null;
  subtype: string | null;
  bannerUrl: string | null;
  heroUrl: string | null;
  themeUrl: string | null;
  compositeUrl: string | null;
  seasonHeroUrl: string | null;
  parentArtUrl: string | null;
  parentHeroUrl: string | null;
  parentThemeUrl: string | null;
  primaryExtraKey: string | null;
  skipChildren: boolean | null;
  skipParent: boolean | null;
  leafCount: number | null;
  viewedLeafCount: number | null;
  childCount: number | null;
  /** JSON text, or null. */
  images: string | null;
  /** JSON text, or null. */
  ratings: string | null;
  /** JSON text, or null. */
  tagDetails: string | null;
}

/** The tag kinds kept whole in `tagDetails`, under these keys. */
const TAG_KINDS = {
  genres: "Genre",
  countries: "Country",
  labels: "Label",
  directors: "Director",
  writers: "Writer",
} as const satisfies Record<string, keyof MediaMetadataItem>;

function tagDetail(tag: MediaTag): Record<string, unknown> {
  const detail: Record<string, unknown> = { tag: tag.tag };
  if (tag.id != null) detail.id = tag.id;
  if (tag.tagKey != null) detail.tagKey = tag.tagKey;
  if (tag.filter != null) detail.filter = tag.filter;
  if (tag.thumb != null) detail.thumb = tag.thumb;
  if (tag.personId != null) detail.personId = tag.personId;
  return detail;
}

function jsonOrNull(value: unknown[] | Record<string, unknown> | undefined): string | null {
  if (!value) return null;
  if (Array.isArray(value) ? value.length === 0 : Object.keys(value).length === 0) return null;
  // jsonb refuses the `\u0000` escape a NUL in a server's text becomes.
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === "string" ? v.replace(/\u0000/g, "") : v));
}

export function buildItemExtras(item: MediaMetadataItem): ItemExtras {
  const tagDetails: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(TAG_KINDS)) {
    const tags = item[field] as MediaTag[] | undefined;
    if (tags && tags.length > 0) tagDetails[key] = tags.map(tagDetail);
  }
  return {
    guid: toText(item.guid),
    subtype: toText(item.subtype),
    bannerUrl: toText(item.banner),
    heroUrl: toText(item.hero),
    themeUrl: toText(item.theme),
    compositeUrl: toText(item.composite),
    seasonHeroUrl: toText(item.parentHero),
    parentArtUrl: toText(item.grandparentArt),
    parentHeroUrl: toText(item.grandparentHero),
    parentThemeUrl: toText(item.grandparentTheme),
    primaryExtraKey: toText(item.primaryExtraKey),
    skipChildren: toBool(item.skipChildren),
    skipParent: toBool(item.skipParent),
    leafCount: toInt(item.leafCount),
    viewedLeafCount: toInt(item.viewedLeafCount),
    childCount: toInt(item.childCount),
    images: jsonOrNull(item.Image),
    ratings: jsonOrNull(item.Rating),
    tagDetails: jsonOrNull(tagDetails),
  };
}

/** `MediaItem` columns written from `buildItemExtras`, in its field order. */
export const ITEM_EXTRA_COLUMNS = [
  "guid", "subtype", "bannerUrl", "heroUrl", "themeUrl", "compositeUrl",
  "seasonHeroUrl", "parentArtUrl", "parentHeroUrl", "parentThemeUrl",
  "primaryExtraKey", "skipChildren", "skipParent",
  "leafCount", "viewedLeafCount", "childCount",
  "images", "ratings", "tagDetails",
] as const satisfies ReadonlyArray<keyof ItemExtras>;

/** JSON columns among them (cast to jsonb in the upsert). */
export const ITEM_EXTRA_JSON_COLUMNS = ["images", "ratings", "tagDetails"] as const;
