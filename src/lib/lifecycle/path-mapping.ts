import { prisma } from "@/lib/db";
import type { ArrDataMap } from "@/lib/rules/lifecycle-engine";

/**
 * Where a Radarr instance's root folders are on each media server.
 *
 * Radarr and the media server usually see one library under different paths
 * (`/movies` in Radarr, `/data/media/movies-4k` on Plex). Radarr keeps every
 * movie in a folder directly under one of its root folders, so knowing which
 * media-server folder each root folder is lets a movie's Radarr folder be
 * translated into the media server's path exactly: the version of a movie
 * that lies in that folder is the instance's (`version-match.ts`).
 *
 * The pairing is learned from the library itself (`learnPathMappings`): every
 * movie the instance holds votes for the media-server folder holding its movie
 * folder, per server and root folder. A mapping is used once at least
 * `LEARN_AGREEMENT` of the votes agree. The admin can set it by hand instead,
 * on the Radarr instance (`RadarrInstance.pathMappings`, which wins).
 */

/** The share of votes a media-server folder needs to be a root folder's mapping. */
export const LEARN_AGREEMENT = 0.9;

/** A root folder's mapping set by hand: applies on every media server. */
export interface PathMappingOverride {
  radarrRoot: string;
  serverRoot: string;
}

/** One root folder's learned mapping on one media server. */
export interface LearnedMapping {
  serverId: string;
  radarrRoot: string;
  /** The folder most votes named, or null when no movie under the root voted. */
  serverRoot: string | null;
  /** Movies that voted, and how many named `serverRoot`. */
  votes: number;
  agreeing: number;
  /** `learned` when `agreeing` reaches `LEARN_AGREEMENT` of `votes`. */
  status: "learned" | "ambiguous";
}

/** A file of a movie on a media server: the evidence the mappings are learned from. */
export interface FileObservation {
  serverId: string;
  tmdbId: string;
  path: string;
  size: number | null;
}

/** A path with `/` separators, repeated and trailing ones removed. */
export function normalizePath(path: string): string {
  const unified = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  return unified.length > 1 ? unified.replace(/\/+$/, "") : unified;
}

/** Comparison form of a path: separators and case aside. */
export function pathKey(path: string): string {
  return normalizePath(path).toLowerCase();
}

/** The folder a path is in ("" for a bare name). */
export function parentOf(path: string): string {
  const normalized = normalizePath(path);
  const cut = normalized.lastIndexOf("/");
  if (cut < 0) return "";
  return cut === 0 ? "/" : normalized.slice(0, cut);
}

/** The last segment of a path. */
export function baseOf(path: string): string {
  const normalized = normalizePath(path);
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

/** `parent` joined with `name`. */
export function joinPath(parent: string, name: string): string {
  const base = normalizePath(parent);
  return base === "/" ? `/${name}` : `${base}/${name}`;
}

const mappingKey = (serverId: string, radarrRoot: string) => `${serverId}\u0000${pathKey(radarrRoot)}`;

/**
 * The mapping every root folder of the instance has on every server, learned
 * from `observations` (every movie file on the servers) against the
 * instance's records (`arrData`, keyed by TMDB id).
 *
 * Each movie votes once per server for the folder holding its movie folder:
 * the file whose folder has the movie folder's name. Where several such files
 * lie under different folders (two versions with the same folder name under
 * two library folders), the one with Radarr's file name, then the one with
 * Radarr's file size, decides; still several, and the movie does not vote. A
 * file a tool has rewritten since (another size) simply does not vote, so the
 * mapping is not thrown off by it.
 */
export function learnPathMappings(arrData: ArrDataMap, observations: readonly FileObservation[]): LearnedMapping[] {
  const byMovie = new Map<string, FileObservation[]>();
  for (const obs of observations) {
    const key = `${obs.serverId}\u0000${obs.tmdbId}`;
    const list = byMovie.get(key) ?? [];
    list.push(obs);
    byMovie.set(key, list);
  }

  const tallies = new Map<string, { serverId: string; radarrRoot: string; counts: Map<string, { root: string; n: number }> }>();
  for (const files of byMovie.values()) {
    const { serverId, tmdbId } = files[0];
    const meta = arrData[tmdbId];
    if (!meta?.path) continue;
    const radarrRoot = parentOf(meta.path);
    const folderName = baseOf(meta.path).toLowerCase();
    if (!radarrRoot || !folderName) continue;

    let candidates = files.filter((file) => baseOf(parentOf(file.path)).toLowerCase() === folderName);
    const rootsOf = (list: FileObservation[]) => new Map(list.map((file) => [pathKey(parentOf(parentOf(file.path))), parentOf(parentOf(file.path))]));
    if (rootsOf(candidates).size > 1 && meta.filePath) {
      const fileName = baseOf(meta.filePath).toLowerCase();
      const named = candidates.filter((file) => baseOf(file.path).toLowerCase() === fileName);
      if (named.length > 0) candidates = named;
    }
    if (rootsOf(candidates).size > 1 && meta.fileSize) {
      const sized = candidates.filter((file) => file.size === meta.fileSize);
      if (sized.length > 0) candidates = sized;
    }
    const roots = rootsOf(candidates);
    if (roots.size !== 1) continue;
    const [[rootKey, serverRoot]] = [...roots];
    if (!serverRoot) continue;

    const key = mappingKey(serverId, radarrRoot);
    const tally = tallies.get(key) ?? { serverId, radarrRoot: normalizePath(radarrRoot), counts: new Map() };
    const count = tally.counts.get(rootKey) ?? { root: serverRoot, n: 0 };
    count.n++;
    tally.counts.set(rootKey, count);
    tallies.set(key, tally);
  }

  const learned: LearnedMapping[] = [];
  for (const tally of tallies.values()) {
    const counts = [...tally.counts.values()].sort((a, b) => b.n - a.n || a.root.localeCompare(b.root));
    const votes = counts.reduce((sum, c) => sum + c.n, 0);
    const winner = counts[0];
    learned.push({
      serverId: tally.serverId,
      radarrRoot: tally.radarrRoot,
      serverRoot: winner?.root ?? null,
      votes,
      agreeing: winner?.n ?? 0,
      status: winner && winner.n >= LEARN_AGREEMENT * votes ? "learned" : "ambiguous",
    });
  }
  return learned.sort((a, b) => a.serverId.localeCompare(b.serverId) || a.radarrRoot.localeCompare(b.radarrRoot));
}

/**
 * Translates a Radarr root folder into a media server's folder: the admin's
 * mapping for it, else the learned one, else null (no movie under it can be
 * placed on that server).
 */
export function createRootResolver(learned: readonly LearnedMapping[], overrides: readonly PathMappingOverride[]) {
  const byOverride = new Map(overrides.map((o) => [pathKey(o.radarrRoot), normalizePath(o.serverRoot)]));
  const byLearned = new Map(
    learned.filter((m) => m.status === "learned" && m.serverRoot).map((m) => [mappingKey(m.serverId, m.radarrRoot), m.serverRoot!]),
  );
  return (serverId: string, radarrRoot: string): string | null =>
    byOverride.get(pathKey(radarrRoot)) ?? byLearned.get(mappingKey(serverId, radarrRoot)) ?? null;
}

export type RootResolver = ReturnType<typeof createRootResolver>;

/** The stored overrides (`RadarrInstance.pathMappings`), anything malformed left out. */
export function parsePathMappingOverrides(value: unknown): PathMappingOverride[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const { radarrRoot, serverRoot } = entry as Record<string, unknown>;
    if (typeof radarrRoot !== "string" || typeof serverRoot !== "string") return [];
    const r = normalizePath(radarrRoot.trim());
    const s = normalizePath(serverRoot.trim());
    return r && s ? [{ radarrRoot: r, serverRoot: s }] : [];
  });
}

/** The overrides stored on a Radarr instance; none when it has none or does not exist. */
export async function loadPathMappingOverrides(arrInstanceId: string | null | undefined): Promise<PathMappingOverride[]> {
  if (!arrInstanceId) return [];
  const instance = await prisma.radarrInstance.findUnique({ where: { id: arrInstanceId }, select: { pathMappings: true } });
  return parsePathMappingOverrides(instance?.pathMappings);
}

/**
 * Every file of every movie on these servers with a TMDB id: each version's
 * parts, or the item's own file for a row synced before versions were stored.
 */
export async function loadFileObservations(serverIds: readonly string[]): Promise<FileObservation[]> {
  if (serverIds.length === 0) return [];
  const rows = await prisma.$queryRawUnsafe<Array<{ serverId: string; tmdbId: string; path: string; size: bigint | null }>>(
    `SELECT l."mediaServerId" AS "serverId", e."externalId" AS "tmdbId",
            COALESCE(p."file", mi."filePath") AS "path",
            CASE WHEN p."id" IS NOT NULL THEN p."size" ELSE mi."fileSize" END AS "size"
       FROM "MediaItem" mi
       JOIN "Library" l ON l."id" = mi."libraryId"
       JOIN "MediaItemExternalId" e ON e."mediaItemId" = mi."id" AND e."source" = 'TMDB'
       LEFT JOIN "MediaVersion" v ON v."mediaItemId" = mi."id"
       LEFT JOIN "MediaPart" p ON p."versionId" = v."id"
      WHERE mi."type" = 'MOVIE'
        AND l."mediaServerId" = ANY($1::text[])
        AND COALESCE(p."file", mi."filePath") IS NOT NULL`,
    [...serverIds],
  );
  return rows.map((row) => ({
    serverId: row.serverId,
    tmdbId: row.tmdbId,
    path: row.path,
    size: row.size != null ? Number(row.size) : null,
  }));
}

/**
 * The root resolver for a rule set's instance on these servers: its overrides,
 * and the mappings learned from the servers' files against `arrData` (the
 * instance's records).
 */
export async function loadRootResolver(
  arrInstanceId: string | null | undefined,
  serverIds: readonly string[],
  arrData: ArrDataMap,
): Promise<{ resolve: RootResolver; learned: LearnedMapping[] }> {
  const [overrides, observations] = await Promise.all([
    loadPathMappingOverrides(arrInstanceId),
    loadFileObservations(serverIds),
  ]);
  const learned = learnPathMappings(arrData, observations);
  return { resolve: createRootResolver(learned, overrides), learned };
}
