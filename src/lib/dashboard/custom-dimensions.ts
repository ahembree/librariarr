import type { CustomCardConfig, CustomDimension } from "./card-registry";

type DimensionCategory =
  | "direct"
  | "value_map"
  | "json_unnest"
  | "numeric_bucket"
  | "stream_group"
  | "date_bucket"
  // A play's own value (`WatchHistory`): these count plays, not items.
  | "play"
  // The play's date (`WatchHistory.watchedAt`): a timeline of plays, or plays per month.
  | "play_date";

export interface DimensionMeta {
  id: CustomDimension;
  label: string;
  group: string;
  dbField: string;
  category: DimensionCategory;
  nullLabel: string;
  excludeTypes?: string[];
  bucketConfig?: { ranges: [number | null, number | null, string][] };
  /** For value_map: maps raw DB values to display labels (post-aggregation) */
  valueMapFn?: (raw: string | null) => string;
  /** For stream_group: the stream type filter (1=video, 2=audio, 3=subtitle) */
  streamType?: number;
  /** For stream_group: the stream column to group by */
  streamField?: string;
  /** For date_bucket: the granularity */
  dateBucketGranularity?: "month" | "year";
  /**
   * For play: the `WatchHistory` column (aliased `wh`) the value is read from,
   * bucketed by `bucketConfig` when it has one, a blank read as no value.
   * A fixed SQL fragment, never request input.
   */
  playColumn?: string;
  /** For play / play_date: the whole label expression over `wh`, NULL for no value (in place of `playColumn`). */
  playSql?: string;
}

export const DIMENSION_REGISTRY: DimensionMeta[] = [
  // Video
  {
    id: "resolution", label: "Resolution", group: "Video", dbField: "resolution", category: "value_map", nullLabel: "Unknown", excludeTypes: ["MUSIC"],
    valueMapFn: normalizeResolutionBin,
  },
  { id: "videoCodec", label: "Video Codec", group: "Video", dbField: "videoCodec", category: "direct", nullLabel: "Unknown", excludeTypes: ["MUSIC"] },
  { id: "dynamicRange", label: "Dynamic Range", group: "Video", dbField: "dynamicRange", category: "direct", nullLabel: "Unknown", excludeTypes: ["MUSIC"] },
  { id: "videoProfile", label: "Video Profile", group: "Video", dbField: "videoProfile", category: "direct", nullLabel: "Unknown", excludeTypes: ["MUSIC"] },
  { id: "videoFrameRate", label: "Frame Rate", group: "Video", dbField: "videoFrameRate", category: "direct", nullLabel: "Unknown", excludeTypes: ["MUSIC"] },
  { id: "videoBitDepth", label: "Bit Depth", group: "Video", dbField: "videoBitDepth", category: "direct", nullLabel: "Unknown", excludeTypes: ["MUSIC"] },
  { id: "scanType", label: "Scan Type", group: "Video", dbField: "scanType", category: "direct", nullLabel: "Unknown", excludeTypes: ["MUSIC"] },
  { id: "aspectRatio", label: "Aspect Ratio", group: "Video", dbField: "aspectRatio", category: "direct", nullLabel: "Unknown", excludeTypes: ["MUSIC"] },
  {
    id: "videoBitrate", label: "Video Bitrate", group: "Video", dbField: "videoBitrate", category: "numeric_bucket", nullLabel: "Unknown", excludeTypes: ["MUSIC"],
    bucketConfig: {
      ranges: [
        [null, 2_000, "< 2 Mbps"],
        [2_000, 5_000, "2–5 Mbps"],
        [5_000, 10_000, "5–10 Mbps"],
        [10_000, 20_000, "10–20 Mbps"],
        [20_000, 40_000, "20–40 Mbps"],
        [40_000, null, "40+ Mbps"],
      ],
    },
  },
  // Audio
  { id: "audioCodec", label: "Audio Codec", group: "Audio", dbField: "audioCodec", category: "direct", nullLabel: "Unknown" },
  { id: "audioChannels", label: "Audio Channels", group: "Audio", dbField: "audioChannels", category: "direct", nullLabel: "Unknown" },
  { id: "audioProfile", label: "Audio Profile", group: "Audio", dbField: "audioProfile", category: "direct", nullLabel: "Unknown" },
  { id: "audioSamplingRate", label: "Sampling Rate", group: "Audio", dbField: "audioSamplingRate", category: "direct", nullLabel: "Unknown" },
  {
    id: "audioBitrate", label: "Audio Bitrate", group: "Audio", dbField: "audioBitrate", category: "numeric_bucket", nullLabel: "Unknown",
    bucketConfig: {
      ranges: [
        [null, 128, "< 128 kbps"],
        [128, 256, "128–256 kbps"],
        [256, 512, "256–512 kbps"],
        [512, 1_000, "512–1000 kbps"],
        [1_000, null, "1000+ kbps"],
      ],
    },
  },
  // Streams
  {
    id: "audioLanguage", label: "Audio Language", group: "Streams", dbField: "language", category: "stream_group", nullLabel: "Unknown",
    streamType: 2, streamField: "language",
  },
  {
    id: "subtitleLanguage", label: "Subtitle Language", group: "Streams", dbField: "language", category: "stream_group", nullLabel: "Unknown",
    streamType: 3, streamField: "language",
  },
  // Content
  { id: "contentRating", label: "Content Rating", group: "Content", dbField: "contentRating", category: "direct", nullLabel: "Not Rated" },
  { id: "genre", label: "Genre", group: "Content", dbField: "genres", category: "json_unnest", nullLabel: "Unknown" },
  { id: "year", label: "Year", group: "Content", dbField: "year", category: "direct", nullLabel: "Unknown" },
  { id: "studio", label: "Studio", group: "Content", dbField: "studio", category: "direct", nullLabel: "Unknown" },
  { id: "countries", label: "Countries", group: "Content", dbField: "countries", category: "json_unnest", nullLabel: "Unknown" },
  // File
  { id: "container", label: "Container", group: "File", dbField: "container", category: "direct", nullLabel: "Unknown" },
  {
    id: "fileSize", label: "File Size", group: "File", dbField: "fileSize", category: "numeric_bucket", nullLabel: "Unknown",
    bucketConfig: {
      ranges: [
        [null, 1_073_741_824, "< 1 GB"],
        [1_073_741_824, 5_368_709_120, "1–5 GB"],
        [5_368_709_120, 10_737_418_240, "5–10 GB"],
        [10_737_418_240, 21_474_836_480, "10–20 GB"],
        [21_474_836_480, null, "20+ GB"],
      ],
    },
  },
  {
    id: "duration", label: "Duration", group: "File", dbField: "duration", category: "numeric_bucket", nullLabel: "Unknown",
    bucketConfig: {
      ranges: [
        [null, 1_800_000, "< 30 min"],
        [1_800_000, 3_600_000, "30 min – 1 hr"],
        [3_600_000, 5_400_000, "1 – 1.5 hr"],
        [5_400_000, 7_200_000, "1.5 – 2 hr"],
        [7_200_000, null, "2+ hr"],
      ],
    },
  },
  // Dates
  {
    id: "addedAt", label: "Added Date", group: "Dates", dbField: "addedAt", category: "date_bucket", nullLabel: "Unknown",
    dateBucketGranularity: "month",
  },
  {
    id: "lastPlayedAt", label: "Last Played", group: "Dates", dbField: "lastPlayedAt", category: "date_bucket", nullLabel: "Never Played",
    dateBucketGranularity: "month",
  },
  {
    id: "originallyAvailableAt", label: "Release Date", group: "Dates", dbField: "originallyAvailableAt", category: "date_bucket", nullLabel: "Unknown",
    dateBucketGranularity: "month",
  },
  // Playback: one row per stored play (Tracearr records most of these; a
  // media server's own history records only the date, device and platform).
  {
    id: "playedAt", label: "Played Date", group: "Dates", dbField: "watchedAt", category: "play_date", nullLabel: "Unknown",
    // A play dated before PLAUSIBLE_PLAY_FLOOR (src/lib/media/user-profile.ts:
    // a server's placeholder, the epoch or year 1) has no believable month.
    dateBucketGranularity: "month",
    playSql: `CASE WHEN wh."watchedAt" >= TIMESTAMP '2000-01-01' THEN TO_CHAR(wh."watchedAt", 'YYYY-MM') END`,
  },
  {
    id: "streamDecision", label: "Stream Decision", group: "Playback", dbField: "isTranscode", category: "play", nullLabel: "Unknown",
    // `streamDecision()` (src/lib/media/stream-decision.ts) in SQL; a play recording none is no value.
    playSql: `CASE
      WHEN wh."isTranscode" IS NULL AND COALESCE(wh."videoDecision", '') = '' AND COALESCE(wh."audioDecision", '') = '' THEN NULL
      WHEN wh."isTranscode" IS TRUE OR wh."videoDecision" = 'transcode' OR wh."audioDecision" = 'transcode' THEN 'Transcode'
      WHEN wh."videoDecision" = 'copy' OR wh."audioDecision" = 'copy' THEN 'Direct Stream'
      ELSE 'Direct Play'
    END`,
  },
  { id: "playPlayer", label: "Player", group: "Playback", dbField: "player", category: "play", nullLabel: "Unknown", playColumn: `wh."player"` },
  { id: "playProduct", label: "Product", group: "Playback", dbField: "product", category: "play", nullLabel: "Unknown", playColumn: `wh."product"` },
  { id: "playPlatform", label: "Platform", group: "Playback", dbField: "platform", category: "play", nullLabel: "Unknown", playColumn: `wh."platform"` },
  { id: "playDevice", label: "Device", group: "Playback", dbField: "deviceName", category: "play", nullLabel: "Unknown", playColumn: `wh."deviceName"` },
  {
    id: "streamResolution", label: "Streamed Resolution", group: "Playback", dbField: "resolution", category: "play", nullLabel: "Unknown",
    playColumn: `wh."resolution"`, valueMapFn: normalizeResolutionBin,
  },
  { id: "streamVideoCodec", label: "Streamed Video Codec", group: "Playback", dbField: "streamVideoCodec", category: "play", nullLabel: "Unknown", playColumn: `wh."streamVideoCodec"` },
  { id: "streamAudioCodec", label: "Streamed Audio Codec", group: "Playback", dbField: "streamAudioCodec", category: "play", nullLabel: "Unknown", playColumn: `wh."streamAudioCodec"` },
  {
    // Tracearr records it in kbps.
    id: "streamBitrate", label: "Stream Bitrate", group: "Playback", dbField: "bitrate", category: "play", nullLabel: "Unknown",
    playColumn: `wh."bitrate"`,
    bucketConfig: {
      ranges: [
        [null, 2_000, "< 2 Mbps"],
        [2_000, 5_000, "2–5 Mbps"],
        [5_000, 10_000, "5–10 Mbps"],
        [10_000, 20_000, "10–20 Mbps"],
        [20_000, 40_000, "20–40 Mbps"],
        [40_000, null, "40+ Mbps"],
      ],
    },
  },
  {
    id: "playCompletion", label: "Completion", group: "Playback", dbField: "percentComplete", category: "play", nullLabel: "Unknown",
    playColumn: `wh."percentComplete"`,
    bucketConfig: {
      ranges: [
        [null, 25, "< 25%"],
        [25, 50, "25–50%"],
        [50, 75, "50–75%"],
        [75, 90, "75–90%"],
        [90, null, "90%+"],
      ],
    },
  },
  {
    id: "playFinished", label: "Finished", group: "Playback", dbField: "watched", category: "play", nullLabel: "Unknown",
    playSql: `CASE WHEN wh."watched" IS TRUE THEN 'Finished' WHEN wh."watched" IS FALSE THEN 'Not Finished' END`,
  },
  {
    id: "playSource", label: "Play Source", group: "Playback", dbField: "source", category: "play", nullLabel: "Unknown",
    playSql: `CASE WHEN wh."source" = 'NATIVE' THEN 'Media Server' ELSE 'Tracearr' END`,
  },
  // Engagement
  {
    id: "rating", label: "Critic Rating", group: "Engagement", dbField: "rating", category: "numeric_bucket", nullLabel: "Unrated",
    bucketConfig: {
      ranges: [
        [null, 2, "0 – 2"],
        [2, 4, "2 – 4"],
        [4, 6, "4 – 6"],
        [6, 8, "6 – 8"],
        [8, null, "8 – 10"],
      ],
    },
  },
  {
    id: "audienceRating", label: "Audience Rating", group: "Engagement", dbField: "audienceRating", category: "numeric_bucket", nullLabel: "Unrated",
    bucketConfig: {
      ranges: [
        [null, 2, "0 – 2"],
        [2, 4, "2 – 4"],
        [4, 6, "4 – 6"],
        [6, 8, "6 – 8"],
        [8, null, "8 – 10"],
      ],
    },
  },
  // Plex's per-provider score (external-ratings.ts); Plex lists none for music.
  {
    id: "imdbRating", label: "IMDb Rating", group: "Engagement", dbField: "imdbRating", category: "numeric_bucket", nullLabel: "Unrated", excludeTypes: ["MUSIC"],
    bucketConfig: {
      ranges: [
        [null, 2, "0 – 2"],
        [2, 4, "2 – 4"],
        [4, 6, "4 – 6"],
        [6, 8, "6 – 8"],
        [8, null, "8 – 10"],
      ],
    },
  },
  // Plex's per-provider score (external-ratings.ts); Plex lists none for music.
  {
    id: "tmdbRating", label: "TMDB Rating", group: "Engagement", dbField: "tmdbRating", category: "numeric_bucket", nullLabel: "Unrated", excludeTypes: ["MUSIC"],
    bucketConfig: {
      ranges: [
        [null, 2, "0 – 2"],
        [2, 4, "2 – 4"],
        [4, 6, "4 – 6"],
        [6, 8, "6 – 8"],
        [8, null, "8 – 10"],
      ],
    },
  },
  // Plex's per-provider score (external-ratings.ts); Plex lists none for music.
  {
    id: "rtCriticRating", label: "RT Critic Score", group: "Engagement", dbField: "rtCriticRating", category: "numeric_bucket", nullLabel: "Unrated", excludeTypes: ["MUSIC"],
    bucketConfig: {
      ranges: [
        [null, 2, "0 – 2"],
        [2, 4, "2 – 4"],
        [4, 6, "4 – 6"],
        [6, 8, "6 – 8"],
        [8, null, "8 – 10"],
      ],
    },
  },
  // Plex's per-provider score (external-ratings.ts); Plex lists none for music.
  {
    id: "rtAudienceRating", label: "RT Audience Score", group: "Engagement", dbField: "rtAudienceRating", category: "numeric_bucket", nullLabel: "Unrated", excludeTypes: ["MUSIC"],
    bucketConfig: {
      ranges: [
        [null, 2, "0 – 2"],
        [2, 4, "2 – 4"],
        [4, 6, "4 – 6"],
        [6, 8, "6 – 8"],
        [8, null, "8 – 10"],
      ],
    },
  },
  {
    id: "playCount", label: "Play Count", group: "Engagement", dbField: "playCount", category: "numeric_bucket", nullLabel: "Unplayed",
    bucketConfig: {
      ranges: [
        [null, 1, "Unplayed"],
        [1, 5, "1 – 4"],
        [5, 10, "5 – 9"],
        [10, 25, "10 – 24"],
        [25, null, "25+"],
      ],
    },
  },
];

/** Bin raw resolution values to standard labels (4K, 1080P, 720P, 480P, SD) */
function normalizeResolutionBin(raw: string | null): string {
  if (!raw) return "Unknown";
  const lower = raw.toLowerCase().replace("p", "");
  const known: Record<string, string> = {
    "4k": "4K", "2160": "4K",
    "1080": "1080P",
    "720": "720P",
    "480": "480P",
    "360": "SD", sd: "SD",
  };
  if (known[lower]) return known[lower];
  const height = parseInt(lower, 10);
  if (!isNaN(height)) {
    if (height >= 2000) return "4K";
    if (height >= 900) return "1080P";
    if (height >= 600) return "720P";
    if (height >= 300) return "480P";
    return "SD";
  }
  return "Other";
}

export const DATE_DIMENSION_IDS = new Set<string>(
  DIMENSION_REGISTRY.filter((d) => d.category === "date_bucket" || d.category === "play_date").map((d) => d.id)
);

/** The timeline date field that buckets plays (`WatchHistory.watchedAt`) rather than items. */
export const PLAY_DATE_DIMENSION = "playedAt";

/** Whether a dimension is read from each play (`WatchHistory`), so a card over it counts plays. */
export function isPlayDimension(meta: Pick<DimensionMeta, "category"> | undefined): boolean {
  return meta?.category === "play" || meta?.category === "play_date";
}

/** Whether a custom card counts plays: one of its dimensions is a play's own (or the timeline is of plays). */
export function customCardCountsPlays(config: Pick<CustomCardConfig, "dimension" | "dimension2">): boolean {
  return (
    isPlayDimension(getDimensionMeta(config.dimension)) ||
    (config.dimension2 !== undefined && isPlayDimension(getDimensionMeta(config.dimension2)))
  );
}

export function getDimensionMeta(id: string): DimensionMeta | undefined {
  return DIMENSION_REGISTRY.find((d) => d.id === id);
}

/** Group dimensions by their UI group for the config dialog select */
export function getDimensionsByGroup(): Map<string, DimensionMeta[]> {
  const groups = new Map<string, DimensionMeta[]>();
  for (const dim of DIMENSION_REGISTRY) {
    const list = groups.get(dim.group) ?? [];
    list.push(dim);
    groups.set(dim.group, list);
  }
  return groups;
}

/**
 * Whether a dimension can colour a timeline. The timeline's breakdown is one
 * SQL expression per item, so a dimension that needs a row per value (a JSON
 * array, a stream join) or is itself a date cannot be one. The dialog offers
 * only these and the timeline route refuses the rest, rather than returning
 * an uncoloured total under a "by Genre" title.
 */
export function supportsTimelineBreakdown(meta: DimensionMeta): boolean {
  return meta.category !== "json_unnest"
    && meta.category !== "stream_group"
    && meta.category !== "date_bucket"
    && meta.category !== "play_date";
}

/**
 * Whether a timeline over `dateField` can be coloured by `meta`: a dimension
 * of its own (`supportsTimelineBreakdown`), and a play's value only on a
 * timeline of plays (Played Date) — a timeline of items has no play to read.
 */
export function canColorTimeline(dateField: string, meta: DimensionMeta): boolean {
  if (!supportsTimelineBreakdown(meta)) return false;
  return meta.category !== "play" || dateField === PLAY_DATE_DIMENSION;
}

/**
 * Whether two dimensions can be cross-tabulated. Two stream dimensions would
 * need two independent stream joins, which the cross-tab does not do; the
 * dialog must not offer the pair the route refuses.
 */
export function canCrossTabulate(a: DimensionMeta, b: DimensionMeta): boolean {
  if (a.id === b.id) return false;
  if (a.category === "stream_group" && b.category === "stream_group") return false;
  // A play crossed with a stream would count each play once per stream.
  return !((isPlayDimension(a) && b.category === "stream_group") || (isPlayDimension(b) && a.category === "stream_group"));
}

/**
 * The display label of one breakdown value — the label a chart card shows
 * and a count card's saved selection is compared against. A null value is
 * the dimension's own `nullLabel` ("Not Rated" for Content Rating), so the
 * dialog that saves a selection and the card that sums it must both use this.
 */
export function breakdownValueLabel(value: string | null, meta: DimensionMeta | undefined): string {
  return value ?? meta?.nullLabel ?? "Unknown";
}

/**
 * Whether the custom-card dialog may save this combination. Mirrors what the
 * card's routes accept, so a saved card can never be one that only renders
 * "No data": a heatmap needs two different dimensions that can be crossed, a
 * timeline a date field and (optionally) a breakdown it can colour by.
 */
export function isSubmittableCustomCard(
  chartType: string,
  dimension: string,
  dimension2: string,
): boolean {
  const meta = dimension ? getDimensionMeta(dimension) : undefined;
  if (!meta) return false;
  if (chartType === "heatmap") {
    const meta2 = dimension2 ? getDimensionMeta(dimension2) : undefined;
    return !!meta2 && canCrossTabulate(meta, meta2);
  }
  if (chartType === "timeline") {
    if (!DATE_DIMENSION_IDS.has(dimension)) return false;
    if (!dimension2) return true;
    const meta2 = getDimensionMeta(dimension2);
    return !!meta2 && canColorTimeline(dimension, meta2);
  }
  return true;
}

/**
 * A custom card's title: the one the user gave it, else one named after its
 * chart and dimensions. Shared by the card and the edit grid's drag label.
 */
export function customCardTitle(config: Pick<CustomCardConfig, "chartType" | "dimension" | "dimension2" | "title">): string {
  if (config.title) return config.title;
  const meta = getDimensionMeta(config.dimension);
  const meta2 = config.dimension2 ? getDimensionMeta(config.dimension2) : undefined;
  if (!meta) return "Custom Chart";
  if (config.chartType === "timeline") return meta2 ? `${meta.label} by ${meta2.label}` : `${meta.label} Timeline`;
  if (config.chartType === "heatmap" && meta2) return `${meta.label} vs ${meta2.label}`;
  if (config.chartType === "count") return `${meta.label} Count`;
  return `${meta.label} Breakdown`;
}
