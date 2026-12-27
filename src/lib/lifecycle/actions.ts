import axios from "axios";
import { prisma } from "@/lib/db";
import { RadarrClient, type RadarrMovie } from "@/lib/arr/radarr-client";
import { SonarrClient, type SonarrEpisode, type SonarrSeries } from "@/lib/arr/sonarr-client";
import { LidarrClient, type LidarrArtist, type LidarrTrack } from "@/lib/arr/lidarr-client";
import type { ArrClientBase, ArrTag } from "@/lib/arr/arr-client-base";
import { familyOfArrInstance, findArrInstance, type ArrFamily } from "@/lib/arr/instances";
import { logger } from "@/lib/logger";
import { sanitizeErrorDetail } from "@/lib/api/sanitize";
import { actionHonorsMemberIds, deletesArrRecord, formatActionLabel, supportsSearchAfter } from "@/lib/lifecycle/action-types";
import { seriesTitleOf } from "@/lib/media/display-title";
import { resolveSeriesKey } from "@/lib/media/series-key";
import { findExceptedItemIds } from "@/lib/lifecycle/exception-guard";
import type { SeasonScope } from "@/lib/lifecycle/episode-scope";
import { deleteFilesConfirmed, type FileDeleteProgress } from "@/lib/lifecycle/confirmed-delete";
import type { NotActedOn } from "@/lib/lifecycle/action-report";
import { formatEpisodeTitle } from "@/lib/media/display-title";

/** Where an action's file delete has got to (`executeAction`'s `onStep`). */
type FileProgress = (progress: FileDeleteProgress) => void;

/**
 * Extract a meaningful error message from Arr API failures, including the
 * response body — SANITIZED: this is what gets persisted on the
 * `LifecycleAction` row and returned by the execute/retry routes (and, through
 * them, the public API), and an Arr error body routinely names the file it
 * could not delete or the host it could not reach. `describeActionError` is
 * the unsanitized text, for log lines only.
 */
export function extractActionError(error: unknown): string {
  return sanitizeErrorDetail(describeActionError(error)) ?? "Unknown error";
}

/** The full Arr error text, paths and addresses included. Log it; never store or return it. */
export function describeActionError(error: unknown): string {
  // Clients wrap axios errors in IntegrationError, which exposes the
  // status / detail directly and keeps the original AxiosError as `cause`.
  if (error && typeof error === "object" && "name" in error && (error as { name: unknown }).name === "IntegrationError") {
    const ie = error as unknown as { status: number | null; detail: string | null; message: string };
    if (ie.status !== null) {
      return ie.detail
        ? `HTTP ${ie.status}: ${ie.detail}`
        : `HTTP ${ie.status}: ${ie.message}`;
    }
    return ie.message;
  }
  // Backward-compat: raw AxiosError (in case some path bypasses the wrapper)
  if (axios.isAxiosError(error) && error.response) {
    const status = error.response.status;
    const data = error.response.data;
    const detail =
      typeof data === "string"
        ? data
        : data && typeof data === "object" && "message" in data
          ? String((data as Record<string, unknown>).message)
          : null;
    return detail
      ? `HTTP ${status}: ${detail}`
      : `HTTP ${status}: ${error.message}`;
  }
  return error instanceof Error ? error.message : "Unknown error";
}

/**
 * What an executed action reports back. `deletedMemberIds` is set by the
 * member-scoped file deletes (Sonarr episodes, Lidarr tracks) to the members
 * whose files were actually deleted — a member whose file was shared with an
 * unmatched one, or that could not be found in the Arr app, is left out — so
 * `deletedBytes` counts what went, not what was asked for.
 */
export interface ActionOutcome {
  deletedMemberIds?: string[];
  /**
   * The size of the files it deleted as the Arr app reports it, when it does.
   * The library's own figure is the item's main version's, which need not be
   * the file this instance held.
   */
  deletedBytes?: bigint;
  /**
   * The episodes or tracks of the action it left alone, and why (an episode
   * Sonarr numbers differently, a file shared with an unmatched episode, a
   * track Lidarr does not list). The action itself succeeded; the manual run
   * lists these beside its failures (`ActionResultDialog`).
   */
  notActedOn?: NotActedOn[];
}

// Type for the action record shape used by executors
export interface ActionRecord {
  id: string;
  actionType: string;
  arrInstanceId: string | null;
  targetQualityProfileId: number | null;
  addImportExclusion: boolean;
  searchAfterAction: boolean;
  matchedMediaItemIds: string[];
  addArrTags: string[];
  removeArrTags: string[];
  skipTitleValidation?: boolean;
  /**
   * Unmonitor and Search act on the episodes in `matchedMediaItemIds` (else
   * the action's own episode) rather than the whole series (Sonarr only). Set
   * by the Query page's episode view and by a Series rule set with series
   * scope off (`ruleSetActsOnEpisodes`).
   */
  episodeScope?: boolean;
  /**
   * With `episodeScope`, whether an Unmonitor (Only, or & Delete Files) also
   * unmonitors whole the seasons of its episodes, and how it judges one whole
   * (`SeasonScope`, episode-scope.ts). Set only on criteria that decide per
   * season (Season Number, Seasons Behind Latest, and what every episode of a
   * show answers alike); absent, only the matched episodes are unmonitored.
   */
  seasonScope?: SeasonScope;
  /**
   * What the log lines call the item: `actionTargetTitle` of this action — a
   * series action by its show, or "<Show> SxxExx" on one episode, never by the
   * episode it is stored against.
   */
  targetTitle: string;
  mediaItem: {
    id: string;
    title: string;
    parentTitle: string | null;
    year: number | null;
    externalIds: { source: string; externalId: string }[];
  };
}

// --- Arr item validation ---

/**
 * Normalize a title for fuzzy comparison between Plex/Jellyfin/Emby and Arr systems.
 * Handles common differences: article placement, year suffixes, punctuation, case,
 * and Unicode diacritics (e.g. "Abramović" ↔ "Abramovic").
 */
export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .normalize("NFD")                   // decompose accented chars (ć → c + combining ́)
    .replace(/[̀-ͯ]/g, "")    // strip combining diacritical marks
    .replace(/,\s*(the|a|an)$/i, "")   // "Matrix, The" → "Matrix"
    .replace(/^(the|a|an)\s+/i, "")     // "The Matrix" → "Matrix"
    .replace(/\s*\([^)]*\)\s*/g, " ")   // "Movie (2024)" → "Movie "
    .replace(/&/g, "and")               // "Fish & Chips" → "Fish and Chips"
    .replace(/[^\p{L}\p{N}\s]/gu, "")   // Remove non-alphanumeric (unicode-safe)
    .replace(/\s+/g, " ")               // Collapse whitespace
    .trim();
}

/**
 * How `expectedYear` relates to `arrYear` for the year guard:
 *  - "release" (movies): both years describe the SAME work's release, so they
 *    must match within ±1. Catches remake collisions ("Dune" 1984 vs 2021).
 *  - "episodeOfSeries" (Sonarr): `expectedYear` is an EPISODE air year while
 *    `arrYear` is the SERIES premiere year. A correct match has the episode
 *    airing on (or after) the premiere, so an episode legitimately airs years
 *    later — comparing them symmetrically would falsely flag every late-season
 *    episode of a long-running show. Only the reverse is impossible: a correct
 *    series can't have premiered well AFTER our episode aired, so flag only when
 *    `arrYear - expectedYear > 1` (the external id points at a newer same-named
 *    series).
 */
type YearMatchMode = "release" | "episodeOfSeries";

/**
 * Validate that the item resolved from the Arr API matches what we expect.
 * Called by each resolve helper after the API lookup succeeds.
 * Throws if titles don't match — prevents acting on the wrong item.
 */
export function validateArrItem(
  expectedTitle: string,
  arrTitle: string,
  arrType: string,
  externalId: string,
  expectedYear?: number | null,
  arrYear?: number | null,
  yearMode: YearMatchMode = "release",
): void {
  // Year guard FIRST: title normalization strips the very disambiguators
  // that separate remakes ("Dune (1984)" vs "(2021)" both normalize to
  // "dune"), so a wrong external id pointing at the other remake would pass
  // the title check. When both years are known and the mismatch is impossible
  // for the same work, the records are different works — refuse regardless of
  // title. See YearMatchMode for why series use a one-directional check.
  if (
    expectedYear != null && arrYear != null &&
    expectedYear > 0 && arrYear > 0
  ) {
    const yearMismatch =
      yearMode === "episodeOfSeries"
        ? arrYear - expectedYear > 1
        : Math.abs(expectedYear - arrYear) > 1;
    if (yearMismatch) {
      throw new Error(
        `${arrType} year mismatch: expected "${expectedTitle}" (${expectedYear}) but Arr returned "${arrTitle}" (${arrYear}) for external ID ${externalId}. Aborting to prevent acting on the wrong item.`
      );
    }
  }

  const normalizedExpected = normalizeTitle(expectedTitle);
  const normalizedArr = normalizeTitle(arrTitle);

  if (normalizedExpected === normalizedArr) return;

  // Substring match with safety guards to prevent short-title false positives:
  // 1. Both titles must be at least 4 characters after normalization
  // 2. Shorter title must be at least 50% the length of the longer
  // This allows "Agents of SHIELD" ↔ "Marvel's Agents of SHIELD" (ratio 0.67)
  // but blocks "It" ↔ "It Follows" (ratio 0.20) and "Avatar" ↔ "Avatar Way of Water" (ratio 0.32)
  const minLen = Math.min(normalizedExpected.length, normalizedArr.length);
  const maxLen = Math.max(normalizedExpected.length, normalizedArr.length);

  if (minLen >= 4 && maxLen > 0 && minLen / maxLen >= 0.5) {
    if (normalizedExpected.includes(normalizedArr) || normalizedArr.includes(normalizedExpected)) {
      logger.warn("Lifecycle", `Partial title match for ${arrType} (external ID: ${externalId}): expected "${expectedTitle}", Arr has "${arrTitle}" — proceeding`);
      return;
    }
  }

  // Hard stop — titles don't match
  throw new Error(
    `${arrType} title mismatch: expected "${expectedTitle}" but Arr returned "${arrTitle}" (external ID: ${externalId}). Aborting to prevent acting on the wrong item.`
  );
}

// --- Arr adapters ---
//
// What differs between Radarr, Sonarr and Lidarr for the steps every family
// shares — resolving the item's record (with title validation), tags, the
// quality-profile change, a search and the rule-set tag cleanup — so those
// steps are written once. The member-scoped file deletes stay per family:
// episodes and tracks are resolved in genuinely different ways.

interface ArrRecord {
  id: number;
  tags: number[];
  qualityProfileId: number;
  monitored: boolean;
}

interface ArrItemAdapter<C extends ArrClientBase, R extends ArrRecord> {
  label: "Radarr" | "Sonarr" | "Lidarr";
  /** The external id the record is looked up by. */
  idSource: "TMDB" | "TVDB" | "MUSICBRAINZ";
  missingIdError: string;
  notFoundError: string;
  createClient(url: string, apiKey: string): C;
  lookup(client: C, externalId: string): Promise<R | null>;
  /** Throws when the record is not the item's work (see `validateArrItem`). */
  validate(action: ActionRecord, record: R, externalId: string): void;
  name(record: R): string;
  /** PUT `patch` over `record` — already read, so not read again first. */
  update(client: C, record: R, patch: Partial<R>): Promise<R>;
  list(client: C): Promise<R[]>;
  removeTags(client: C, ids: number[], tagIds: number[]): Promise<void>;
  /** The search a Search or Change Quality Profile action triggers. */
  search(client: C, record: R): Promise<void>;
}

const expectedTitle = (action: ActionRecord) => action.mediaItem.parentTitle ?? action.mediaItem.title;

const RADARR: ArrItemAdapter<RadarrClient, RadarrMovie> = {
  label: "Radarr",
  idSource: "TMDB",
  missingIdError: "No TMDB ID found for item",
  notFoundError: "Movie not found in Radarr",
  createClient: (url, apiKey) => new RadarrClient(url, apiKey),
  lookup: (client, id) => client.getMovieByTmdbId(parseInt(id)),
  validate: (action, movie, id) =>
    validateArrItem(expectedTitle(action), movie.title, "Radarr movie", id, action.mediaItem.year, movie.year),
  name: (movie) => movie.title,
  update: (client, movie, patch) => client.updateMovie(movie.id, patch, movie),
  list: (client) => client.getMovies(),
  removeTags: (client, ids, tagIds) => client.removeTagsFromMovies(ids, tagIds),
  search: (client, movie) => client.triggerMovieSearch(movie.id),
};

const SONARR: ArrItemAdapter<SonarrClient, SonarrSeries> = {
  label: "Sonarr",
  idSource: "TVDB",
  missingIdError: "No TVDB ID found for item",
  notFoundError: "Series not found in Sonarr",
  createClient: (url, apiKey) => new SonarrClient(url, apiKey),
  lookup: (client, id) => client.getSeriesByTvdbId(parseInt(id)),
  // `action.mediaItem.year` is the EPISODE air year (episodes are stored as
  // individual MediaItem rows), but Sonarr returns the SERIES premiere year —
  // so use the one-directional series year guard, not the symmetric one.
  validate: (action, series, id) =>
    validateArrItem(expectedTitle(action), series.title, "Sonarr series", id, action.mediaItem.year, series.year, "episodeOfSeries"),
  name: (series) => series.title,
  update: (client, series, patch) => client.updateSeries(series.id, patch, series),
  list: (client) => client.getSeries(),
  removeTags: (client, ids, tagIds) => client.removeTagsFromSeries(ids, tagIds),
  search: (client, series) => client.triggerSeriesSearch(series.id),
};

const LIDARR: ArrItemAdapter<LidarrClient, LidarrArtist> = {
  label: "Lidarr",
  idSource: "MUSICBRAINZ",
  missingIdError: "No MusicBrainz ID found for item",
  notFoundError: "Artist not found in Lidarr",
  createClient: (url, apiKey) => new LidarrClient(url, apiKey),
  lookup: (client, id) => client.getArtistByMusicBrainzId(id),
  validate: (action, artist, id) => validateArrItem(expectedTitle(action), artist.artistName, "Lidarr artist", id),
  name: (artist) => artist.artistName,
  update: (client, artist, patch) => client.updateArtist(artist.id, patch, artist),
  list: (client) => client.getArtists(),
  removeTags: (client, ids, tagIds) => client.removeTagsFromArtists(ids, tagIds),
  search: (client, artist) => client.triggerArtistSearch(artist.id),
};

// The adapters are used by family through this map, which erases the record
// type; each one is only ever handed records its own `lookup` returned.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyArrAdapter = ArrItemAdapter<any, any>;
const ADAPTERS: Record<ArrFamily, AnyArrAdapter> = { RADARR, SONARR, LIDARR };

/** The family an action type acts on, from its suffix; null for DO_NOTHING. */
function familyOfActionType(actionType: string): ArrFamily | null {
  if (actionType.endsWith("_RADARR")) return "RADARR";
  if (actionType.endsWith("_SONARR")) return "SONARR";
  if (actionType.endsWith("_LIDARR")) return "LIDARR";
  return null;
}

// --- Execution context ---

/**
 * What one execution run looks up once rather than per action: which Arr
 * family an instance id belongs to (immutable — ids are per table) and each
 * instance's tag list (one GET for the run, not one per action).
 * The instance row itself is still read per action, so an instance disabled
 * or deleted mid-run stops being acted on at once.
 *
 * Pass one to `executeAction` for every action of a run; without one each
 * call reads for itself.
 */
export class ArrExecutionContext {
  private readonly families = new Map<string, Promise<ArrFamily | null>>();
  private readonly tagLists = new Map<string, Promise<ArrTag[]>>();

  familyOf(instanceId: string): Promise<ArrFamily | null> {
    let pending = this.families.get(instanceId);
    if (!pending) {
      pending = familyOfArrInstance(instanceId).then((found) => found?.family ?? null);
      this.families.set(instanceId, pending);
    }
    return pending;
  }

  /** The instance's tags. A failed read is not kept: the next action asks again. */
  tags(instanceId: string, client: ArrClientBase): Promise<ArrTag[]> {
    let pending = this.tagLists.get(instanceId);
    if (!pending) {
      pending = client.getTags();
      this.tagLists.set(instanceId, pending);
      pending.catch(() => {
        if (this.tagLists.get(instanceId) === pending) this.tagLists.delete(instanceId);
      });
    }
    return pending;
  }

  /** A tag this run created, so the next action finds it instead of creating it again. */
  async rememberTag(instanceId: string, tag: ArrTag): Promise<void> {
    const pending = this.tagLists.get(instanceId);
    if (pending) (await pending).push(tag);
  }
}

/**
 * The record one action resolves to, read once and kept for the action's
 * later steps (tags first, then the main action). A step's PUT replaces it,
 * so a later PUT sends the tags the earlier one wrote rather than the record
 * as first read.
 */
class ActionArrSession {
  private resolved: { family: ArrFamily; client: ArrClientBase; record: ArrRecord } | null = null;

  constructor(
    private readonly action: ActionRecord,
    readonly ctx: ArrExecutionContext,
    /** Reports a file delete's progress to the caller's `onStep`, when it asked for steps. */
    readonly fileProgress?: FileProgress,
  ) {}

  async resolve<C extends ArrClientBase, R extends ArrRecord>(
    family: ArrFamily,
  ): Promise<{ client: C; record: R; adapter: ArrItemAdapter<C, R> }> {
    const adapter = ADAPTERS[family] as ArrItemAdapter<C, R>;
    if (this.resolved?.family === family) {
      return { client: this.resolved.client as C, record: this.resolved.record as R, adapter };
    }
    const { action } = this;
    if (!action.arrInstanceId) throw new Error("No Arr instance configured");
    const instance = await findArrInstance(family, { id: action.arrInstanceId });
    if (!instance) throw new Error(`${adapter.label} instance not found`);
    if (!instance.enabled) throw new Error(`${adapter.label} instance is disabled`);

    const client = adapter.createClient(instance.url, instance.apiKey);
    const externalId = action.mediaItem.externalIds.find((e) => e.source === adapter.idSource);
    if (!externalId) throw new Error(adapter.missingIdError);

    const record = await adapter.lookup(client, externalId.externalId);
    if (!record) throw new Error(adapter.notFoundError);

    if (!action.skipTitleValidation) adapter.validate(action, record, externalId.externalId);

    this.resolved = { family, client, record };
    return { client, record, adapter };
  }

  /** PUT `patch` over the resolved record and keep what the app now holds. */
  async update<R extends ArrRecord>(family: ArrFamily, patch: Partial<R>): Promise<R> {
    const { client, record, adapter } = await this.resolve<ArrClientBase, R>(family);
    const answer = await adapter.update(client, record, patch);
    // The app answers a PUT with the whole record; anything less (a proxy, an
    // older version) still leaves the record as sent.
    const next = answer && typeof answer.id === "number" ? answer : ({ ...record, ...patch } as R);
    this.resolved = { family, client, record: next };
    return next;
  }
}

// --- Tag operations ---

async function executeTagOperations(session: ActionArrSession, action: ActionRecord): Promise<void> {
  if (!action.arrInstanceId) throw new Error("No Arr instance configured for tag operations");

  // A "Do Nothing" action names no family: the instance it points at decides.
  let family = familyOfActionType(action.actionType);
  if (action.actionType === "DO_NOTHING") {
    family = await session.ctx.familyOf(action.arrInstanceId);
    if (!family) throw new Error("Arr instance not found");
  }
  if (!family) throw new Error(`Unsupported actionType for tag operations: ${action.actionType}`);

  const { client, record } = await session.resolve(family);
  const tags = await session.ctx.tags(action.arrInstanceId, client);
  const tagMap = new Map(tags.map((t) => [t.label.toLowerCase(), t.id]));

  const currentTags = new Set(record.tags);

  // Add tags (find-or-create)
  for (const label of action.addArrTags) {
    let tagId = tagMap.get(label.toLowerCase());
    if (tagId === undefined) {
      const created = await client.createTag(label);
      tagId = created.id;
      tagMap.set(label.toLowerCase(), created.id);
      await session.ctx.rememberTag(action.arrInstanceId, created);
    }
    currentTags.add(tagId);
  }

  for (const label of action.removeArrTags) {
    const tagId = tagMap.get(label.toLowerCase());
    if (tagId !== undefined) {
      currentTags.delete(tagId);
    }
  }

  // Update only if tags changed
  const newTags = [...currentTags];
  if (newTags.length !== record.tags.length || !newTags.every((t) => record.tags.includes(t))) {
    await session.update(family, { tags: newTags });
  }
}

// --- Tag cleanup (used when deleting a rule set) ---

export async function cleanupArrTags(
  arrInstanceId: string,
  type: string,
  tagLabels: string[]
): Promise<void> {
  if (tagLabels.length === 0) return;

  const found = await familyOfArrInstance(arrInstanceId);
  if (!found) throw new Error("Arr instance not found");

  const adapter = ADAPTERS[found.family];
  const client: ArrClientBase = adapter.createClient(found.instance.url, found.instance.apiKey);
  const tags = await client.getTags();
  const targetTags = tags.filter((t) =>
    tagLabels.some((label) => label.toLowerCase() === t.label.toLowerCase())
  );
  if (targetTags.length === 0) return;

  // One bulk-editor request for every record carrying a tag, rather than a
  // GET and a PUT per record.
  const targetIds = new Set(targetTags.map((t) => t.id));
  const records: ArrRecord[] = await adapter.list(client);
  const tagged = records.filter((r) => r.tags.some((id) => targetIds.has(id))).map((r) => r.id);
  await adapter.removeTags(client, tagged, [...targetIds]);
  for (const tag of targetTags) {
    await client.deleteTag(tag.id);
  }

  logger.info("Lifecycle", `Cleaned up tags [${tagLabels.join(", ")}] from ${type} items`);
}

// --- Individual action executors ---

const movieOf = (session: ActionArrSession) => session.resolve<RadarrClient, RadarrMovie>("RADARR");
const seriesOf = (session: ActionArrSession) => session.resolve<SonarrClient, SonarrSeries>("SONARR");
const artistOf = (session: ActionArrSession) => session.resolve<LidarrClient, LidarrArtist>("LIDARR");

/** Bytes an Arr app reported, as an outcome; nothing when it reported none. */
function freed(size: number | null | undefined): ActionOutcome {
  return typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? { deletedBytes: BigInt(size) } : {};
}

/** The movie's file deleted, confirmed by reading the movie back when Radarr outlives the request. */
async function deleteMovieFileConfirmed(client: RadarrClient, movie: RadarrMovie, progress?: FileProgress): Promise<ActionOutcome> {
  const fileId = movie.movieFileId;
  // No size rather than none freed: an earlier attempt may have deleted the
  // file and failed after it (at its search), with nothing recorded.
  if (!movie.hasFile || !fileId) return {};
  await deleteFilesConfirmed({
    app: "Radarr",
    what: "movie file",
    fileIds: [fileId],
    remove: () => client.deleteMovieFile(fileId),
    stillPresent: async () => {
      const current = await client.getMovieById(movie.id);
      return new Set(current.hasFile && current.movieFileId ? [current.movieFileId] : []);
    },
    onProgress: progress,
  });
  return freed(movie.movieFile?.size ?? movie.sizeOnDisk);
}

async function executeDeleteRadarr(session: ActionArrSession, action: ActionRecord): Promise<ActionOutcome> {
  const { client, record: movie } = await movieOf(session);
  await client.deleteMovie(movie.id, true, action.addImportExclusion);
  return freed(movie.sizeOnDisk);
}

async function executeDeleteSonarr(session: ActionArrSession, action: ActionRecord): Promise<ActionOutcome> {
  const { client, record: series } = await seriesOf(session);
  await client.deleteSeries(series.id, true, action.addImportExclusion);
  return freed(series.statistics?.sizeOnDisk);
}

async function executeUnmonitor(session: ActionArrSession, family: ArrFamily) {
  await session.update(family, { monitored: false });
}

async function executeUnmonitorDeleteFilesRadarr(session: ActionArrSession, action: ActionRecord): Promise<ActionOutcome> {
  await session.update<RadarrMovie>("RADARR", { monitored: false });
  const { client, record: movie } = await movieOf(session);
  const outcome = await deleteMovieFileConfirmed(client, movie, session.fileProgress);
  if (action.searchAfterAction) {
    await client.triggerMovieSearch(movie.id);
  }
  return outcome;
}

async function executeUnmonitorDeleteFilesSonarr(session: ActionArrSession, action: ActionRecord): Promise<ActionOutcome> {
  let deleted: MemberFileDeletion;
  let client: SonarrClient;
  if (action.episodeScope) {
    // Episode-scoped (series scope off on per-episode criteria, the Query
    // page's episode view or a query with a per-episode criterion): unmonitor
    // the matched episodes — and, on criteria that decide per season, their
    // whole seasons — never the series. With no member list there is nothing
    // to act on: the delete would skip, so the unmonitor does too.
    if (action.matchedMediaItemIds.length === 0) {
      logger.warn(
        "Lifecycle",
        `Skipping ${action.actionType} for series "${seriesTitleOf(action.mediaItem)}" — no matched episodes resolved (refusing to unmonitor or delete without them)`,
      );
      return { deletedMemberIds: [], notActedOn: [noMembers(action, "episodes", "unmonitored or deleted")] };
    }
    const scope = await resolveEpisodeScope(session, action);
    await unmonitorEpisodeScope(action, scope);
    client = scope.client;
    deleted = await deleteMatchedEpisodeFiles(
      client, scope.series.id, action.matchedMediaItemIds, seriesTitleOf(action.mediaItem), scope.resolved, session.fileProgress,
    );
  } else {
    await session.update<SonarrSeries>("SONARR", { monitored: false });
    const resolvedSeries = await seriesOf(session);
    client = resolvedSeries.client;
    deleted = await deleteEpisodeFilesForAction(client, resolvedSeries.record.id, action, session.fileProgress);
  }
  if (action.searchAfterAction) {
    // A series search skips unmonitored seasons and episodes, and this action
    // just unmonitored the series — search the episodes acted on by id.
    await client.triggerEpisodeSearch(deleted.arrItemIds);
  }
  return { deletedMemberIds: deleted.deletedMemberIds, deletedBytes: deleted.deletedBytes, notActedOn: deleted.notActedOn };
}

async function executeDeleteLidarr(session: ActionArrSession, action: ActionRecord) {
  const { client, record: artist } = await artistOf(session);
  await refuseSplitArtistDelete(client, artist, action);
  await client.deleteArtist(artist.id, true, action.addImportExclusion);
}

/** How many other ids under one artist title are checked; past it the delete is refused. */
const MAX_SPLIT_ID_CHECKS = 10;

/**
 * Refuses a whole-artist delete when the library holds the artist under
 * another MusicBrainz id that Lidarr resolves to the SAME artist.
 *
 * The artist-scope engine splits an artist title into one group per id when
 * the title carries several (`splitArtistGroupByMbid`) — two different bands
 * called "Nirvana". But one artist can carry two ids too: an id MusicBrainz has
 * since merged (Lidarr answers the old id with the merged artist), or Jellyfin
 * falling back to a track artist's id. Then each group holds part of the
 * artist, its play counts read only that part, and a "not played" rule
 * matching one part would delete the whole artist, the played part included.
 * Nothing in the library can tell the two cases apart; Lidarr can.
 */
async function refuseSplitArtistDelete(
  client: LidarrClient,
  artist: { id: number; artistName: string },
  action: ActionRecord,
): Promise<void> {
  const mbid = action.mediaItem.externalIds.find((e) => e.source === "MUSICBRAINZ")?.externalId;
  const row = await prisma.mediaItem.findUnique({
    where: { id: action.mediaItem.id },
    select: { libraryId: true, parentTitle: true },
  });
  if (!mbid || !row?.parentTitle) return;
  const others = await prisma.mediaItemExternalId.findMany({
    where: {
      source: "MUSICBRAINZ",
      externalId: { not: mbid },
      mediaItem: { libraryId: row.libraryId, type: "MUSIC", parentTitle: row.parentTitle },
    },
    select: { externalId: true },
    distinct: ["externalId"],
    take: MAX_SPLIT_ID_CHECKS + 1,
  });
  if (others.length > MAX_SPLIT_ID_CHECKS) {
    throw new Error(
      `"${row.parentTitle}" is held under more than ${MAX_SPLIT_ID_CHECKS} MusicBrainz artist ids in this library; refusing to delete the artist`,
    );
  }
  for (const { externalId } of others) {
    const other = await client.getArtistByMusicBrainzId(externalId);
    if (other?.id === artist.id) {
      throw new Error(
        `Lidarr resolves MusicBrainz ids ${mbid} and ${externalId} to the same artist ("${artist.artistName}"), ` +
          "but the library holds its tracks under both, so they were evaluated as two artists; refusing to delete it",
      );
    }
  }
}

async function executeUnmonitorDeleteFilesLidarr(session: ActionArrSession, action: ActionRecord): Promise<ActionOutcome> {
  await session.update<LidarrArtist>("LIDARR", { monitored: false });
  const { client, record: artist } = await artistOf(session);
  const deleted = await deleteTrackFilesForAction(client, artist, action, session.fileProgress);
  if (action.searchAfterAction) {
    await client.triggerArtistSearch(artist.id);
  }
  return { deletedMemberIds: deleted.deletedMemberIds, notActedOn: deleted.notActedOn };
}

// --- Episode-level file deletion helper ---

/**
 * Resolve which Sonarr episode files an action should delete.
 *
 * Sonarr file-delete action types are member-scoped (see
 * MEMBER_SCOPED_ACTION_TYPES): they act only on the episodes named by
 * `matchedMediaItemIds`. When that list is empty there is no explicit
 * whole-series signal on the action record to distinguish a genuine
 * whole-series intent from member ids that were lost between scheduling and
 * execution — so we refuse to delete the WHOLE series and skip instead. A
 * stale "delete all episode files" fallback here could wipe an entire series
 * because a few member ids went missing.
 */
/** What a member-scoped file delete actually removed. */
interface MemberFileDeletion {
  /** Our member ids whose files were deleted — what `deletedBytes` counts. */
  deletedMemberIds: string[];
  /** What the deleted files weighed, when Sonarr says (`ActionOutcome.deletedBytes`). */
  deletedBytes?: bigint;
  /** The Arr-side ids of the same members, for a follow-up monitor/search. */
  arrItemIds: number[];
  /** Matched members whose files were left, and why. */
  notActedOn: NotActedOn[];
}

const NOTHING_DELETED: MemberFileDeletion = { deletedMemberIds: [], arrItemIds: [], notActedOn: [] };

async function deleteEpisodeFilesForAction(
  client: SonarrClient,
  seriesId: number,
  action: ActionRecord,
  progress?: FileProgress,
): Promise<MemberFileDeletion> {
  if (action.matchedMediaItemIds.length > 0) {
    return deleteMatchedEpisodeFiles(client, seriesId, action.matchedMediaItemIds, seriesTitleOf(action.mediaItem), undefined, progress);
  }
  // Member-scoped action with no targeted episodes — skip rather than delete
  // the entire series' files. Conservative by design (media deletion pipeline).
  if (actionHonorsMemberIds(action.actionType)) {
    logger.warn(
      "Lifecycle",
      `Skipping ${action.actionType} file deletion for series "${seriesTitleOf(action.mediaItem)}" — no matched episodes resolved (refusing to delete all episode files without a whole-series signal)`,
    );
    return { ...NOTHING_DELETED, notActedOn: [noMembers(action, "episodes", "deleted")] };
  }
  // Non-member-scoped action types should never reach here, but if they do,
  // there is nothing scoped to act on — skip.
  logger.warn(
    "Lifecycle",
    `Skipping ${action.actionType} file deletion for series "${seriesTitleOf(action.mediaItem)}" — no episodes to act on`,
  );
  return { ...NOTHING_DELETED, notActedOn: [noMembers(action, "episodes", "deleted")] };
}

/**
 * The not-acted-on entry for an action that ran with no members to act on
 * (their ids lost, or every one gone since it was scheduled): it changed
 * nothing, and the run's result must not read as a clean success.
 */
function noMembers(action: ActionRecord, members: "episodes" | "tracks", what: string): NotActedOn {
  return {
    title: seriesTitleOf(action.mediaItem),
    reason: `No matched ${members} left to act on — nothing was ${what}`,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whether our episode's air date rules out the Sonarr episode sharing its
 * season/episode numbers. The numbers alone are not an identity: a show the
 * media server orders differently from Sonarr (absolute or DVD order, common
 * for anime) puts a different episode at the same S/E. Two days of slack covers
 * a local date against a UTC one. Silence on either side proves nothing, and
 * the same real title on both overrides it (`episodeTitlesAgree`).
 */
function airDatesContradict(ours: Date | null, sonarrAirDate: string | undefined): boolean {
  if (!ours || !sonarrAirDate) return false;
  const theirs = Date.parse(`${sonarrAirDate}T00:00:00Z`);
  if (Number.isNaN(theirs)) return false;
  return Math.abs(ours.getTime() - theirs) > 2 * DAY_MS;
}

/**
 * A title that names only a position or nothing ("Episode 10", "Part 2",
 * "TBA", "Untitled", "Untitled Episode 3", "Unknown"): it says nothing about
 * which episode, so two of them agreeing proves nothing.
 */
const PLACEHOLDER_EPISODE_TITLE =
  /^(?:(?:episode|ep|chapter|part)\s*)?\d+$|^tb[ad]$|^(?:untitled|unknown|episode)(?:\s+(?:episode|ep))?(?:\s*\d+)?$/;

/**
 * Whether our episode and the Sonarr episode at the same season/episode number
 * carry the same real title (`normalizeTitle`). That outweighs air dates that
 * disagree: two sources often date an episode differently (a pre-emption, a
 * repeat recorded as the premiere), while a different episode at the same
 * number has a different title. A placeholder title proves nothing.
 */
function episodeTitlesAgree(ours: string | null | undefined, theirs: string | undefined): boolean {
  if (!ours || !theirs) return false;
  const a = normalizeTitle(ours);
  return a.length > 0 && a === normalizeTitle(theirs) && !PLACEHOLDER_EPISODE_TITLE.test(a);
}

const formatSE = (season: number, episode: number) =>
  `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;

/** One of our episodes as `resolveSonarrEpisodes` reads it. */
interface ResolvedMember {
  id: string;
  /** The episode's own title (`title` on an episode row). */
  title: string;
  libraryId: string;
  seriesKey: string | null;
  parentTitle: string | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
  originallyAvailableAt: Date | null;
  dedupKey: string | null;
}

/** Our episodes resolved to Sonarr's, by season/episode number checked against air date. */
interface ResolvedSonarrEpisodes {
  /** Our episodes found in the database. */
  members: ResolvedMember[];
  sonarrEpisodes: SonarrEpisode[];
  /** Sonarr episode id → our member id. */
  memberBySonarrId: Map<number, string>;
  /** How many of our episodes were found in the database. */
  found: number;
  unresolved: number;
  /** The members it could not resolve (and those gone from the library), and why. */
  skipped: NotActedOn[];
}

async function resolveSonarrEpisodes(
  client: SonarrClient,
  seriesId: number,
  matchedMediaItemIds: string[],
  /** The show, naming the members gone from the library in `skipped`. */
  showTitle: string,
): Promise<ResolvedSonarrEpisodes> {
  // Look up matched episodes from DB to get season/episode numbers
  const episodes: ResolvedMember[] = await prisma.mediaItem.findMany({
    where: { id: { in: matchedMediaItemIds } },
    select: {
      id: true, title: true, seasonNumber: true, episodeNumber: true, originallyAvailableAt: true,
      // What a season-scoped Unmonitor reads (`wholeSeasonsOf`), so it needs no second lookup.
      libraryId: true, seriesKey: true, parentTitle: true, dedupKey: true,
    },
  });

  if (episodes.length !== matchedMediaItemIds.length) {
    // Some matched IDs no longer exist in the DB (likely removed by a sync between
    // scheduling and execution). Proceed with what's still there — the missing
    // items can't be deleted via Sonarr because we can't resolve their season/episode.
    logger.warn(
      "Lifecycle",
      `Episode lookup mismatch: requested ${matchedMediaItemIds.length} IDs, found ${episodes.length} in DB`
    );
  }

  const sonarrEpisodes = await client.getEpisodes(seriesId);
  const sonarrBySE = new Map(sonarrEpisodes.map((ep) => [`${ep.seasonNumber}:${ep.episodeNumber}`, ep]));

  // Our member for each Sonarr episode it resolved to. Only episodes with both
  // numbers are keyed: a null season/episode would produce "null:null" and
  // either match nothing or match unrelated Sonarr episodes — skip and warn
  // rather than guess.
  const memberBySonarrId = new Map<number, string>();
  const skipped: NotActedOn[] = [];
  if (episodes.length < matchedMediaItemIds.length) {
    const gone = matchedMediaItemIds.length - episodes.length;
    skipped.push({
      title: `${showTitle} — ${gone} episode${gone === 1 ? "" : "s"}`,
      reason: "No longer in the library (removed since the action was scheduled)",
    });
  }
  let unresolved = 0;
  for (const e of episodes) {
    if (e.seasonNumber === null || e.episodeNumber === null) {
      logger.warn(
        "Lifecycle",
        `Skipping episode with null seasonNumber or episodeNumber in matched set for Sonarr series ${seriesId}`
      );
      skipped.push({ title: formatEpisodeTitle(e), reason: "The media server gives it no season or episode number" });
      unresolved++;
      continue;
    }
    const sonarrEp = sonarrBySE.get(`${e.seasonNumber}:${e.episodeNumber}`);
    if (!sonarrEp) {
      skipped.push({ title: formatEpisodeTitle(e), reason: `Sonarr has no ${formatSE(e.seasonNumber, e.episodeNumber)} for this series` });
      unresolved++;
      continue;
    }
    if (airDatesContradict(e.originallyAvailableAt, sonarrEp.airDate)) {
      const se = formatSE(e.seasonNumber, e.episodeNumber);
      const dates = `the media server's air date (${e.originallyAvailableAt!.toISOString().slice(0, 10)}) does not match Sonarr's (${sonarrEp.airDate})`;
      if (!episodeTitlesAgree(e.title, sonarrEp.title)) {
        logger.warn(
          "Lifecycle",
          `Skipping ${se} of Sonarr series ${seriesId}: ${dates}, and the titles ("${e.title}" / "${sonarrEp.title ?? ""}") do not confirm it is the same episode — the two may number the show differently`,
        );
        skipped.push({
          title: formatEpisodeTitle(e),
          reason:
            `The media server and Sonarr may number this show differently: the air dates differ ` +
            `(${e.originallyAvailableAt!.toISOString().slice(0, 10)} / ${sonarrEp.airDate}) and the titles do not match ` +
            `("${e.title}" / "${sonarrEp.title ?? ""}")`,
        });
        unresolved++;
        continue;
      }
      // Same numbers and the same title: one source has the date wrong (a
      // week's pre-emption, say), not a different episode at that number.
      logger.info("Lifecycle", `Matching ${se} of Sonarr series ${seriesId} by its title "${e.title}" although ${dates}`);
    }
    memberBySonarrId.set(sonarrEp.id, e.id);
  }

  return { members: episodes, sonarrEpisodes, memberBySonarrId, found: episodes.length, unresolved, skipped };
}

async function deleteMatchedEpisodeFiles(
  client: SonarrClient,
  seriesId: number,
  matchedMediaItemIds: string[],
  /** The show, naming the members it leaves alone. */
  showTitle: string,
  /** The members already resolved for this action (an Unmonitor & Delete Files that unmonitored them first). */
  alreadyResolved?: ResolvedSonarrEpisodes,
  progress?: FileProgress,
): Promise<MemberFileDeletion> {
  const resolved = alreadyResolved ?? (await resolveSonarrEpisodes(client, seriesId, matchedMediaItemIds, showTitle));
  const { sonarrEpisodes, memberBySonarrId, found, unresolved } = resolved;
  const notActedOn: NotActedOn[] = [...resolved.skipped];
  const memberRow = new Map(resolved.members.map((m) => [m.id, m]));

  if (found > 0 && memberBySonarrId.size === 0) {
    // Recording this as done would report a delete that never happened.
    throw new Error(
      `None of the ${found} matched episode(s) could be matched to an episode in Sonarr series ${seriesId} — nothing was deleted`,
    );
  }

  // One Sonarr file can hold several episodes (S01E01-E02). Delete a file only
  // when EVERY episode it holds is one we matched: deleting it for one member
  // deletes the others too, including an episode that did not match the rule
  // or is protected by an exception (excepted members never reach here).
  const episodesByFile = new Map<number, typeof sonarrEpisodes>();
  for (const ep of sonarrEpisodes) {
    if (!(ep.episodeFileId > 0)) continue;
    const list = episodesByFile.get(ep.episodeFileId) ?? [];
    list.push(ep);
    episodesByFile.set(ep.episodeFileId, list);
  }
  const fileIds: number[] = [];
  const deletedMemberIds: string[] = [];
  const arrItemIds: number[] = [];
  for (const [fileId, holders] of episodesByFile) {
    if (!holders.some((ep) => memberBySonarrId.has(ep.id))) continue;
    const unmatched = holders.filter((ep) => !memberBySonarrId.has(ep.id));
    if (unmatched.length > 0) {
      const others = unmatched.map((ep) => formatSE(ep.seasonNumber, ep.episodeNumber)).join(", ");
      logger.warn(
        "Lifecycle",
        `Skipping episode file ${fileId} of Sonarr series ${seriesId}: it also holds ${others}, which did not match`,
      );
      for (const ep of holders) {
        const member = memberRow.get(memberBySonarrId.get(ep.id) ?? "");
        if (member) notActedOn.push({ title: formatEpisodeTitle(member), reason: `Its file also holds ${others}, which did not match — the file was kept` });
      }
      continue;
    }
    fileIds.push(fileId);
    for (const ep of holders) {
      deletedMemberIds.push(memberBySonarrId.get(ep.id)!);
      arrItemIds.push(ep.id);
    }
  }
  // Matched episodes whose file is already gone are re-searched like the rest.
  for (const [sonarrId] of memberBySonarrId) {
    const ep = sonarrEpisodes.find((x) => x.id === sonarrId)!;
    if (!(ep.episodeFileId > 0)) arrItemIds.push(sonarrId);
  }

  let deletedBytes: bigint | undefined;
  if (fileIds.length > 0) {
    deletedBytes = await episodeFileBytes(client, seriesId, fileIds);
    logger.info("Lifecycle", `Deleting ${fileIds.length} matched episode files (${found} episodes matched${unresolved > 0 ? `, ${unresolved} not found in Sonarr` : ""}) for Sonarr series ${seriesId}`);
    await deleteFilesConfirmed({
      app: "Sonarr",
      what: "episode file",
      fileIds,
      remove: (ids) => client.deleteEpisodeFiles(ids),
      stillPresent: async () =>
        new Set((await client.getEpisodes(seriesId)).map((ep) => ep.episodeFileId).filter((id) => id > 0)),
      onProgress: progress,
    });
  } else {
    logger.warn("Lifecycle", `No episode files deleted for Sonarr series ${seriesId} (${found} episodes matched${unresolved > 0 ? `, ${unresolved} not found in Sonarr` : ""}; none had a file it could delete on its own)`);
  }
  return { deletedMemberIds, deletedBytes, arrItemIds, notActedOn };
}

/** The files' sizes as Sonarr lists them, for the deletion stats alone: undefined when it cannot say. */
async function episodeFileBytes(client: SonarrClient, seriesId: number, fileIds: number[]): Promise<bigint | undefined> {
  try {
    const sizes = new Map((await client.getEpisodeFiles(seriesId)).map((f) => [f.id, f.size]));
    let total = 0;
    for (const id of fileIds) {
      const size = sizes.get(id);
      if (typeof size !== "number") return undefined;
      total += size;
    }
    return freed(total).deletedBytes;
  } catch (error) {
    logger.debug("Lifecycle", `Could not read the episode file sizes of Sonarr series ${seriesId}`, { error: String(error) });
    return undefined;
  }
}

/** An episode-scoped action's members resolved in Sonarr. */
interface EpisodeScope {
  client: SonarrClient;
  series: SonarrSeries;
  /** The Sonarr episode ids of the members that resolved. */
  ids: number[];
  /** The members as resolved — reused by a file delete that follows. */
  resolved: ResolvedSonarrEpisodes;
}

/**
 * The Sonarr episodes of an episode-scoped action's members. Throws when
 * none resolve: recording the action as done would report a change that never
 * happened, and falling back to the series would act on episodes nobody picked.
 * When only some resolve it acts on those and logs the rest, as the file
 * delete does.
 */
async function resolveEpisodeScope(session: ActionArrSession, action: ActionRecord): Promise<EpisodeScope> {
  // An action stored before members were recorded is its own episode.
  const ids = action.matchedMediaItemIds.length > 0 ? action.matchedMediaItemIds : [action.mediaItem.id];
  const { client, record: series } = await seriesOf(session);
  const resolved = await resolveSonarrEpisodes(client, series.id, ids, seriesTitleOf(action.mediaItem));
  const { memberBySonarrId, found, unresolved } = resolved;
  if (found === 0) {
    throw new Error(`None of the ${ids.length} episode(s) to act on are in the library any more — nothing was changed`);
  }
  if (memberBySonarrId.size === 0) {
    throw new Error(
      `None of the ${found} episode(s) to act on could be matched to an episode in Sonarr series "${series.title}" — nothing was changed`,
    );
  }
  const missing = ids.length - memberBySonarrId.size;
  if (missing > 0) {
    logger.warn(
      "Lifecycle",
      `${action.actionType} on "${action.targetTitle}": acting on ${memberBySonarrId.size} of ${ids.length} episode(s) — ` +
        `${unresolved} could not be matched to Sonarr series "${series.title}"` +
        (ids.length > found ? `, ${ids.length - found} are no longer in the library` : ""),
    );
  }
  return { client, series, ids: [...memberBySonarrId.keys()], resolved };
}

/**
 * The seasons of an episode-scoped Unmonitor's members that it unmonitors
 * whole (`ActionRecord.seasonScope`, episode-scope.ts). The show is every
 * library's episodes with a member's `seriesKey` (recomputed for a row that
 * predates it); a season qualifies when:
 *
 *  - every member of it resolved in Sonarr — one that did not (null numbers,
 *    an air date contradicting Sonarr's) means the two may number the show
 *    differently, and Sonarr's season of that number is another one;
 *  - `selected`: every episode of it any library holds is a member, or a copy
 *    of one (same `dedupKey`);
 *  - `matched`: no episode of it is protected by an exception, and each one in
 *    a library the members do not come from (a server the rule set does not
 *    cover) is a copy of a member or of an episode in theirs — the criteria
 *    decide per season, so the rest of the members' libraries match too,
 *    whatever an earlier action of the rule set already covered.
 *
 * An episode no library holds (never downloaded, or deleted) has no say.
 */
async function wholeSeasonsOf(
  members: readonly ResolvedMember[],
  resolvedMemberIds: ReadonlySet<string>,
  mode: SeasonScope,
): Promise<Set<number>> {
  // A member that predates `seriesKey` is keyed from its title and ids, as
  // the listings key it (`resolveSeriesKey`).
  const legacyIds = members.filter((m) => !m.seriesKey).map((m) => m.id);
  const legacyExternalIds = legacyIds.length > 0
    ? await prisma.mediaItemExternalId.findMany({
        where: { mediaItemId: { in: legacyIds } },
        select: { mediaItemId: true, source: true, externalId: true },
      })
    : [];
  const keyOf = (m: ResolvedMember) =>
    resolveSeriesKey({ ...m, externalIds: legacyExternalIds.filter((e) => e.mediaItemId === m.id) });

  const showKeys = new Set<string>();
  const seasons = new Set<number>();
  const failed = new Set<number>();
  for (const m of members) {
    if (m.seasonNumber === null) continue;
    seasons.add(m.seasonNumber);
    const seriesKey = keyOf(m);
    if (!resolvedMemberIds.has(m.id) || !seriesKey) failed.add(m.seasonNumber);
    if (seriesKey) showKeys.add(seriesKey);
  }
  const candidates = new Set([...seasons].filter((s) => !failed.has(s)));
  if (candidates.size === 0) return candidates;

  const rows = await prisma.mediaItem.findMany({
    where: {
      type: "SERIES",
      seasonNumber: { in: [...candidates] },
      // A row that predates the column is keyed from its title and ids below.
      OR: [{ seriesKey: { in: [...showKeys] } }, { seriesKey: null }],
    },
    select: {
      id: true, libraryId: true, seasonNumber: true, dedupKey: true, seriesKey: true, parentTitle: true,
      externalIds: { select: { source: true, externalId: true } },
    },
  });
  const siblings = rows.filter((row) => row.seasonNumber !== null && showKeys.has(resolveSeriesKey(row) ?? ""));

  const memberIds = new Set(members.map((m) => m.id));
  const memberDedupKeys = new Set(members.map((m) => m.dedupKey).filter((k): k is string => !!k));
  const out = new Set<number>();
  if (mode === "selected") {
    for (const ep of siblings) {
      const covered = memberIds.has(ep.id) || (!!ep.dedupKey && memberDedupKeys.has(ep.dedupKey));
      if (!covered) out.add(ep.seasonNumber!);
    }
  } else {
    const owner = await prisma.library.findUnique({
      where: { id: members[0].libraryId },
      select: { mediaServer: { select: { userId: true } } },
    });
    if (!owner?.mediaServer) return new Set();
    const excepted = await findExceptedItemIds(owner.mediaServer.userId, siblings.map((ep) => ep.id));
    const memberLibraries = new Set(members.map((m) => m.libraryId));
    const matchedKeys = new Set(memberDedupKeys);
    for (const ep of siblings) {
      if (memberLibraries.has(ep.libraryId) && ep.dedupKey && !excepted.has(ep.id)) matchedKeys.add(ep.dedupKey);
    }
    for (const ep of siblings) {
      if (excepted.has(ep.id)) out.add(ep.seasonNumber!);
      else if (!memberLibraries.has(ep.libraryId) && !memberIds.has(ep.id) && !(ep.dedupKey && matchedKeys.has(ep.dedupKey))) {
        out.add(ep.seasonNumber!);
      }
    }
  }
  return new Set([...candidates].filter((s) => !out.has(s)));
}

/**
 * Unmonitor an episode-scoped action's episodes. With a season scope
 * (criteria that decide per season), each season `wholeSeasonsOf` passes is
 * unmonitored whole — every episode of it in Sonarr, those the library does
 * not hold included, and then the season itself (through the season pass, so
 * no series validation can refuse it) — so Sonarr stops grabbing what is
 * missing from it. Otherwise only the matched episodes are unmonitored, and
 * every season keeps its flag.
 */
async function unmonitorEpisodeScope(action: ActionRecord, scope: EpisodeScope): Promise<void> {
  const { client, series, ids, resolved } = scope;
  const seasons = action.seasonScope
    ? await wholeSeasonsOf(resolved.members, new Set(resolved.memberBySonarrId.values()), action.seasonScope)
    : new Set<number>();
  const episodeIds = new Set(ids);
  for (const ep of resolved.sonarrEpisodes) if (seasons.has(ep.seasonNumber)) episodeIds.add(ep.id);
  await client.setEpisodesMonitored([...episodeIds], false);
  if (seasons.size === 0) return;
  const monitoredSeasons = (series.seasons ?? [])
    .filter((s) => seasons.has(s.seasonNumber) && s.monitored)
    .map((s) => s.seasonNumber);
  if (monitoredSeasons.length > 0) await client.setSeasonsMonitored(series.id, monitoredSeasons, false);
  logger.info(
    "Lifecycle",
    `${action.actionType} on "${action.targetTitle}": unmonitored season(s) ${[...seasons].sort((a, b) => a - b).join(", ")} ` +
      `of Sonarr series "${series.title}" whole — ${episodeIds.size - ids.length} Sonarr episode(s) besides the ${ids.length} acted on`,
  );
}

async function executeUnmonitorSonarr(session: ActionArrSession, action: ActionRecord): Promise<ActionOutcome> {
  if (!action.episodeScope) {
    await executeUnmonitor(session, "SONARR");
    return {};
  }
  const scope = await resolveEpisodeScope(session, action);
  await unmonitorEpisodeScope(action, scope);
  return { notActedOn: scope.resolved.skipped };
}

async function executeSearchSonarr(session: ActionArrSession, action: ActionRecord): Promise<ActionOutcome> {
  if (!action.episodeScope) {
    await executeSearch(session, "SONARR");
    return {};
  }
  const { client, ids, resolved } = await resolveEpisodeScope(session, action);
  await client.triggerEpisodeSearch(ids);
  return { notActedOn: resolved.skipped };
}

// --- Track-level file deletion helper (Lidarr) ---

/**
 * A track title compared as written: lower-cased, accents and punctuation
 * dropped, but nothing removed. `normalizeTitle` drops anything in brackets,
 * which is right for matching a movie or show to its Arr record and wrong for
 * telling tracks apart — "Song" and "Song (Demo)" on one deluxe album are two
 * files.
 */
function trackTitleKey(title: string | null | undefined): string {
  return (title ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Our track's own MusicBrainz id (recording or release-track), if the sync stored one. */
const TRACK_MBID_SOURCES = new Set(["MBID", "MUSICBRAINZ_TRACK"]);

/**
 * Resolve and delete only the Lidarr track files for the matched tracks.
 *
 * Mirrors the Sonarr `deleteEpisodeFilesForAction` philosophy: Lidarr
 * file-delete actions are member-scoped (see MEMBER_SCOPED_ACTION_TYPES), so
 * they must NOT delete the entire artist. The matched member set is
 * `matchedMediaItemIds` (artist-scope rules), or the action's own
 * `mediaItem.id` when empty (track-scope rules schedule one action per track).
 *
 * Each track resolves to exactly one Lidarr track or to none, by, in order:
 * its MusicBrainz track/recording id; its disc and track number on the one
 * Lidarr album its album title names (with a title that agrees); its exact
 * title on that album. Any ambiguity — two Lidarr albums under one title, two
 * tracks under one key — leaves the track unresolved. There is no title-only
 * fallback across albums: the same song on a live album or a compilation is a
 * different file. Under-deletion is the safe direction for a deletion path.
 */
async function deleteTrackFilesForAction(
  client: LidarrClient,
  artist: { id: number; artistName: string },
  action: ActionRecord,
  progress?: FileProgress,
): Promise<MemberFileDeletion> {
  const memberIds =
    action.matchedMediaItemIds.length > 0
      ? action.matchedMediaItemIds
      : [action.mediaItem.id];

  const tracks = await prisma.mediaItem.findMany({
    where: { id: { in: memberIds }, type: "MUSIC" },
    select: {
      id: true,
      albumTitle: true,
      title: true,
      seasonNumber: true,
      episodeNumber: true,
      externalIds: { select: { source: true, externalId: true } },
    },
  });

  if (tracks.length === 0) {
    logger.warn(
      "Lifecycle",
      `Skipping ${action.actionType} for artist "${artist.artistName}" — no matched tracks resolved (refusing to delete the whole artist)`,
    );
    return {
      ...NOTHING_DELETED,
      notActedOn: [{
        title: `${artist.artistName} — ${memberIds.length} track${memberIds.length === 1 ? "" : "s"}`,
        reason: "No longer in the library (removed since the action was scheduled) — nothing was deleted",
      }],
    };
  }

  const [lidarrTracks, lidarrAlbums] = await Promise.all([
    client.getTracks(artist.id),
    client.getAlbums(artist.id),
  ]);
  const albumsByTitle = new Map<string, number[]>();
  for (const album of lidarrAlbums) {
    const key = normalizeTitle(album.title);
    albumsByTitle.set(key, [...(albumsByTitle.get(key) ?? []), album.id]);
  }
  const tracksByAlbum = new Map<number, LidarrTrack[]>();
  for (const t of lidarrTracks) {
    tracksByAlbum.set(t.albumId, [...(tracksByAlbum.get(t.albumId) ?? []), t]);
  }
  const only = <T,>(list: T[]): T | null => (list.length === 1 ? list[0] : null);

  const resolve = (track: (typeof tracks)[number]): LidarrTrack | null => {
    const mbids = track.externalIds
      .filter((e) => TRACK_MBID_SOURCES.has(e.source))
      .map((e) => e.externalId.toLowerCase());
    if (mbids.length > 0) {
      const byMbid = lidarrTracks.filter((t) =>
        [t.foreignTrackId, t.foreignRecordingId].some((id) => id && mbids.includes(id.toLowerCase())),
      );
      if (byMbid.length > 0) return only(byMbid);
    }
    const albumId = only(albumsByTitle.get(normalizeTitle(track.albumTitle ?? "")) ?? []);
    if (albumId === null) return null;
    const onAlbum = tracksByAlbum.get(albumId) ?? [];
    const title = trackTitleKey(track.title);
    if (track.episodeNumber !== null) {
      const atPosition = onAlbum.filter(
        (t) =>
          Number.parseInt(t.trackNumber ?? "", 10) === track.episodeNumber &&
          (track.seasonNumber === null || t.mediumNumber === undefined || t.mediumNumber === track.seasonNumber),
      );
      const hit = only(atPosition);
      // The position must not contradict the title: a re-ordered edition puts
      // another song at the same number.
      if (hit && normalizeTitle(hit.title) === normalizeTitle(track.title ?? "")) return hit;
    }
    return only(onAlbum.filter((t) => trackTitleKey(t.title) === title));
  };

  const memberByLidarrId = new Map<number, string>();
  const notActedOn: NotActedOn[] = [];
  const trackLabel = (track: (typeof tracks)[number]) => `${artist.artistName} — ${track.title}`;
  if (tracks.length < memberIds.length) {
    const gone = memberIds.length - tracks.length;
    notActedOn.push({
      title: `${artist.artistName} — ${gone} track${gone === 1 ? "" : "s"}`,
      reason: "No longer in the library (removed since the action was scheduled)",
    });
  }
  for (const track of tracks) {
    const hit = resolve(track);
    if (hit) memberByLidarrId.set(hit.id, track.id);
    else {
      notActedOn.push({
        title: trackLabel(track),
        reason: "Lidarr lists no single track it could be matched to (by MusicBrainz id, or disc and track number or title on its album)",
      });
    }
  }
  const trackById = new Map(tracks.map((t) => [t.id, t]));

  // One file per track is the norm, but never delete a file that also backs a
  // track we did not match.
  const holdersByFile = new Map<number, LidarrTrack[]>();
  for (const t of lidarrTracks) {
    if (!t.hasFile || !(t.trackFileId > 0)) continue;
    holdersByFile.set(t.trackFileId, [...(holdersByFile.get(t.trackFileId) ?? []), t]);
  }
  const fileIds: number[] = [];
  const deletedMemberIds: string[] = [];
  const arrItemIds: number[] = [];
  for (const [fileId, holders] of holdersByFile) {
    if (!holders.some((t) => memberByLidarrId.has(t.id))) continue;
    if (holders.some((t) => !memberByLidarrId.has(t.id))) {
      for (const t of holders) {
        const member = trackById.get(memberByLidarrId.get(t.id) ?? "");
        if (member) notActedOn.push({ title: trackLabel(member), reason: "Its file also backs a track that did not match — the file was kept" });
      }
      continue;
    }
    fileIds.push(fileId);
    for (const t of holders) {
      deletedMemberIds.push(memberByLidarrId.get(t.id)!);
      arrItemIds.push(t.id);
    }
  }

  if (fileIds.length === 0) {
    logger.warn(
      "Lifecycle",
      `Skipping ${action.actionType} for artist "${artist.artistName}" — could not correlate any matched track to a Lidarr track file (refusing to delete the whole artist)`,
    );
    if (memberByLidarrId.size === 0) {
      throw new Error(
        `None of the ${tracks.length} matched track(s) could be matched to a track of Lidarr artist "${artist.artistName}" — nothing was deleted`,
      );
    }
    return { ...NOTHING_DELETED, notActedOn };
  }

  logger.info(
    "Lifecycle",
    `Deleting ${fileIds.length} matched track file(s) (${tracks.length} tracks matched, ${tracks.length - memberByLidarrId.size} not found in Lidarr) for Lidarr artist "${artist.artistName}"`,
  );
  await deleteFilesConfirmed({
    app: "Lidarr",
    what: "track file",
    fileIds,
    remove: (ids) => client.deleteTrackFiles(ids),
    stillPresent: async () =>
      new Set((await client.getTracks(artist.id)).filter((t) => t.hasFile && t.trackFileId > 0).map((t) => t.trackFileId)),
    onProgress: progress,
  });
  return { deletedMemberIds, arrItemIds, notActedOn };
}

// --- Monitor & Delete Files executors ---

async function executeMonitorDeleteFilesRadarr(session: ActionArrSession, action: ActionRecord): Promise<ActionOutcome> {
  if (!(await movieOf(session)).record.monitored) {
    await session.update<RadarrMovie>("RADARR", { monitored: true });
  }
  const { client, record: movie } = await movieOf(session);
  const outcome = await deleteMovieFileConfirmed(client, movie, session.fileProgress);
  if (action.searchAfterAction) {
    await client.triggerMovieSearch(movie.id);
  }
  return outcome;
}

async function executeMonitorDeleteFilesSonarr(session: ActionArrSession, action: ActionRecord): Promise<ActionOutcome> {
  if (!(await seriesOf(session)).record.monitored) {
    await session.update<SonarrSeries>("SONARR", { monitored: true });
  }
  const { client, record: series } = await seriesOf(session);
  const deleted = await deleteEpisodeFilesForAction(client, series.id, action, session.fileProgress);
  // Monitoring the series alone leaves the episodes as they were — and Sonarr's
  // "Unmonitor Deleted Episodes" setting unmonitors the ones just deleted — so
  // monitor the episodes acted on, after the delete.
  await client.setEpisodesMonitored(deleted.arrItemIds, true);
  if (action.searchAfterAction) {
    await client.triggerEpisodeSearch(deleted.arrItemIds);
  }
  return { deletedMemberIds: deleted.deletedMemberIds, deletedBytes: deleted.deletedBytes, notActedOn: deleted.notActedOn };
}

async function executeMonitorDeleteFilesLidarr(session: ActionArrSession, action: ActionRecord): Promise<ActionOutcome> {
  if (!(await artistOf(session)).record.monitored) {
    await session.update<LidarrArtist>("LIDARR", { monitored: true });
  }
  const { client, record: artist } = await artistOf(session);
  const deleted = await deleteTrackFilesForAction(client, artist, action, session.fileProgress);
  if (action.searchAfterAction) {
    await client.triggerArtistSearch(artist.id);
  }
  return { deletedMemberIds: deleted.deletedMemberIds, notActedOn: deleted.notActedOn };
}

// --- Delete Files Only executors (no monitor change) ---

async function executeDeleteFilesRadarr(session: ActionArrSession, action: ActionRecord): Promise<ActionOutcome> {
  const { client, record: movie } = await movieOf(session);
  const outcome = await deleteMovieFileConfirmed(client, movie, session.fileProgress);
  if (action.searchAfterAction) {
    await client.triggerMovieSearch(movie.id);
  }
  return outcome;
}

async function executeDeleteFilesSonarr(session: ActionArrSession, action: ActionRecord): Promise<ActionOutcome> {
  const { client, record: series } = await seriesOf(session);
  const deleted = await deleteEpisodeFilesForAction(client, series.id, action, session.fileProgress);
  if (action.searchAfterAction) {
    // By id: a series search skips unmonitored seasons and episodes, and
    // Sonarr may have unmonitored the episodes it just deleted.
    await client.triggerEpisodeSearch(deleted.arrItemIds);
  }
  return { deletedMemberIds: deleted.deletedMemberIds, deletedBytes: deleted.deletedBytes, notActedOn: deleted.notActedOn };
}

async function executeDeleteFilesLidarr(session: ActionArrSession, action: ActionRecord): Promise<ActionOutcome> {
  const { client, record: artist } = await artistOf(session);
  const deleted = await deleteTrackFilesForAction(client, artist, action, session.fileProgress);
  if (action.searchAfterAction) {
    await client.triggerArtistSearch(artist.id);
  }
  return { deletedMemberIds: deleted.deletedMemberIds, notActedOn: deleted.notActedOn };
}

// --- Change Quality Profile / Search executors (every family alike) ---

async function executeChangeQualityProfile(session: ActionArrSession, action: ActionRecord, family: ArrFamily) {
  if (action.targetQualityProfileId == null) {
    throw new Error("No target quality profile configured");
  }
  const { record, adapter } = await session.resolve(family);
  if (record.qualityProfileId === action.targetQualityProfileId) {
    logger.info(
      "Lifecycle",
      `Skipping ${action.actionType} for "${adapter.name(record)}" — already on profile ${action.targetQualityProfileId}`,
    );
    return;
  }
  const updated = await session.update(family, { qualityProfileId: action.targetQualityProfileId });
  if (action.searchAfterAction) {
    const { client } = await session.resolve(family);
    await adapter.search(client, updated);
  }
}

/** Trigger a fresh search for a new copy, no other change. */
async function executeSearch(session: ActionArrSession, family: ArrFamily) {
  const { client, record, adapter } = await session.resolve(family);
  await adapter.search(client, record);
}

// --- Main dispatch ---

export async function executeAction(
  action: ActionRecord,
  /**
   * Optional reporter for the sub-step currently running within this single
   * item (tags → main action). Lets a streaming caller surface the multi-step
   * nature of an action (e.g. "Updating tags" then "Change Quality Profile").
   */
  onStep?: (label: string, fraction?: number) => void,
  /**
   * Shared by every action of one run (`ArrExecutionContext`), so the run
   * reads each instance's family and tags once. Omitted, the call reads for
   * itself.
   */
  ctx: ArrExecutionContext = new ArrExecutionContext(),
): Promise<ActionOutcome> {
  let outcome: ActionOutcome = {};
  const willSearchAfter = action.searchAfterAction && supportsSearchAfter(action.actionType);
  const mainStep = formatActionLabel(action.actionType) + (willSearchAfter ? " → search" : "");
  // A file delete reports how many files are gone (and the share of this
  // item done), so a show with hundreds of files does not sit at one step.
  const fileProgress: FileProgress | undefined = onStep
    ? ({ app, deleted, total, waiting }) =>
        onStep(
          waiting
            ? `${mainStep} — waiting for ${app} to finish deleting (${deleted} of ${total} files deleted)`
            : `${mainStep} — ${deleted} of ${total} files deleted`,
          total > 0 ? deleted / total : undefined,
        )
    : undefined;
  const session = new ActionArrSession(action, ctx, fileProgress);
  logger.info("Lifecycle", `Starting ${action.actionType} for "${action.targetTitle}" (item: ${action.mediaItem.id}, arr: ${action.arrInstanceId ?? "none"}${action.matchedMediaItemIds.length > 0 ? `, ${action.matchedMediaItemIds.length} matched episodes` : ""})`);

  // Execute tag operations before the main action
  if (action.addArrTags.length > 0 || action.removeArrTags.length > 0) {
    onStep?.("Updating tags");
    await executeTagOperations(session, action);
    const tagOps: string[] = [];
    if (action.addArrTags.length > 0) tagOps.push(`+tags: ${action.addArrTags.join(", ")}`);
    if (action.removeArrTags.length > 0) tagOps.push(`-tags: ${action.removeArrTags.join(", ")}`);
    logger.info("Lifecycle", `Tag operations for "${action.targetTitle}": ${tagOps.join("; ")}`);
  }

  // Report the main step. DELETE_FILES / quality-profile actions also trigger a
  // follow-up search inside their executor when searchAfterAction is set, so
  // note that here rather than instrumenting every executor.
  if (action.actionType !== "DO_NOTHING") onStep?.(mainStep);

  switch (action.actionType) {
    case "DO_NOTHING":
      // No-op: record exists for monitoring/reporting purposes
      break;
    case "DELETE_RADARR":
      outcome = await executeDeleteRadarr(session, action);
      break;
    case "DELETE_SONARR":
      outcome = await executeDeleteSonarr(session, action);
      break;
    case "UNMONITOR_RADARR":
      await executeUnmonitor(session, "RADARR");
      break;
    case "UNMONITOR_SONARR":
      outcome = await executeUnmonitorSonarr(session, action);
      break;
    case "UNMONITOR_DELETE_FILES_RADARR":
      outcome = await executeUnmonitorDeleteFilesRadarr(session, action);
      break;
    case "UNMONITOR_DELETE_FILES_SONARR":
      outcome = await executeUnmonitorDeleteFilesSonarr(session, action);
      break;
    case "DELETE_LIDARR":
      await executeDeleteLidarr(session, action);
      break;
    case "UNMONITOR_LIDARR":
      await executeUnmonitor(session, "LIDARR");
      break;
    case "UNMONITOR_DELETE_FILES_LIDARR":
      outcome = await executeUnmonitorDeleteFilesLidarr(session, action);
      break;
    case "MONITOR_DELETE_FILES_RADARR":
      outcome = await executeMonitorDeleteFilesRadarr(session, action);
      break;
    case "MONITOR_DELETE_FILES_SONARR":
      outcome = await executeMonitorDeleteFilesSonarr(session, action);
      break;
    case "MONITOR_DELETE_FILES_LIDARR":
      outcome = await executeMonitorDeleteFilesLidarr(session, action);
      break;
    case "DELETE_FILES_RADARR":
      outcome = await executeDeleteFilesRadarr(session, action);
      break;
    case "DELETE_FILES_SONARR":
      outcome = await executeDeleteFilesSonarr(session, action);
      break;
    case "DELETE_FILES_LIDARR":
      outcome = await executeDeleteFilesLidarr(session, action);
      break;
    case "CHANGE_QUALITY_PROFILE_RADARR":
      await executeChangeQualityProfile(session, action, "RADARR");
      break;
    case "CHANGE_QUALITY_PROFILE_SONARR":
      await executeChangeQualityProfile(session, action, "SONARR");
      break;
    case "CHANGE_QUALITY_PROFILE_LIDARR":
      await executeChangeQualityProfile(session, action, "LIDARR");
      break;
    case "SEARCH_RADARR":
      await executeSearch(session, "RADARR");
      break;
    case "SEARCH_SONARR":
      outcome = await executeSearchSonarr(session, action);
      break;
    case "SEARCH_LIDARR":
      await executeSearch(session, "LIDARR");
      break;
    default:
      throw new Error(`Unknown action type: ${action.actionType}`);
  }

  logger.info(
    "Lifecycle",
    `Executed ${action.actionType} for "${action.targetTitle}"${deletesArrRecord(action.actionType) && action.addImportExclusion ? " (with import exclusion)" : ""}`
  );
  return outcome;
}
