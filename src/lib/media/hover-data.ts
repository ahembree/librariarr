/**
 * What every `MediaHoverPopover` is given, built one way per kind of row.
 *
 * The style guide's rule — every popover passes the same universal field set,
 * and a table and a card view of one page pass identical fields — holds
 * because these helpers are the one mapping per row shape. Hand-written
 * `data={{ … }}` objects drift (a grouped music row in the Query results
 * saying "episodes"). Client-safe.
 */

import { mediaRecordUrl } from "@/lib/media/detail-prefetch";
import { formatSeasonLabel } from "@/lib/media/display-title";
import type { VersionSummary } from "@/lib/media/versions";

export interface MediaHoverData {
  title: string;
  year?: number | null;
  summary?: string | null;
  contentRating?: string | null;
  rating?: number | null;
  ratingImage?: string | null;
  audienceRating?: number | null;
  audienceRatingImage?: string | null;
  /** Plex's per-provider scores — one item's own, never a group's. */
  imdbRating?: number | null;
  tmdbRating?: number | null;
  rtCriticRating?: number | null;
  rtAudienceRating?: number | null;
  duration?: number | null;
  resolution?: string | null;
  dynamicRange?: string | null;
  audioProfile?: string | null;
  /** A track's codec (music-only, like `audioCodecCounts` for a group). */
  audioCodec?: string | null;
  fileSize?: string | null;
  /** One item's versions (`src/lib/media/versions.ts`), never a group's. */
  edition?: string | null;
  versionCount?: number | null;
  versions?: readonly Partial<VersionSummary>[] | null;
  genres?: string[] | null;
  studio?: string | null;
  playCount?: number;
  lastPlayedAt?: string | null;
  addedAt?: string | null;
  seasonCount?: number;
  episodeCount?: number;
  albumCount?: number;
  trackCount?: number;
  audioCodecCounts?: Record<string, number> | null;
  qualityCounts?: Record<string, number> | null;
  servers?: Array<{ serverId: string; serverName: string; serverType: string }>;
}

type Servers = MediaHoverData["servers"];

/** The metadata every row shape carries under the same names. */
interface SharedMetadata {
  year?: number | null;
  summary?: string | null;
  contentRating?: string | null;
  rating?: number | null;
  ratingImage?: string | null;
  audienceRating?: number | null;
  audienceRatingImage?: string | null;
  imdbRating?: number | null;
  tmdbRating?: number | null;
  rtCriticRating?: number | null;
  rtAudienceRating?: number | null;
  genres?: string[] | null;
  studio?: string | null;
  addedAt?: string | null;
  servers?: Servers;
}

/**
 * A group's popover (a show, season, artist or album) never shows per-provider
 * scores: its record is one member's, whose scores are that member's, not the
 * group's — as the show page leaves them out.
 */
const NO_PROVIDER_RATINGS = {
  imdbRating: undefined,
  tmdbRating: undefined,
  rtCriticRating: undefined,
  rtAudienceRating: undefined,
} as const;

function sharedMetadata(row: SharedMetadata): MediaHoverData {
  return {
    title: "",
    year: row.year,
    summary: row.summary,
    contentRating: row.contentRating,
    rating: row.rating,
    ratingImage: row.ratingImage,
    audienceRating: row.audienceRating,
    audienceRatingImage: row.audienceRatingImage,
    imdbRating: row.imdbRating,
    tmdbRating: row.tmdbRating,
    rtCriticRating: row.rtCriticRating,
    rtAudienceRating: row.rtAudienceRating,
    genres: row.genres,
    studio: row.studio,
    addedAt: row.addedAt,
    servers: row.servers,
  };
}

/**
 * The popover's `summaryUrl` for a row whose list left the summary out: the
 * item's record, the URL the detail views fetch — so the record the popover
 * fetched (through `detailPrefetch.peek`) is still there for the click.
 */
export function hoverSummaryUrl(mediaItemId: string): string {
  return mediaRecordUrl(mediaItemId);
}

/** A row standing for one item — a film, an episode, a track — or a Query row that may be grouped. */
export interface HoverItemRow extends SharedMetadata {
  title: string;
  type?: string | null;
  duration?: number | null;
  resolution?: string | null;
  dynamicRange?: string | null;
  audioProfile?: string | null;
  audioCodec?: string | null;
  fileSize?: string | null;
  edition?: string | null;
  versionCount?: number | null;
  versions?: readonly Partial<VersionSummary>[] | null;
  playCount?: number | null;
  lastPlayedAt?: string | null;
  /** Set when the row stands for a group (a show's or an artist's members). */
  matchedEpisodes?: number | null;
  seasonCount?: number | null;
}

/**
 * A flat list or Query row. `title` overrides the row's own (an episode is
 * named "<Show> SxxExx", never by its episode title). A grouped row passes its
 * counts — seasons and episodes for a show, tracks for an artist — never its
 * representative member's own file details; only a track passes its codec.
 */
export function hoverDataFromListItem(row: HoverItemRow, options: { title?: string } = {}): MediaHoverData {
  const grouped = row.matchedEpisodes != null;
  const music = row.type === "MUSIC";
  return {
    ...sharedMetadata(row),
    ...(grouped ? NO_PROVIDER_RATINGS : {}),
    title: options.title ?? row.title,
    duration: grouped ? undefined : row.duration,
    resolution: grouped ? undefined : row.resolution,
    dynamicRange: grouped ? undefined : row.dynamicRange,
    audioProfile: grouped ? undefined : row.audioProfile,
    edition: grouped ? undefined : row.edition,
    versionCount: grouped ? undefined : row.versionCount,
    versions: grouped ? undefined : row.versions,
    audioCodec: music && !grouped ? row.audioCodec : undefined,
    seasonCount: grouped && !music ? row.seasonCount ?? undefined : undefined,
    episodeCount: grouped && !music ? row.matchedEpisodes ?? undefined : undefined,
    trackCount: grouped && music ? row.matchedEpisodes ?? undefined : undefined,
    fileSize: row.fileSize,
    playCount: row.playCount ?? undefined,
    lastPlayedAt: row.lastPlayedAt,
  };
}

/** The aggregate figures the grouped listings (shows, seasons, artists, albums) return. */
interface GroupFigures extends SharedMetadata {
  totalSize?: string | null;
  /** Not every listing sums plays; absent, the popover shows none. */
  totalPlayCount?: number | null;
  lastPlayed?: string | null;
}

export interface SeriesGroupRow extends GroupFigures {
  parentTitle: string;
  seasonCount?: number;
  episodeCount?: number;
  qualityCounts?: Record<string, number> | null;
}

/** A show (`/api/media/series/grouped`). */
export function hoverDataFromSeriesGroup(row: SeriesGroupRow, options: { title?: string } = {}): MediaHoverData {
  return {
    ...sharedMetadata(row),
    ...NO_PROVIDER_RATINGS,
    title: options.title ?? row.parentTitle,
    seasonCount: row.seasonCount,
    episodeCount: row.episodeCount,
    qualityCounts: row.qualityCounts,
    fileSize: row.totalSize,
    playCount: row.totalPlayCount ?? undefined,
    lastPlayedAt: row.lastPlayed,
  };
}

export interface SeasonRow extends Omit<SeriesGroupRow, "seasonCount"> {
  seasonNumber: number;
}

/** "The Show — Season 2", "The Show — Specials". */
export function seasonHoverTitle(parentTitle: string, seasonNumber: number): string {
  return `${parentTitle} — ${formatSeasonLabel(seasonNumber)}`;
}

/** A season (`/api/media/series/all-seasons`, a show's seasons). */
export function hoverDataFromSeason(row: SeasonRow): MediaHoverData {
  return hoverDataFromSeriesGroup(
    { ...row, seasonCount: undefined },
    { title: seasonHoverTitle(row.parentTitle, row.seasonNumber) },
  );
}

export interface ArtistGroupRow extends GroupFigures {
  parentTitle: string;
  albumCount?: number;
  trackCount?: number;
  audioCodecCounts?: Record<string, number> | null;
}

/** An artist (`/api/media/music/grouped`). */
export function hoverDataFromArtistGroup(row: ArtistGroupRow): MediaHoverData {
  return {
    ...sharedMetadata(row),
    ...NO_PROVIDER_RATINGS,
    title: row.parentTitle,
    albumCount: row.albumCount,
    trackCount: row.trackCount,
    audioCodecCounts: row.audioCodecCounts,
    fileSize: row.totalSize,
    playCount: row.totalPlayCount ?? undefined,
    lastPlayedAt: row.lastPlayed,
  };
}

export interface AlbumRow extends GroupFigures {
  albumTitle: string;
  trackCount?: number;
  audioCodecCounts?: Record<string, number> | null;
}

/** An album (`/api/media/music/albums/all`, an artist's albums). */
export function hoverDataFromAlbum(row: AlbumRow): MediaHoverData {
  return {
    ...sharedMetadata(row),
    ...NO_PROVIDER_RATINGS,
    title: row.albumTitle,
    trackCount: row.trackCount,
    audioCodecCounts: row.audioCodecCounts,
    fileSize: row.totalSize,
    playCount: row.totalPlayCount ?? undefined,
    lastPlayedAt: row.lastPlayed,
  };
}

/**
 * Hover data straight from a `/api/media/[id]` record. The record carries an
 * audio codec for every item, but only a track shows it as its chip — a film
 * keeps its resolution, dynamic range and audio profile.
 */
export function hoverDataFromRecord(record: MediaHoverData & { type?: string | null }): MediaHoverData {
  return record.type === "MUSIC" ? record : { ...record, audioCodec: undefined };
}
