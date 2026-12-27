import type { ItemCredit } from "@/lib/people/types";
import type { MediaVersion, VersionSummary } from "@/lib/media/versions";

export interface MediaItemWithRelations {
  id: string;
  libraryId: string;
  ratingKey: string;
  parentRatingKey: string | null;
  grandparentRatingKey: string | null;
  title: string;
  titleSort: string | null;
  year: number | null;
  type: string;
  summary: string | null;
  thumbUrl: string | null;
  artUrl: string | null;
  parentTitle: string | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
  // Content metadata
  contentRating: string | null;
  rating: number | null;
  ratingImage: string | null;
  audienceRating: number | null;
  audienceRatingImage: string | null;
  imdbRating: number | null;
  tmdbRating: number | null;
  rtCriticRating: number | null;
  rtAudienceRating: number | null;
  userRating: number | null;
  studio: string | null;
  tagline: string | null;
  originalTitle: string | null;
  originallyAvailableAt: string | null;
  viewOffset: number | null;
  // Tag arrays (JSON)
  genres: string[] | null;
  directors: string[] | null;
  writers: string[] | null;
  roles: Array<{ tag: string; role: string | null; thumb: string | null }> | null;
  countries: string[] | null;
  // Video metadata
  resolution: string | null;
  videoWidth: number | null;
  videoHeight: number | null;
  videoCodec: string | null;
  videoProfile: string | null;
  videoFrameRate: string | null;
  videoBitDepth: number | null;
  videoBitrate: number | null;
  videoColorPrimaries: string | null;
  videoColorRange: string | null;
  videoChromaSubsampling: string | null;
  aspectRatio: string | null;
  scanType: string | null;
  // Audio metadata
  audioCodec: string | null;
  audioChannels: number | null;
  audioProfile: string | null;
  audioBitrate: number | null;
  audioSamplingRate: number | null;
  // File metadata
  container: string | null;
  dynamicRange: string | null;
  optimizedForStreaming: boolean | null;
  fileSize: string | null; // BigInt serialized as string
  filePath: string | null;
  duration: number | null;
  // Versions (src/lib/media/versions.ts). The per-file fields above are the main version's.
  edition?: string | null;
  versionCount?: number | null;
  /** Every version together, BigInt as string; null for an item with one version. */
  totalFileSize?: string | null;
  /** A list row's versions when it has two or more, in no set order; empty otherwise. */
  versions?: VersionSummary[];
  // Series identity (see src/lib/media/series-key.ts) — set for SERIES rows,
  // null for movies/tracks. The stable key every series-level grouping uses.
  seriesKey?: string | null;
  // Playback
  playCount: number;
  lastPlayedAt: string | null;
  addedAt: string | null;
  createdAt: string;
  updatedAt: string;
  streams: {
    id: string;
    streamType: number;
    index: number | null;
    codec: string | null;
    profile: string | null;
    bitrate: number | null;
    isDefault: boolean;
    displayTitle: string | null;
    extendedDisplayTitle: string | null;
    language: string | null;
    languageCode: string | null;
    width: number | null;
    height: number | null;
    frameRate: number | null;
    scanType: string | null;
    colorPrimaries: string | null;
    colorRange: string | null;
    chromaSubsampling: string | null;
    bitDepth: number | null;
    videoRangeType: string | null;
    channels: number | null;
    samplingRate: number | null;
    audioChannelLayout: string | null;
    forced: boolean | null;
  }[];
  parentThumbUrl?: string | null;
  seasonThumbUrl?: string | null;
  matchedEpisodes?: number;
  library?: {
    title: string;
    mediaServer?: {
      id?: string;
      name: string;
      type?: string;
    };
  };
  servers?: Array<{
    serverId: string;
    serverName: string;
    serverType: string;
    mediaItemId?: string;
  }>;
  matchedBy?: string | null;
  /**
   * Who each name in the cast and crew is — on the full record
   * (`/api/media/[id]`) only, never on a list row.
   */
  credits?: ItemCredit[];
  /** Every version of the title, other copies' included — on the full record only. */
  allVersions?: MediaVersion[];
  /** An episode's show's own credits; null until a sync has stored the show. */
  seriesCast?: ItemCredit[] | null;
}

/**
 * A row as returned by the flat list endpoints (`/api/media/movies`,
 * `/api/media/series`, `/api/media/music`).
 *
 * Those endpoints deliberately omit `summary` — it is a paragraph of prose per
 * row that only the hover popover renders, so it is fetched for the single
 * hovered item via `MediaHoverPopover`'s `summaryUrl`. Typing list state with
 * this instead of `MediaItemWithRelations` makes reading a summary the endpoint
 * never sent a compile error rather than a silently blank popover.
 */
export type MediaListItem = Omit<MediaItemWithRelations, "summary">;
