import type { RadarrMovie } from "@/lib/arr/radarr-client";
import type { SonarrSeries } from "@/lib/arr/sonarr-client";
import type { LidarrArtist } from "@/lib/arr/lidarr-client";
import type { ArrMetadata } from "@/lib/rules/lifecycle-engine";

/**
 * Shared mappers from Arr client records to the engine's `ArrMetadata` shape.
 *
 * Both metadata fetchers (`lib/lifecycle/fetch-arr-metadata` over all enabled
 * instances and `lib/query/fetch-arr-data` over a single selected instance)
 * call these, so the per-type field mapping lives in exactly one place — adding
 * a new `ArrMetadata` field is a one-line change here, not six across two files.
 *
 * `profileMap` maps quality-profile id → name; `tagMap` maps tag id → label.
 */

/**
 * The movie file's full path in Radarr: its own `path`, else the movie folder
 * joined to the file's `relativePath`. Null when the movie has no file.
 */
export function radarrMovieFilePath(movie: Pick<RadarrMovie, "path" | "movieFile">): string | null {
  const file = movie.movieFile;
  if (!file) return null;
  if (file.path) return file.path;
  if (movie.path && file.relativePath) return `${movie.path.replace(/[\\/]+$/, "")}/${file.relativePath}`;
  return null;
}

export function mapRadarrMovie(
  movie: RadarrMovie,
  profileMap: Map<number, string>,
  tagMap: Map<number, string>,
  // Radarr's /movie endpoint never populates the embedded movieFile's
  // customFormatScore (only /moviefile does), so callers pass the real score
  // fetched separately. Falls back to the embedded value when omitted.
  customFormatScore?: number | null,
): ArrMetadata {
  return {
    arrId: movie.id,
    tags: movie.tags.map((tid) => tagMap.get(tid) ?? String(tid)),
    qualityProfile: profileMap.get(movie.qualityProfileId) ?? "Unknown",
    monitored: movie.monitored,
    rating: movie.ratings?.imdb?.value ?? null,
    tmdbRating: movie.ratings?.tmdb?.value ?? null,
    rtCriticRating: movie.ratings?.rottenTomatoes?.value != null
      ? movie.ratings.rottenTomatoes.value / 10
      : null,
    dateAdded: movie.added ?? null,
    path: movie.path ?? null,
    filePath: radarrMovieFilePath(movie),
    fileSize: movie.movieFile?.size ?? null,
    sizeOnDisk: movie.sizeOnDisk ?? null,
    originalLanguage: movie.originalLanguage?.name ?? null,
    releaseDate: movie.digitalRelease ?? movie.physicalRelease ?? null,
    inCinemasDate: movie.inCinemas ?? null,
    runtime: movie.runtime ?? null,
    qualityName: movie.movieFile?.quality?.quality?.name ?? null,
    qualityCutoffMet:
      movie.movieFile?.qualityCutoffNotMet != null
        ? !movie.movieFile.qualityCutoffNotMet
        : null,
    customFormatScore: customFormatScore ?? movie.movieFile?.customFormatScore ?? null,
    downloadDate: movie.movieFile?.dateAdded ?? null,
    firstAired: null,
    seasonCount: null,
    episodeCount: null,
    status: movie.status ?? null,
    ended: null,
    seriesType: null,
    hasUnaired: null,
    monitoredSeasonCount: null,
    monitoredEpisodeCount: null,
  };
}

export function mapSonarrSeries(
  s: SonarrSeries,
  profileMap: Map<number, string>,
  tagMap: Map<number, string>,
  // Series with a regular episode airing after now, monitored or not
  // (`SonarrClient.getSeriesIdsWithUpcomingEpisodes`). Without it only the
  // series' own `nextAiring` — monitored episodes only — can say.
  seriesWithUpcomingEpisodes?: Set<number>,
): ArrMetadata {
  // Specials (season 0) are left out of every count, as Sonarr's own
  // `seasonCount` leaves them out: otherwise a monitored specials season reads
  // as one of a show's monitored seasons.
  const regularSeasons = s.seasons?.filter((sn) => sn.seasonNumber > 0);
  const monitoredSeasons = regularSeasons?.filter((sn) => sn.monitored) ?? [];
  const seasonTotal = (sn: NonNullable<SonarrSeries["seasons"]>[number]) =>
    sn.statistics?.totalEpisodeCount ?? sn.statistics?.episodeCount ?? 0;
  // Sonarr's `statistics.episodeCount` counts only episodes that are
  // (monitored AND aired) OR have a file, so an unmonitored show without files
  // reads as having none. The total is every regular episode Sonarr knows of.
  const episodeCount =
    regularSeasons && regularSeasons.some((sn) => sn.statistics)
      ? regularSeasons.reduce((sum, sn) => sum + seasonTotal(sn), 0)
      : s.statistics?.totalEpisodeCount ?? s.statistics?.episodeCount ?? null;
  return {
    arrId: s.id,
    tags: s.tags.map((tid) => tagMap.get(tid) ?? String(tid)),
    qualityProfile: profileMap.get(s.qualityProfileId) ?? "Unknown",
    monitored: s.monitored,
    // Sonarr exposes a single flat series rating (like Lidarr), so it maps to
    // `rating`; it has no per-source TMDB or Rotten Tomatoes rating.
    rating: s.ratings?.value ?? null,
    tmdbRating: null,
    rtCriticRating: null,
    dateAdded: s.added ?? null,
    path: s.path ?? null,
    sizeOnDisk: s.statistics?.sizeOnDisk ?? null,
    originalLanguage: s.originalLanguage?.name ?? null,
    releaseDate: null,
    inCinemasDate: null,
    runtime: null,
    qualityName: null,
    qualityCutoffMet: null,
    customFormatScore: null,
    downloadDate: null,
    firstAired: s.firstAired ?? null,
    seasonCount: s.statistics?.seasonCount ?? null,
    episodeCount,
    status: s.status ?? null,
    ended: s.ended ?? null,
    seriesType: s.seriesType ?? null,
    hasUnaired:
      s.nextAiring != null ||
      s.status === "upcoming" ||
      (seriesWithUpcomingEpisodes?.has(s.id) ?? false),
    monitoredSeasonCount: monitoredSeasons.length,
    // Every episode of the monitored seasons. Sonarr's series resource carries
    // no per-episode monitored count; this is exact for the usual whole-season
    // monitoring and counts an episode unmonitored inside a monitored season.
    monitoredEpisodeCount: monitoredSeasons.reduce((sum, sn) => sum + seasonTotal(sn), 0),
  };
}

export function mapLidarrArtist(
  a: LidarrArtist,
  profileMap: Map<number, string>,
  tagMap: Map<number, string>,
): ArrMetadata {
  return {
    arrId: a.id,
    tags: a.tags.map((tid) => tagMap.get(tid) ?? String(tid)),
    qualityProfile: profileMap.get(a.qualityProfileId) ?? "Unknown",
    monitored: a.monitored,
    rating: a.ratings?.value ?? null,
    tmdbRating: null,
    rtCriticRating: null,
    dateAdded: a.added ?? null,
    path: a.path ?? null,
    sizeOnDisk: a.statistics?.sizeOnDisk ?? null,
    originalLanguage: null,
    releaseDate: null,
    inCinemasDate: null,
    runtime: null,
    qualityName: null,
    qualityCutoffMet: null,
    customFormatScore: null,
    downloadDate: null,
    firstAired: null,
    seasonCount: null,
    episodeCount: null,
    status: a.status ?? null,
    ended: null,
    seriesType: null,
    hasUnaired: null,
    monitoredSeasonCount: null,
    monitoredEpisodeCount: null,
  };
}
