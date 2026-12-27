import type { ConditionField } from "./types";

/**
 * Single source of truth for criterion fields, shared by the rule builder and
 * the query builder. Each field carries metadata flags (`requiresArr`,
 * `requiresSeerr`, `isSeriesAggregate`, `invalidForLibraryType`) that the
 * builders use to gate availability — no hardcoded `Set` membership checks.
 */
export const CONDITION_FIELDS: ConditionField[] = [
  // ─── Content ────────────────────────────────────────────────────────────
  { value: "title", label: "Title", type: "text", section: "content" },
  { value: "parentTitle", label: "Artist / Series", type: "text", section: "content" },
  { value: "albumTitle", label: "Album", type: "text", section: "content" },
  { value: "year", label: "Year", type: "number", section: "content" },
  { value: "contentRating", label: "Content Rating", type: "text", section: "content", enumerable: true },
  { value: "studio", label: "Studio", type: "text", section: "content", enumerable: true },
  { value: "genre", label: "Genre", type: "text", section: "content", enumerable: true },
  { value: "labels", label: "Label", type: "text", section: "content", enumerable: true },
  // Country of origin (Plex `Country` tags). Only populated for movies — TV
  // episodes carry no country tag and there is no show-level fallback, so the
  // field is gated to MOVIE.
  { value: "country", label: "Country", type: "text", section: "content", enumerable: true, invalidForLibraryType: ["SERIES", "MUSIC"] },
  // People (credit-fields.ts): whether a named person (`Condition.person`) is
  // credited. Cast, Director and Writer read the item's own credits — a
  // movie's, or ONE episode's (its guest stars, its director); Series Cast the
  // show's own cast, one value for the whole show. Phase 2 only (forced by
  // `hasCreditRules`); the credits wait for a sync to have read them
  // (`checkCreditsCompleteness`).
  { value: "actor", label: "Cast", type: "text", section: "content", requiresPerson: true, invalidForLibraryType: ["MUSIC"] },
  { value: "director", label: "Director", type: "text", section: "content", requiresPerson: true, invalidForLibraryType: ["MUSIC"] },
  { value: "writer", label: "Writer", type: "text", section: "content", requiresPerson: true, invalidForLibraryType: ["MUSIC"] },
  { value: "seriesCast", label: "Series Cast", type: "text", section: "content", requiresPerson: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },

  // ─── Activity ───────────────────────────────────────────────────────────
  { value: "playCount", label: "Play Count", type: "number", section: "activity", readsPlayActivity: true },
  { value: "watchedByUser", label: "Watched By User", type: "text", section: "activity", enumerable: true, readsPlayActivity: true },
  { value: "rating", label: "Rating", type: "number", section: "activity" },
  { value: "audienceRating", label: "Audience Rating", type: "number", section: "activity" },
  { value: "ratingCount", label: "Rating Count", type: "number", section: "activity" },
  // Each provider's own score from Plex's `Rating` array (external-ratings.ts):
  // all 0–10 (Rotten Tomatoes 94% → 9.4). A Jellyfin/Emby copy of an item also
  // on Plex carries its Plex copy's scores (recompute-canonical.ts). Never set
  // on a music track, so gated off MUSIC: a negated or Is Empty rule there would
  // match every track. Rule sets reading them wait for every Plex item to be
  // read (`checkProviderRatingsCompleteness`).
  { value: "imdbRating", label: "IMDb Rating (Plex)", type: "number", section: "activity", invalidForLibraryType: ["MUSIC"] },
  { value: "tmdbRating", label: "TMDB Rating (Plex)", type: "number", section: "activity", invalidForLibraryType: ["MUSIC"] },
  { value: "rtCriticRating", label: "RT Critic Score (Plex)", type: "number", section: "activity", invalidForLibraryType: ["MUSIC"] },
  { value: "rtAudienceRating", label: "RT Audience Score (Plex)", type: "number", section: "activity", invalidForLibraryType: ["MUSIC"] },
  { value: "isWatchlisted", label: "Is Watchlisted", type: "boolean", section: "activity", knownValues: ["true", "false"] },
  { value: "lastPlayedAt", label: "Last Played", type: "date", section: "activity", readsPlayActivity: true },
  // The date one named user (`Condition.user`) last played the item — see
  // user-last-played.ts. Phase 2 only (forced by `hasUserLastPlayedRules`).
  { value: "userLastPlayedAt", label: "User Last Played", type: "date", section: "activity", readsPlayActivity: true, requiresUser: true },
  { value: "addedAt", label: "Date Added", type: "date", section: "activity" },
  { value: "originallyAvailableAt", label: "Release Date", type: "date", section: "activity", dateOnly: true },

  // ─── Video ──────────────────────────────────────────────────────────────
  { value: "resolution", label: "Resolution", type: "text", section: "video", enumerable: true },
  { value: "videoCodec", label: "Video Codec", type: "text", section: "video", enumerable: true },
  { value: "videoProfile", label: "Video Profile", type: "text", section: "video", enumerable: true },
  { value: "dynamicRange", label: "Dynamic Range", type: "text", section: "video", enumerable: true, knownValues: ["Dolby Vision", "HDR10+", "HDR10", "HDR", "HLG", "SDR"] },
  { value: "videoBitDepth", label: "Video Bit Depth", type: "number", section: "video" },
  { value: "videoBitrate", label: "Video Bitrate (kbps)", type: "number", section: "video" },
  { value: "videoFrameRate", label: "Frame Rate", type: "text", section: "video", enumerable: true },
  { value: "aspectRatio", label: "Aspect Ratio", type: "text", section: "video", enumerable: true },
  { value: "scanType", label: "Scan Type", type: "text", section: "video", enumerable: true },

  // ─── Audio ──────────────────────────────────────────────────────────────
  { value: "audioCodec", label: "Audio Codec", type: "text", section: "audio", enumerable: true },
  { value: "audioProfile", label: "Audio Profile", type: "text", section: "audio", enumerable: true, knownValues: ["Dolby Atmos", "Dolby TrueHD", "DTS-HD MA", "DTS:X"] },
  { value: "audioChannels", label: "Audio Channels", type: "number", section: "audio" },
  { value: "audioSamplingRate", label: "Sample Rate (Hz)", type: "number", section: "audio" },
  { value: "audioBitrate", label: "Audio Bitrate (kbps)", type: "number", section: "audio" },

  // ─── Streams ────────────────────────────────────────────────────────────
  { value: "audioLanguage", label: "Audio Language", type: "text", section: "streams", enumerable: true },
  { value: "subtitleLanguage", label: "Subtitle Language", type: "text", section: "streams", enumerable: true },
  { value: "streamAudioCodec", label: "Stream Audio Codec", type: "text", section: "streams", enumerable: true },
  { value: "audioStreamCount", label: "Audio Track Count", type: "number", section: "streams" },
  { value: "subtitleStreamCount", label: "Subtitle Track Count", type: "number", section: "streams" },

  // ─── File ───────────────────────────────────────────────────────────────
  { value: "fileSize", label: "File Size (MB)", type: "number", section: "file" },
  { value: "container", label: "Container", type: "text", section: "file", enumerable: true },
  { value: "duration", label: "Duration (min)", type: "number", section: "file" },
  // How many versions (files) the item itself holds, and its main version's
  // edition — see src/lib/media/versions.ts. Every other file field reads the
  // main version, or the one the rule set's Arr instance manages
  // (instance-file.ts). A copy stored as an item of its own (a Plex edition) is not
  // counted: Server Count and the detail page show those. Rule sets reading
  // either wait for a sync to have read every item (`checkVersionsCompleteness`).
  { value: "versionCount", label: "Version Count", type: "number", section: "file", invalidForLibraryType: ["MUSIC"] },
  { value: "edition", label: "Edition", type: "text", section: "file", enumerable: true, invalidForLibraryType: ["MUSIC"] },

  // ─── Cross-System ───────────────────────────────────────────────────────
  { value: "serverCount", label: "Server Count", type: "number", section: "cross" },
  { value: "matchedByRuleSet", label: "Matched By Rule Set", type: "text", section: "cross", enumerable: true },
  { value: "hasPendingAction", label: "Has Pending Action", type: "boolean", section: "cross", knownValues: ["true", "false"] },

  // ─── External IDs ───────────────────────────────────────────────────────
  { value: "hasExternalId", label: "Has External ID", type: "text", section: "external", enumerable: true, knownValues: ["TMDB", "TVDB", "IMDB", "MUSICBRAINZ"] },

  // ─── Arr: Status ────────────────────────────────────────────────────────
  { value: "foundInArr", label: "Found In Arr", type: "boolean", section: "arrStatus", knownValues: ["true", "false"], requiresArr: true },
  { value: "arrMonitored", label: "Monitored", type: "boolean", section: "arrStatus", knownValues: ["true", "false"], requiresArr: true },
  { value: "arrTag", label: "Tag", type: "text", section: "arrStatus", enumerable: true, requiresArr: true },
  { value: "arrQualityProfile", label: "Quality Profile", type: "text", section: "arrStatus", enumerable: true, requiresArr: true },
  { value: "arrQualityName", label: "Quality Name", type: "text", section: "arrStatus", enumerable: true, requiresArr: true, invalidForLibraryType: ["SERIES", "MUSIC"] },
  { value: "arrQualityCutoffMet", label: "Quality Cutoff Met", type: "boolean", section: "arrStatus", knownValues: ["true", "false"], requiresArr: true, invalidForLibraryType: ["SERIES", "MUSIC"] },
  { value: "arrCustomFormatScore", label: "Custom Format Score", type: "number", section: "arrStatus", requiresArr: true, invalidForLibraryType: ["SERIES", "MUSIC"] },
  { value: "arrStatus", label: "Status", type: "text", section: "arrStatus", enumerable: true, requiresArr: true },
  { value: "arrEnded", label: "Ended", type: "boolean", section: "arrStatus", knownValues: ["true", "false"], requiresArr: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },
  { value: "arrSeriesType", label: "Series Type", type: "text", section: "arrStatus", enumerable: true, requiresArr: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },

  // ─── Arr: Media ─────────────────────────────────────────────────────────
  { value: "arrRating", label: "IMDB Rating", type: "number", section: "arrMedia", requiresArr: true },
  { value: "arrTmdbRating", label: "TMDB Rating", type: "number", section: "arrMedia", requiresArr: true, invalidForLibraryType: ["SERIES", "MUSIC"] },
  { value: "arrRtCriticRating", label: "RT Critic Rating", type: "number", section: "arrMedia", requiresArr: true, invalidForLibraryType: ["SERIES", "MUSIC"] },
  { value: "arrOriginalLanguage", label: "Original Language", type: "text", section: "arrMedia", enumerable: true, requiresArr: true, invalidForLibraryType: ["MUSIC"] },
  { value: "arrRuntime", label: "Runtime (min)", type: "number", section: "arrMedia", requiresArr: true, invalidForLibraryType: ["SERIES", "MUSIC"] },
  { value: "arrSizeOnDisk", label: "Size on Disk (MB)", type: "number", section: "arrMedia", requiresArr: true },
  { value: "arrPath", label: "Path", type: "text", section: "arrMedia", requiresArr: true },
  { value: "arrReleaseDate", label: "Release Date", type: "date", section: "arrMedia", dateOnly: true, requiresArr: true, invalidForLibraryType: ["SERIES", "MUSIC"] },
  { value: "arrInCinemasDate", label: "In Cinemas Date", type: "date", section: "arrMedia", dateOnly: true, requiresArr: true, invalidForLibraryType: ["SERIES", "MUSIC"] },
  { value: "arrFirstAired", label: "First Aired", type: "date", section: "arrMedia", dateOnly: true, requiresArr: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },
  { value: "arrDateAdded", label: "Date Added", type: "date", section: "arrMedia", requiresArr: true },
  { value: "arrDownloadDate", label: "Download Date", type: "date", section: "arrMedia", requiresArr: true, invalidForLibraryType: ["SERIES", "MUSIC"] },

  // ─── Arr: Episodes ──────────────────────────────────────────────────────
  { value: "arrSeasonCount", label: "Season Count", type: "number", section: "arrEpisodes", requiresArr: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },
  { value: "arrEpisodeCount", label: "Episode Count", type: "number", section: "arrEpisodes", requiresArr: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },
  { value: "arrHasUnaired", label: "Has Unaired", type: "boolean", section: "arrEpisodes", knownValues: ["true", "false"], requiresArr: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },
  { value: "arrMonitoredSeasonCount", label: "Monitored Seasons", type: "number", section: "arrEpisodes", requiresArr: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },
  { value: "arrMonitoredEpisodeCount", label: "Monitored Episodes", type: "number", section: "arrEpisodes", requiresArr: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },

  // ─── Seerr ──────────────────────────────────────────────────────────────
  // Seerr manages movie/TV requests only — no Seerr data is ever fetched for
  // MUSIC, so a Seerr rule on a music rule set evaluates against the default
  // "never requested" record ("seerrRequested = false" would vacuously match
  // every artist). invalidForLibraryType makes the create/update routes reject
  // that instead of silently accepting a match-all hazard.
  { value: "seerrRequested", label: "Has Request", type: "boolean", section: "seerr", knownValues: ["true", "false"], requiresSeerr: true, invalidForLibraryType: ["MUSIC"] },
  { value: "seerrRequestDate", label: "Request Date", type: "date", section: "seerr", requiresSeerr: true, invalidForLibraryType: ["MUSIC"] },
  { value: "seerrRequestCount", label: "Request Count", type: "number", section: "seerr", requiresSeerr: true, invalidForLibraryType: ["MUSIC"] },
  { value: "seerrRequestedBy", label: "Requested By", type: "text", section: "seerr", enumerable: true, requiresSeerr: true, invalidForLibraryType: ["MUSIC"] },
  // A title's plays read against its own requesters (requester-watch.ts): what
  // they are is Seerr's to say, who watched it the play history's, so a rule
  // set reading one waits for both sources.
  { value: "seerrRequesterWatched", label: "Watched by Requester", type: "boolean", section: "seerr", knownValues: ["true", "false"], requiresSeerr: true, readsPlayActivity: true, invalidForLibraryType: ["MUSIC"] },
  { value: "seerrOthersLastPlayedAt", label: "Last Played by Others", type: "date", section: "seerr", requiresSeerr: true, readsPlayActivity: true, invalidForLibraryType: ["MUSIC"] },
  // Aggregated over a show's episodes, so it routes as the Series fields do.
  { value: "seerrRequesterEpisodePercentage", label: "Requester Watched Episode %", type: "number", section: "seerr", requiresSeerr: true, readsPlayActivity: true, isSeriesAggregate: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },
  { value: "seerrApprovalDate", label: "Approval Date", type: "date", section: "seerr", requiresSeerr: true, invalidForLibraryType: ["MUSIC"] },
  { value: "seerrDeclineDate", label: "Decline Date", type: "date", section: "seerr", requiresSeerr: true, invalidForLibraryType: ["MUSIC"] },

  // ─── Episode (per-episode fields, judged on each episode) ──────────────
  // Season 0 holds specials. "Seasons Behind Latest" counts season numbers back
  // from the newest numbered season of the show in the episode's library (0 =
  // the newest); specials and unnumbered episodes have no value. See
  // src/lib/conditions/episode-fields.ts.
  { value: "seasonNumber", label: "Season Number", type: "number", section: "episode", episodeLevel: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },
  { value: "episodeNumber", label: "Episode Number", type: "number", section: "episode", episodeLevel: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },
  { value: "seasonsBehindLatest", label: "Seasons Behind Latest", type: "number", section: "episode", episodeLevel: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },

  // ─── Series (aggregate fields, computed by aggregating across episodes) ─
  { value: "latestEpisodeViewDate", label: "Latest Episode View Date", type: "date", section: "series", isSeriesAggregate: true, readsPlayActivity: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },
  { value: "seriesLastPlayedAt", label: "Series Last Played", type: "date", section: "series", isSeriesAggregate: true, readsPlayActivity: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },
  { value: "availableEpisodeCount", label: "Available Episode Count", type: "number", section: "series", isSeriesAggregate: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },
  { value: "watchedEpisodeCount", label: "Watched Episode Count", type: "number", section: "series", isSeriesAggregate: true, readsPlayActivity: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },
  { value: "watchedEpisodePercentage", label: "Watched Episode %", type: "number", section: "series", isSeriesAggregate: true, readsPlayActivity: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },
  { value: "lastEpisodeAddedAt", label: "Last Episode Added", type: "date", section: "series", isSeriesAggregate: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },
  { value: "lastEpisodeAiredAt", label: "Last Episode Aired", type: "date", section: "series", dateOnly: true, isSeriesAggregate: true, invalidForLibraryType: ["MOVIE", "MUSIC"] },
];

/**
 * Date fields whose value is a calendar day stored as UTC midnight (the
 * `dateOnly` flag): displayed in UTC wherever they are formatted.
 */
export const DATE_ONLY_FIELDS: ReadonlySet<string> = new Set(
  CONDITION_FIELDS.filter((f) => f.dateOnly).map((f) => f.value),
);

/** Lookup a field by value. */
export function getConditionField(value: string): ConditionField | undefined {
  return CONDITION_FIELDS.find((f) => f.value === value);
}
