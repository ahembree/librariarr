import { RadarrClient } from "@/lib/arr/radarr-client";
import { SonarrClient } from "@/lib/arr/sonarr-client";
import { findArrInstance } from "@/lib/arr/instances";
import { appCache } from "@/lib/cache/memory-cache";
import { mapWithConcurrency } from "@/lib/concurrency";

/** A file as an Arr app lists it: its name without the folders, and its size. */
export interface ArrFile {
  name: string | null;
  size: number | null;
}

/** `null`: the record is there and holds no file. A missing key: the app has no such record. */
export type ArrMovieFiles = ReadonlyMap<string, ArrFile | null>;
/** `<season>:<episode>` → its file. */
export type ArrShowFiles = ReadonlyMap<string, ArrFile | null>;

/**
 * The files Radarr and Sonarr instances manage, each read at most once per
 * reader: a detection run shares one across its rule sets, so they all judge
 * the same state. A failed read throws, and is remembered like an answer.
 */
export interface ArrFileReader {
  /** Every movie of a Radarr instance, by TMDB id. */
  movies(instanceId: string): Promise<ArrMovieFiles>;
  /** The given shows of a Sonarr instance, by TVDB id. */
  shows(instanceId: string, tvdbIds: readonly string[]): Promise<ReadonlyMap<string, ArrShowFiles>>;
}

/** Shows whose episodes and files are read at once from one Sonarr. */
const SHOW_READ_CONCURRENCY = 4;

/** Under `arr-metadata:`, so `invalidateArrMetadataCache` drops it with the previews' other reads. */
const PREVIEW_PREFIX = "arr-metadata:files:";
const PREVIEW_TTL_MS = 45_000;

/** The last segment of a path written with either separator. */
export function fileNameOf(path: string | null | undefined): string | null {
  const name = path?.split(/[/\\]/).pop()?.normalize("NFC");
  return name || null;
}

const arrFile = (file: { path?: string; relativePath?: string; size?: number }): ArrFile => ({
  name: fileNameOf(file.path) ?? fileNameOf(file.relativePath),
  size: file.size ?? null,
});

async function credentialsOf(family: "RADARR" | "SONARR", id: string) {
  const instance = await findArrInstance(family, { id });
  if (!instance) throw new Error("The rule set's Arr instance no longer exists");
  return instance;
}

async function readMovies(instanceId: string): Promise<ArrMovieFiles> {
  const { url, apiKey } = await credentialsOf("RADARR", instanceId);
  const movies = await new RadarrClient(url, apiKey).getMovies();
  return new Map(movies.map((m) => [String(m.tmdbId), m.hasFile ? arrFile(m.movieFile ?? {}) : null]));
}

async function readSeriesIds(instanceId: string): Promise<ReadonlyMap<string, number>> {
  const { url, apiKey } = await credentialsOf("SONARR", instanceId);
  const series = await new SonarrClient(url, apiKey).getSeries();
  return new Map(series.map((s) => [String(s.tvdbId), s.id]));
}

async function readShow(instanceId: string, seriesId: number): Promise<ArrShowFiles> {
  const { url, apiKey } = await credentialsOf("SONARR", instanceId);
  const client = new SonarrClient(url, apiKey);
  const [episodes, files] = await Promise.all([client.getEpisodes(seriesId), client.getEpisodeFiles(seriesId)]);
  const byId = new Map(files.map((f) => [f.id, arrFile(f)]));
  return new Map(
    episodes.map((e) => [
      `${e.seasonNumber}:${e.episodeNumber}`,
      // A file id without a file: it went between the two reads.
      e.episodeFileId > 0 ? (byId.get(e.episodeFileId) ?? { name: null, size: null }) : null,
    ]),
  );
}

/** `cached`: through a short-lived cache, for the rule editor's previews only. */
export function createArrFileReader({ cached = false }: { cached?: boolean } = {}): ArrFileReader {
  const reads = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    if (cached) return appCache.getOrSet(`${PREVIEW_PREFIX}${key}`, load, PREVIEW_TTL_MS);
    let pending = reads.get(key);
    if (!pending) {
      pending = load();
      pending.catch(() => {});
      reads.set(key, pending);
    }
    return pending as Promise<T>;
  };
  return {
    movies: (instanceId) => once(`movies:${instanceId}`, () => readMovies(instanceId)),
    async shows(instanceId, tvdbIds) {
      const out = new Map<string, ArrShowFiles>();
      if (tvdbIds.length === 0) return out;
      const seriesIds = await once(`series:${instanceId}`, () => readSeriesIds(instanceId));
      const known = [...new Set(tvdbIds)].filter((id) => seriesIds.has(id));
      await mapWithConcurrency(known, SHOW_READ_CONCURRENCY, async (tvdbId) => {
        const seriesId = seriesIds.get(tvdbId)!;
        out.set(tvdbId, await once(`show:${instanceId}:${seriesId}`, () => readShow(instanceId, seriesId)));
      });
      return out;
    },
  };
}
