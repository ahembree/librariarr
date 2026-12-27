import { VERSION_SUMMARY_SELECT } from "@/lib/media/versions";
import { prisma } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import type { QueryGroup, QueryDefinition } from "./types";
import { hasArrRules, hasSeerrRules, hasCrossSystemRules, hasSeriesAggregateRules, hasWatchedByUserRules, hasResolutionRules, hasArrayFieldRules, hasStreamCountRules } from "./types";
import { hasUserLastPlayedRules } from "@/lib/conditions";
import { resolveServerFilter } from "@/lib/dedup/server-filter";
import { fetchArrDataForQuery, resolveQueryArrScope } from "./fetch-arr-data";
import { fetchSeerrDataForQuery } from "./fetch-seerr-data";
import type { ProgressEmit, ProgressPhase } from "@/lib/progress/types";
import type { ArrDataMap, ArrMetadata, SeerrDataMap, SeerrMetadata } from "@/lib/rules/lifecycle-engine";
import { evaluateRuleGroupsInMemory, lookupSeerrMeta } from "@/lib/rules/lifecycle-engine";
import {
  aggregateEpisodesIntoSeries,
  serializeSeriesAggregateForEval,
  episodesMatchingIndividually,
  readsEpisodeValues,
  type AggregableEpisode,
} from "@/lib/conditions";
import {
  hasWildcardRules, hasCustomFormatScoreRules, hasStreamRules,
  hasSeasonsBehindLatestRules,
  hasCreditRules,
  hasRequesterWatchRules,
} from "@/lib/conditions/helpers";
import { attachSeasonsBehindLatest } from "@/lib/conditions/episode-fields";
import { attachCreditKeys } from "@/lib/people/credit-values";
import { attachTitlePlays } from "@/lib/conditions/title-plays";
import { ruleToWhere } from "@/lib/conditions/where-builder";
import { fetchCrossSystemData } from "@/lib/conditions/cross-system-data";
import { hasStreamQueryInMemoryRules } from "@/lib/conditions/stream-query-where";
import { buildGroupConditions, buildGroupConditionsPreFilter } from "@/lib/conditions/group-composition";
import { COMPLETED_PLAY_FILTER } from "@/lib/media/watch-completion";

// Phase 1 rule → WHERE conversion is shared with the lifecycle rule engine via
// `ruleToWhere` in where-builder.ts (the two engines' field classifiers resolve
// to the same sets). So are the `has*Rules` gates (`conditions/helpers.ts`,
// `hasStreamQueryInMemoryRules` in stream-query-where.ts).

export interface QueryResult {
  items: Array<Record<string, unknown>>;
  pagination: {
    page: number;
    limit: number;
    hasMore: boolean;
    total: number;
  };
  /** Why part of the query's scope was left out (e.g. a media type whose Arr
   *  criteria have no enabled Arr server to answer them). */
  warnings?: string[];
}

const ITEM_SELECT = {
  id: true,
  title: true,
  parentTitle: true,
  seriesKey: true,
  year: true,
  type: true,
  seasonNumber: true,
  episodeNumber: true,
  summary: true,
  resolution: true,
  dynamicRange: true,
  videoCodec: true,
  videoBitDepth: true,
  videoFrameRate: true,
  videoBitrate: true,
  aspectRatio: true,
  audioCodec: true,
  audioChannels: true,
  audioProfile: true,
  container: true,
  fileSize: true,
  edition: true,
  versionCount: true,
  versions: VERSION_SUMMARY_SELECT,
  duration: true,
  playCount: true,
  lastPlayedAt: true,
  addedAt: true,
  originallyAvailableAt: true,
  contentRating: true,
  rating: true,
  ratingImage: true,
  audienceRating: true,
  audienceRatingImage: true,
  imdbRating: true,
  tmdbRating: true,
  rtCriticRating: true,
  rtAudienceRating: true,
  isWatchlisted: true,
  genres: true,
  studio: true,
  dedupKey: true,
  library: {
    select: {
      title: true,
      mediaServer: { select: { id: true, name: true, type: true } },
    },
  },
} as const;

/** Full select for in-memory evaluation — includes labels and externalIds (streams: see below) */
const ITEM_SELECT_FULL = {
  ...ITEM_SELECT,
  labels: true,
  countries: true,
  audioSamplingRate: true,
  audioBitrate: true,
  ratingCount: true,
  libraryId: true,
  parentSummary: true,
  // Condition fields Phase 2 reads: an unselected column reads as null and
  // diverges from Phase 1 (e.g. `videoProfile notMatchesWildcard` would match
  // every item).
  albumTitle: true,
  videoProfile: true,
  scanType: true,
  externalIds: { select: { source: true, externalId: true } },
};

/** An item's streams, for the rules that read them (`hasStreamRules`). */
const STREAMS_SELECT = {
  select: {
    streamType: true, language: true, languageCode: true, codec: true,
    profile: true, bitrate: true, isDefault: true, displayTitle: true,
    extendedDisplayTitle: true, channels: true, samplingRate: true,
    audioChannelLayout: true, bitDepth: true, width: true, height: true,
    frameRate: true, scanType: true, videoRangeType: true, forced: true,
    colorPrimaries: true, colorRange: true, chromaSubsampling: true,
  },
} as const;

/**
 * Build a full-select object, optionally including the `streams` and
 * `watchHistory` relations. Streams are read only by stream fields and stream
 * queries — the rows a query returns never show them, and every other rule
 * reads columns — so they are loaded only for a query with such a rule (as
 * the lifecycle engine does), not for every query evaluated in memory (any
 * Arr, Seerr, wildcard, resolution or genre criterion). `watchHistory` is only
 * meaningful when a `watchedByUser` rule is present; joining it
 * unconditionally costs O(plays) per query on large libraries.
 */
function buildItemSelectFull(groups: QueryGroup[]) {
  return {
    ...ITEM_SELECT_FULL,
    ...(hasStreamRules(groups) ? { streams: STREAMS_SELECT } : {}),
    ...(hasWatchedByUserRules(groups) ? { watchHistory: WATCH_HISTORY_SELECT } : {}),
  };
}

const WATCH_HISTORY_SELECT = {
  // Phase 2 must see the same rows Phase 1 filtered on, or a
  // `watchedByUser` rule matches a different set depending on
  // whether something else forced in-memory re-evaluation.
  where: COMPLETED_PLAY_FILTER,
  select: { serverUsername: true, watchedAt: true },
} as const;

/** Build the shared WHERE clause from a query definition and resolved server IDs */
function buildBaseWhere(
  definition: QueryDefinition,
  effectiveServerIds: string[],
  usePreFilter: boolean,
): Prisma.MediaItemWhereInput {
  const { mediaTypes, groups } = definition;

  const where: Prisma.MediaItemWhereInput = {
    library: { mediaServerId: { in: effectiveServerIds } },
  };

  if (mediaTypes.length > 0) {
    where.type = { in: mediaTypes };
  }

  if (groups.length > 0) {
    // When Phase 2 will run, the rule WHERE is only a pre-filter and must be
    // a SUPERSET of the in-memory result: dropped {} clauses in OR position
    // (arr/seerr/wildcard/stream-count/resolution rules) would otherwise
    // exclude rows Phase 2 should see (EXTERNAL-aware composition).
    const conditions = usePreFilter
      ? buildGroupConditionsPreFilter(groups, ruleToWhere)
      : buildGroupConditions(groups, ruleToWhere);
    if (Object.keys(conditions).length > 0) {
      where.AND = [conditions];
    }
  }

  return where;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function serializeItem(item: any): Record<string, unknown> {
  return {
    ...item,
    fileSize: item.fileSize?.toString() ?? null,
    servers: [
      {
        serverId: item.library.mediaServer!.id,
        serverName: item.library.mediaServer!.name,
        serverType: item.library.mediaServer!.type,
      },
    ],
  };
}

/** Sort combined result items in memory */
function sortCombinedResults(
  items: Array<Record<string, unknown>>,
  sortBy: string,
  sortOrder: "asc" | "desc",
): void {
  const dir = sortOrder === "desc" ? -1 : 1;
  // fileSize is serialized to a string (it's a BigInt column), so compare it
  // numerically — otherwise "2000000000" (2 GB) sorts above "15000000000"
  // (15 GB) lexicographically, breaking "largest files" style queries on the
  // grouped/combined path.
  const numeric = sortBy === "fileSize";
  items.sort((a, b) => {
    const aVal = a[sortBy];
    const bVal = b[sortBy];
    if (aVal == null && bVal == null) return 0;
    if (aVal == null) return 1; // nulls last
    if (bVal == null) return -1;
    if (numeric) {
      return (Number(aVal) - Number(bVal)) * dir;
    }
    if (typeof aVal === "string" && typeof bVal === "string") {
      return aVal.localeCompare(bVal) * dir;
    }
    if (typeof aVal === "number" && typeof bVal === "number") {
      return (aVal - bVal) * dir;
    }
    return String(aVal).localeCompare(String(bVal)) * dir;
  });
}

interface SeriesGroupRow {
  group_key: string;
  title: string;
  id: string;
  matchedEpisodes: number;
  seasonCount: number;
  fileSize: string;
  lastPlayedAt: Date | null;
  addedAt: Date | null;
  year: number | null;
  /** Plays of every matched episode, summed. */
  playCount: number;
  /** Every server holding a matched episode. */
  servers: Array<{ serverId: string; serverName: string; serverType: string }>;
  summary: string | null;
  genres: unknown;
  studio: string | null;
  contentRating: string | null;
  rating: number | null;
  ratingImage: string | null;
  audienceRating: number | null;
  audienceRatingImage: string | null;
}

/**
 * Group matching SERIES episodes by show (`seriesKey`).
 * Returns one row per show with aggregate data.
 * If preFilteredIds is provided, uses those directly instead of querying.
 */
async function groupSeriesEpisodes(
  where: Prisma.MediaItemWhereInput,
  preFilteredIds?: string[],
  options: ExecuteQueryOptions = {},
): Promise<Array<Record<string, unknown>>> {
  let ids: string[];

  if (preFilteredIds) {
    ids = preFilteredIds;
  } else {
    const seriesWhere: Prisma.MediaItemWhereInput = {
      ...where,
      type: "SERIES",
      seriesKey: { not: null },
    };

    const matchingIds = await prisma.mediaItem.findMany({
      where: seriesWhere,
      select: { id: true },
    });

    if (matchingIds.length === 0) return [];
    ids = matchingIds.map((m) => m.id);
  }

  if (ids.length === 0) return [];

  // One copy of each episode, when asked: the matched copies of one episode
  // (one `dedupKey`) on several servers reduced to the canonical one, else the
  // lowest id. Every figure below then counts the episode once, as the
  // deduplicated stats do; `servers` is still read over every matched copy.
  const countedIds = options.oneCopyPerEpisode ? await oneCopyOfEachEpisode(ids) : ids;

  // Step 2: Group by seriesKey via raw SQL
  const rows = await prisma.$queryRaw<SeriesGroupRow[]>`
    SELECT
      mi."seriesKey" as group_key,
      MIN(mi."parentTitle") as title,
      (array_agg(mi.id ORDER BY mi."seasonNumber" NULLS LAST, mi."episodeNumber" NULLS LAST))[1] as id,
      COUNT(*)::int as "matchedEpisodes",
      COUNT(DISTINCT mi."seasonNumber")::int as "seasonCount",
      COALESCE(SUM(mi."fileSize"), 0)::text as "fileSize",
      MAX(mi."lastPlayedAt") as "lastPlayedAt",
      MAX(mi."addedAt") as "addedAt",
      MIN(mi.year) FILTER (WHERE mi.year IS NOT NULL) as year,
      COALESCE(SUM(mi."playCount"), 0)::int as "playCount",
      jsonb_agg(DISTINCT jsonb_build_object('serverId', ms.id, 'serverName', ms.name, 'serverType', ms.type)) as servers,
      COALESCE(
        (array_agg(mi."parentSummary" ORDER BY mi."seasonNumber", mi."episodeNumber") FILTER (WHERE mi."parentSummary" IS NOT NULL))[1],
        (array_agg(mi."summary" ORDER BY mi."seasonNumber", mi."episodeNumber") FILTER (WHERE mi."summary" IS NOT NULL))[1]
      ) as summary,
      (array_agg(mi."genres" ORDER BY mi."seasonNumber", mi."episodeNumber") FILTER (WHERE mi."genres" IS NOT NULL))[1] as genres,
      (array_agg(mi."studio" ORDER BY mi."seasonNumber", mi."episodeNumber") FILTER (WHERE mi."studio" IS NOT NULL))[1] as studio,
      (array_agg(mi."contentRating" ORDER BY mi."seasonNumber", mi."episodeNumber") FILTER (WHERE mi."contentRating" IS NOT NULL))[1] as "contentRating",
      (array_agg(mi."rating" ORDER BY mi."seasonNumber", mi."episodeNumber") FILTER (WHERE mi."rating" IS NOT NULL))[1] as rating,
      (array_agg(mi."ratingImage" ORDER BY mi."seasonNumber", mi."episodeNumber") FILTER (WHERE mi."ratingImage" IS NOT NULL))[1] as "ratingImage",
      (array_agg(mi."audienceRating" ORDER BY mi."seasonNumber", mi."episodeNumber") FILTER (WHERE mi."audienceRating" IS NOT NULL))[1] as "audienceRating",
      (array_agg(mi."audienceRatingImage" ORDER BY mi."seasonNumber", mi."episodeNumber") FILTER (WHERE mi."audienceRatingImage" IS NOT NULL))[1] as "audienceRatingImage"
    FROM "MediaItem" mi
    JOIN "Library" l ON mi."libraryId" = l.id
    JOIN "MediaServer" ms ON l."mediaServerId" = ms.id
    WHERE mi.id = ANY(${countedIds})
      AND mi."seriesKey" IS NOT NULL
    GROUP BY mi."seriesKey"
  `;
  const allServers = countedIds === ids ? null : await serversBySeries(ids);

  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    parentTitle: null,
    // The group's series identity — carried so downstream consumers (the
    // ad-hoc query-actions route) group a show's episodes by identity, not by
    // the ambiguous title, and so two same-titled shows stay distinct.
    seriesKey: r.group_key,
    year: r.year,
    type: "SERIES",
    seasonNumber: null,
    episodeNumber: null,
    resolution: null,
    dynamicRange: null,
    videoCodec: null,
    videoBitDepth: null,
    videoFrameRate: null,
    videoBitrate: null,
    aspectRatio: null,
    audioCodec: null,
    audioChannels: null,
    audioProfile: null,
    container: null,
    fileSize: r.fileSize,
    duration: null,
    playCount: r.playCount,
    lastPlayedAt: r.lastPlayedAt?.toISOString() ?? null,
    addedAt: r.addedAt?.toISOString() ?? null,
    originallyAvailableAt: null,
    contentRating: r.contentRating,
    rating: r.rating,
    ratingImage: r.ratingImage,
    audienceRating: r.audienceRating,
    audienceRatingImage: r.audienceRatingImage,
    // A show's per-provider scores would be one episode's.
    imdbRating: null,
    tmdbRating: null,
    rtCriticRating: null,
    rtAudienceRating: null,
    summary: r.summary,
    genres: r.genres as string[] | null,
    studio: r.studio,
    dedupKey: null,
    matchedEpisodes: r.matchedEpisodes,
    seasonCount: r.seasonCount,
    // By name, ties by id — the order the library listings use.
    servers: [...(allServers?.get(r.group_key) ?? r.servers)].sort(
      (a, b) => a.serverName.localeCompare(b.serverName) || a.serverId.localeCompare(b.serverId),
    ),
    library: null,
  }));
}

/**
 * Of `ids`, one per episode: where several share a `dedupKey` (copies of one
 * episode on several servers), the canonical copy, else the lowest id. A row
 * with no key stands for itself.
 */
async function oneCopyOfEachEpisode(ids: string[]): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT ON (COALESCE(mi."dedupKey", mi.id)) mi.id
    FROM "MediaItem" mi
    WHERE mi.id = ANY(${ids})
    ORDER BY COALESCE(mi."dedupKey", mi.id), mi."dedupCanonical" DESC, mi.id
  `;
  return rows.map((r) => r.id);
}

/** Every server holding one of `ids`, per show (`seriesKey`). */
async function serversBySeries(ids: string[]): Promise<Map<string, SeriesGroupRow["servers"]>> {
  const rows = await prisma.$queryRaw<{ group_key: string; servers: SeriesGroupRow["servers"] }[]>`
    SELECT mi."seriesKey" as group_key,
      jsonb_agg(DISTINCT jsonb_build_object('serverId', ms.id, 'serverName', ms.name, 'serverType', ms.type)) as servers
    FROM "MediaItem" mi
    JOIN "Library" l ON mi."libraryId" = l.id
    JOIN "MediaServer" ms ON l."mediaServerId" = ms.id
    WHERE mi.id = ANY(${ids})
      AND mi."seriesKey" IS NOT NULL
    GROUP BY mi."seriesKey"
  `;
  return new Map(rows.map((r) => [r.group_key, r.servers]));
}

/** How `executeQuery` folds what it matched. */
export interface ExecuteQueryOptions {
  /**
   * A grouped show row counts each episode once: of an episode's matched
   * copies on several servers (one `dedupKey`), only the canonical one (else
   * the lowest id) feeds the show's size, plays, episode and season counts and
   * dates. The Query page lists every copy and sums them; the AI assistant's
   * `search_media`, whose figures must agree with the deduplicated stats
   * (`computeLibraryStats`' `seriesSize`), asks for this when dedup is on.
   */
  oneCopyPerEpisode?: boolean;
}

// How often (in items) the in-memory evaluation loop reports sub-progress.
// Coarse enough to avoid flooding the stream, fine enough to feel live.
const EVAL_PROGRESS_INTERVAL = 250;

/**
 * Execute a query definition and return paginated results.
 */
export async function executeQuery(
  definition: QueryDefinition,
  userId: string,
  page: number = 1,
  limit: number = 50,
  onProgress?: ProgressEmit,
  options: ExecuteQueryOptions = {},
): Promise<QueryResult> {
  // Arr criteria are judged per media type against that type's selected Arr
  // server. A type with none (or a disabled one) has no Arr data, so a rule
  // like "Found In Arr = false" would match every item of it: leave the type
  // out and say so, rather than return a whole library as matching.
  if (hasArrRules(definition.groups)) {
    const scope = await resolveQueryArrScope(userId, definition.arrServerIds, definition.mediaTypes);
    if (scope.unevaluable.length > 0) {
      // Only a type the query could have returned is worth a warning: with
      // every type in scope, a user with no music library and no Lidarr would
      // otherwise be told on every run that music was left out.
      const presentTypes = await libraryTypesInScope(userId, definition.serverIds);
      const warnings = scope.unevaluable.filter((u) => presentTypes.has(u.type)).map((u) => u.reason);
      if (scope.evaluable.length === 0) {
        return {
          items: [],
          pagination: { page, limit, hasMore: false, total: 0 },
          ...(warnings.length > 0 && { warnings }),
        };
      }
      const result = await runQueryDefinition(
        { ...definition, mediaTypes: scope.evaluable }, userId, page, limit, onProgress, options,
      );
      return warnings.length > 0 ? { ...result, warnings: [...(result.warnings ?? []), ...warnings] } : result;
    }
  }
  return runQueryDefinition(definition, userId, page, limit, onProgress, options);
}

/** The media types of the enabled libraries a query over `serverIds` searches. */
async function libraryTypesInScope(userId: string, serverIds: string[]): Promise<Set<string>> {
  const libraries = await prisma.library.findMany({
    where: {
      enabled: true,
      mediaServer: { userId, enabled: true, ...(serverIds.length > 0 && { id: { in: serverIds } }) },
    },
    select: { type: true },
    distinct: ["type"],
  });
  return new Set(libraries.map((l) => l.type));
}

async function runQueryDefinition(
  definition: QueryDefinition,
  userId: string,
  page: number,
  limit: number,
  onProgress: ProgressEmit | undefined,
  options: ExecuteQueryOptions,
): Promise<QueryResult> {
  const { mediaTypes, serverIds: requestedServerIds, groups, sortBy, sortOrder } = definition;

  // Announce the phases this run will execute so the UI can render a stepper.
  const willFetchArr = !!(hasArrRules(groups) && definition.arrServerIds &&
    (definition.arrServerIds.radarr || definition.arrServerIds.sonarr || definition.arrServerIds.lidarr));
  const willFetchSeerr = hasSeerrRules(groups);
  const willEvaluate = willFetchArr || willFetchSeerr || hasWildcardRules(groups) ||
    hasStreamQueryInMemoryRules(groups) || hasCrossSystemRules(groups) || hasArrRules(groups) ||
    hasSeerrRules(groups) || hasSeriesAggregateRules(groups) || hasResolutionRules(groups) ||
    hasArrayFieldRules(groups) || hasUserLastPlayedRules(groups) || hasStreamCountRules(groups) || hasSeasonsBehindLatestRules(groups) || hasCreditRules(groups);
  const phases: ProgressPhase[] = [
    { key: "servers", label: "Resolving servers" },
    ...(willFetchArr ? [{ key: "arr", label: "Fetching Arr metadata" }] : []),
    ...(willFetchSeerr ? [{ key: "seerr", label: "Fetching Seerr metadata" }] : []),
    { key: "query", label: "Querying library" },
    ...(willEvaluate ? [{ key: "evaluate", label: "Evaluating rules" }] : []),
    { key: "finalize", label: "Finalizing" },
  ];
  onProgress?.({ type: "plan", phases });

  // Resolve server filter
  onProgress?.({ type: "phase", key: "servers" });
  const sf = await resolveServerFilter(userId, null);
  if (!sf) {
    return { items: [], pagination: { page, limit, hasMore: false, total: 0 } };
  }

  const effectiveServerIds = requestedServerIds.length > 0
    ? sf.serverIds.filter((id) => requestedServerIds.includes(id))
    : sf.serverIds;

  if (effectiveServerIds.length === 0) {
    return { items: [], pagination: { page, limit, hasMore: false, total: 0 } };
  }

  // Fetch Arr data if query uses Arr rules and servers are selected
  const needsArr = hasArrRules(groups) && definition.arrServerIds &&
    (definition.arrServerIds.radarr || definition.arrServerIds.sonarr || definition.arrServerIds.lidarr);
  // Adapts a phase key into a 0..1 fraction reporter that emits phase events,
  // so the fetchers can drive determinate sub-progress within their phase.
  const phaseReporter = (key: string) =>
    onProgress ? (f: number) => onProgress({ type: "phase", key, fraction: f }) : undefined;

  let arrDataByType: Record<string, ArrDataMap> | undefined;
  if (needsArr) {
    onProgress?.({ type: "phase", key: "arr", fraction: 0 });
    arrDataByType = await fetchArrDataForQuery(userId, definition.arrServerIds!, mediaTypes, phaseReporter("arr"), {
      // Radarr's /moviefile sweep, only for a query filtering on the score.
      customFormatScores: hasCustomFormatScoreRules(groups),
    });
  }

  // Fetch Seerr data (every enabled instance) if the query uses Seerr rules
  let seerrDataByType: Record<string, SeerrDataMap> | undefined;
  if (willFetchSeerr) {
    onProgress?.({ type: "phase", key: "seerr", fraction: 0 });
    seerrDataByType = await fetchSeerrDataForQuery(userId, mediaTypes, phaseReporter("seerr"));
  }

  // Determine if we need unified in-memory evaluation
  const hasCrossSystem = hasCrossSystemRules(groups);
  const needsFullInMemoryEval = !!arrDataByType || !!seerrDataByType || hasWildcardRules(groups) || hasStreamQueryInMemoryRules(groups) || hasCrossSystem || hasArrRules(groups) || hasSeerrRules(groups) || hasSeriesAggregateRules(groups) || hasResolutionRules(groups) || hasArrayFieldRules(groups) || hasUserLastPlayedRules(groups) || hasStreamCountRules(groups) || hasSeasonsBehindLatestRules(groups) || hasCreditRules(groups);

  // Build base WHERE (includes type filter + conditions). Built AFTER the
  // in-memory decision so pre-filter (superset) composition applies when
  // Phase 2 runs.
  const where = buildBaseWhere(definition, effectiveServerIds, needsFullInMemoryEval);

  const seriesInScope = mediaTypes.length === 0 || mediaTypes.includes("SERIES");
  const groupSeries = seriesInScope && !definition.includeEpisodes;

  // Episode view (`includeEpisodes`) + a series-aggregate rule: the ungrouped
  // path evaluates the aggregate field per-episode (reads NULL → wrong/empty
  // matches, and breaks the /api/query/actions member re-resolution). Resolve
  // surviving series via aggregation and return their episodes instead.
  if (!groupSeries && seriesInScope && definition.includeEpisodes && hasSeriesAggregateRules(groups)) {
    return executeEpisodesWithSeriesAggregate(
      definition, effectiveServerIds, groups, sortBy, sortOrder, page, limit,
      arrDataByType, seerrDataByType, onProgress,
    );
  }

  if (!groupSeries) {
    // Ungrouped path
    return executeUngrouped(where, groups, sortBy, sortOrder, page, limit, arrDataByType, seerrDataByType, onProgress);
  }

  onProgress?.({ type: "phase", key: "query" });

  // Grouped series path: combine grouped shows with flat non-series items
  const flatTypes = mediaTypes.length === 0
    ? ["MOVIE", "MUSIC"] as const
    : mediaTypes.filter((t) => t !== "SERIES");
  const hasFlatTypes = flatTypes.length > 0;

  const selectToUse = needsFullInMemoryEval ? buildItemSelectFull(groups) : ITEM_SELECT;

  // Run queries in parallel
  const flatWhere: Prisma.MediaItemWhereInput = { ...where, type: { in: [...flatTypes] } };

  // For grouped series with external/wildcard filtering: use unified evaluation
  // For series-aggregate rules: aggregate episodes into series first, then evaluate
  let groupedShowsPromise: Promise<Array<Record<string, unknown>>>;
  if (hasSeriesAggregateRules(groups)) {
    groupedShowsPromise = aggregateSeriesAndFilter(effectiveServerIds, groups, arrDataByType, seerrDataByType, options);
  } else if (needsFullInMemoryEval) {
    groupedShowsPromise = filterAndGroupSeriesEpisodes(where, groups, arrDataByType, seerrDataByType, options);
  } else {
    groupedShowsPromise = groupSeriesEpisodes(where, undefined, options);
  }

  const [flatItems, groupedShows] = await Promise.all([
    hasFlatTypes
      ? prisma.mediaItem.findMany({ where: flatWhere, select: selectToUse })
      : Promise.resolve([]),
    groupedShowsPromise,
  ]);

  // Serialize flat items
  let serializedFlat = flatItems.map(serializeItem);

  // Unified in-memory evaluation for flat items (handles ALL rules with correct AND/OR logic)
  if (needsFullInMemoryEval) {
    onProgress?.({ type: "phase", key: "evaluate", fraction: 0 });
    let crossSystemData: Map<string, { serverCount: number; matchedRuleSets: string[]; hasPendingAction: boolean }> | undefined;
    if (hasCrossSystem) {
      crossSystemData = await fetchCrossSystemData(serializedFlat.map((i) => i.id as string));
    }
    // The people criteria: the movies' own credits (the shows' episodes get
    // theirs on the grouped paths).
    if (hasCreditRules(groups)) await attachCreditKeys(serializedFlat, groups);
    if (hasRequesterWatchRules(groups)) await attachTitlePlays(serializedFlat);
    const flatTotal = serializedFlat.length;
    let evaluated = 0;
    serializedFlat = serializedFlat.filter((item) => {
      if (crossSystemData) {
        const crossData = crossSystemData.get(item.id as string);
        if (crossData) {
          item.serverCount = crossData.serverCount;
          item.matchedRuleSets = crossData.matchedRuleSets;
          item.hasPendingAction = crossData.hasPendingAction;
        }
      }
      const { arrMeta, seerrMeta } = lookupExternalMeta(item, arrDataByType, seerrDataByType);
      const keep = evaluateAllQueryRulesInMemory(groups, item, arrMeta, seerrMeta);
      if (onProgress && ++evaluated % EVAL_PROGRESS_INTERVAL === 0) {
        onProgress({ type: "phase", key: "evaluate", fraction: evaluated / flatTotal });
      }
      return keep;
    });
  }

  onProgress?.({ type: "phase", key: "finalize" });

  // Combine
  const combined: Array<Record<string, unknown>> = [...serializedFlat, ...groupedShows];
  sortCombinedResults(combined, sortBy, sortOrder);

  const total = combined.length;
  if (limit === 0) {
    return { items: combined, pagination: { page: 1, limit: 0, hasMore: false, total } };
  }
  const offset = (page - 1) * limit;
  const paged = combined.slice(offset, offset + limit);
  const hasMore = total > page * limit;

  return {
    items: paged,
    pagination: { page, limit, hasMore, total },
  };
}

/**
 * For series queries that reference series-aggregate fields
 * (`watchedEpisodePercentage`, `availableEpisodeCount`, etc.): fetch ALL
 * episodes for the relevant SERIES libraries (with NO rule-level WHERE) and
 * aggregate them into one record per series. Aggregates must be computed over
 * every episode of a series, not over the subset that happens to satisfy
 * other rules, otherwise counts and percentages are skewed.
 *
 * Every other criterion is per episode: a show survives when at least one of
 * its episodes passes on its own, with the aggregates carried over as
 * series-level constants (`episodesMatchingIndividually`, the selection
 * `evaluateSeriesScope` makes with series scope off), and only those episodes
 * survive. The show's aggregate record is no gate — it reads episode-level
 * fields (resolution, fileSize, …) off its representative episode, so a show
 * whose first episode is 1080p and the rest 4K would never pass "Resolution =
 * 4K". Both views list the episodes that matched — the episode view as rows,
 * the grouped view as each show's matched episodes — and the query-actions
 * route acts on those. Whole shows are acted on where the action itself is
 * whole-show (Delete from Sonarr, quality profile, grouped Unmonitor / Search).
 */
async function computeAggregateSurvivingEpisodeIds(
  effectiveServerIds: string[],
  groups: QueryGroup[],
  arrDataByType?: Record<string, ArrDataMap>,
  seerrDataByType?: Record<string, SeerrDataMap>,
): Promise<string[]> {
  const seriesWhere: Prisma.MediaItemWhereInput = {
    type: "SERIES",
    parentTitle: { not: null },
    library: { mediaServerId: { in: effectiveServerIds } },
  };

  const episodes = await prisma.mediaItem.findMany({
    where: seriesWhere,
    select: buildItemSelectFull(groups),
  });

  if (episodes.length === 0) return [];
  // The requester criteria: before the shows are built, whose records take
  // their episodes' plays.
  if (hasRequesterWatchRules(groups)) await attachTitlePlays(episodes);

  const aggregates = aggregateEpisodesIntoSeries(
    episodes as unknown as AggregableEpisode[],
    { includeStreams: hasStreamRules(groups) },
  );
  // Cross-system fields, each episode's own (the selection is per episode).
  const crossSystem = hasCrossSystemRules(groups)
    ? await fetchCrossSystemData(episodes.map((ep) => ep.id))
    : undefined;

  // Seasons Behind Latest has no column: measured per episode before the
  // per-episode pass below, as the lifecycle engine measures it.
  if (hasSeasonsBehindLatestRules(groups)) await attachSeasonsBehindLatest(episodes);
  // The people criteria, likewise: each episode's own credits and its show's cast.
  if (hasCreditRules(groups)) await attachCreditKeys(episodes, groups);
  const episodeById = new Map(
    (episodes as unknown as Array<Record<string, unknown> & { id: string }>).map((ep) => [ep.id, ep]),
  );
  // Whether a criterion reads a value an episode holds on its own; when none
  // does (aggregates, Arr, Seerr only) a show is evaluated once.
  const perEpisode = readsEpisodeValues(groups);
  const survivingIds: string[] = [];
  for (const series of aggregates) {
    // The show's aggregates (and its external ids, for the series-level Arr /
    // Seerr record).
    const item = serializeSeriesAggregateForEval(series);
    const { arrMeta, seerrMeta } = lookupExternalMeta(
      item, arrDataByType, seerrDataByType,
    );
    // Each episode as the per-episode paths read it (its own row and
    // cross-system values), with the series aggregates as constants, lowest id
    // first. Same arr/seerr meta: correlation is series-level.
    survivingIds.push(...episodesMatchingIndividually(
      series.memberIds.map((id) => episodeById.get(id)!),
      item,
      (ep, seriesFields) =>
        evaluateAllQueryRulesInMemory(groups, { ...ep, ...crossSystem?.get(ep.id), ...seriesFields }, arrMeta, seerrMeta),
      perEpisode,
    ));
  }

  return survivingIds;
}

async function aggregateSeriesAndFilter(
  effectiveServerIds: string[],
  groups: QueryGroup[],
  arrDataByType: Record<string, ArrDataMap> | undefined,
  seerrDataByType: Record<string, SeerrDataMap> | undefined,
  options: ExecuteQueryOptions,
): Promise<Array<Record<string, unknown>>> {
  const survivingIds = await computeAggregateSurvivingEpisodeIds(
    effectiveServerIds, groups, arrDataByType, seerrDataByType,
  );
  if (survivingIds.length === 0) return [];
  // `where` is ignored when preFilteredIds is supplied (it queries by id).
  return groupSeriesEpisodes({}, survivingIds, options);
}

/**
 * Episode-view (`includeEpisodes`) queries that reference a series-aggregate
 * field: the ungrouped per-episode path CANNOT evaluate an aggregate (it reads
 * NULL off an individual episode → the rule matches nothing, or for negated
 * operators matches everything — and the /api/query/actions route re-runs this
 * same path to resolve members, so deletes mis-target). Resolve which SERIES
 * survive via aggregation (exactly like the grouped `aggregateSeriesAndFilter`)
 * and return their matching EPISODES individually — the ones that pass on
 * their own with the aggregates injected, not every episode of the show.
 * Flat (movie/music) types in scope are evaluated normally and combined,
 * mirroring the grouped path.
 */
async function executeEpisodesWithSeriesAggregate(
  definition: QueryDefinition,
  effectiveServerIds: string[],
  groups: QueryGroup[],
  sortBy: string,
  sortOrder: "asc" | "desc",
  page: number,
  limit: number,
  arrDataByType?: Record<string, ArrDataMap>,
  seerrDataByType?: Record<string, SeerrDataMap>,
  onProgress?: ProgressEmit,
): Promise<QueryResult> {
  const { mediaTypes } = definition;
  onProgress?.({ type: "phase", key: "query" });

  const survivingIds = await computeAggregateSurvivingEpisodeIds(
    effectiveServerIds, groups, arrDataByType, seerrDataByType,
  );

  const selectToUse = buildItemSelectFull(groups);

  // Flat (movie/music) types are unaffected by aggregate rules but may still be
  // in scope when mediaTypes is empty — evaluate them the normal way.
  const flatTypes = mediaTypes.length === 0
    ? ["MOVIE", "MUSIC"] as const
    : mediaTypes.filter((t) => t !== "SERIES");
  const hasFlatTypes = flatTypes.length > 0;
  const flatWhere = buildBaseWhere(definition, effectiveServerIds, true);
  flatWhere.type = { in: [...flatTypes] };

  const [episodeRows, flatRows] = await Promise.all([
    survivingIds.length > 0
      ? prisma.mediaItem.findMany({ where: { id: { in: survivingIds } }, select: selectToUse })
      : Promise.resolve([]),
    hasFlatTypes
      ? prisma.mediaItem.findMany({ where: flatWhere, select: selectToUse })
      : Promise.resolve([]),
  ]);

  // Surviving episodes already passed, each on its own with the series
  // aggregates injected (computeAggregateSurvivingEpisodeIds). Do NOT
  // re-evaluate them through the ungrouped per-episode path — an aggregate
  // field reads NULL there.
  const serializedEpisodes = episodeRows.map(serializeItem);

  // Flat items: full in-memory evaluation (handles all rule types correctly).
  onProgress?.({ type: "phase", key: "evaluate", fraction: 0 });
  let serializedFlat = flatRows.map(serializeItem);
  if (hasFlatTypes) {
    let crossSystemData: Map<string, { serverCount: number; matchedRuleSets: string[]; hasPendingAction: boolean }> | undefined;
    if (hasCrossSystemRules(groups)) {
      crossSystemData = await fetchCrossSystemData(serializedFlat.map((i) => i.id as string));
    }
    if (hasCreditRules(groups)) await attachCreditKeys(serializedFlat, groups);
    if (hasRequesterWatchRules(groups)) await attachTitlePlays(serializedFlat);
    serializedFlat = serializedFlat.filter((item) => {
      if (crossSystemData) {
        const crossData = crossSystemData.get(item.id as string);
        if (crossData) {
          item.serverCount = crossData.serverCount;
          item.matchedRuleSets = crossData.matchedRuleSets;
          item.hasPendingAction = crossData.hasPendingAction;
        }
      }
      const { arrMeta, seerrMeta } = lookupExternalMeta(item, arrDataByType, seerrDataByType);
      return evaluateAllQueryRulesInMemory(groups, item, arrMeta, seerrMeta);
    });
  }

  onProgress?.({ type: "phase", key: "finalize" });
  const combined = [...serializedEpisodes, ...serializedFlat];
  sortCombinedResults(combined, sortBy, sortOrder);

  const total = combined.length;
  if (limit === 0) {
    return { items: combined, pagination: { page: 1, limit: 0, hasMore: false, total } };
  }
  const offset = (page - 1) * limit;
  return {
    items: combined.slice(offset, offset + limit),
    pagination: { page, limit, hasMore: total > page * limit, total },
  };
}

/**
 * For grouped series with external filtering: find episode IDs, filter by Arr/Seerr, then group survivors.
 */
async function filterAndGroupSeriesEpisodes(
  where: Prisma.MediaItemWhereInput,
  groups: QueryGroup[],
  arrDataByType: Record<string, ArrDataMap> | undefined,
  seerrDataByType: Record<string, SeerrDataMap> | undefined,
  options: ExecuteQueryOptions,
): Promise<Array<Record<string, unknown>>> {
  const seriesWhere: Prisma.MediaItemWhereInput = {
    ...where,
    type: "SERIES",
    parentTitle: { not: null },
  };

  // Fetch full episode data for unified in-memory evaluation
  const episodes = await prisma.mediaItem.findMany({
    where: seriesWhere,
    select: buildItemSelectFull(groups),
  });

  if (episodes.length === 0) return [];
  if (hasSeasonsBehindLatestRules(groups)) await attachSeasonsBehindLatest(episodes);
  if (hasCreditRules(groups)) await attachCreditKeys(episodes, groups);
  if (hasRequesterWatchRules(groups)) await attachTitlePlays(episodes);

  // Each episode carries its own cross-system values, as on the ungrouped path
  // — without them, every episode would read "matched by no rule set".
  const crossSystem = hasCrossSystemRules(groups)
    ? await fetchCrossSystemData(episodes.map((ep) => ep.id))
    : undefined;

  // Unified in-memory evaluation: evaluates ALL rules with correct AND/OR logic
  const survivingIds = episodes
    .filter((ep) => {
      const item = { ...(ep as unknown as Record<string, unknown>), ...crossSystem?.get(ep.id) };
      const { arrMeta, seerrMeta } = lookupExternalMeta(item, arrDataByType, seerrDataByType);
      return evaluateAllQueryRulesInMemory(groups, item, arrMeta, seerrMeta);
    })
    .map((ep) => ep.id);

  if (survivingIds.length === 0) return [];

  return groupSeriesEpisodes(where, survivingIds, options);
}

/** Execute the ungrouped query path */
async function executeUngrouped(
  where: Prisma.MediaItemWhereInput,
  groups: QueryGroup[],
  sortBy: string,
  sortOrder: "asc" | "desc",
  page: number,
  limit: number,
  arrDataByType?: Record<string, ArrDataMap>,
  seerrDataByType?: Record<string, SeerrDataMap>,
  onProgress?: ProgressEmit,
): Promise<QueryResult> {
  // When any in-memory evaluation is needed (external rules, wildcards, stream query computed fields), fetch all items
  const hasCrossSystem = hasCrossSystemRules(groups);
  const needsFullInMemoryEval = !!arrDataByType || !!seerrDataByType || hasWildcardRules(groups) || hasStreamQueryInMemoryRules(groups) || hasCrossSystem || hasArrRules(groups) || hasSeerrRules(groups) || hasSeriesAggregateRules(groups) || hasResolutionRules(groups) || hasArrayFieldRules(groups) || hasUserLastPlayedRules(groups) || hasStreamCountRules(groups) || hasSeasonsBehindLatestRules(groups) || hasCreditRules(groups);
  const useInMemoryPagination = needsFullInMemoryEval;
  const selectToUse = needsFullInMemoryEval
    ? buildItemSelectFull(groups)
    : ITEM_SELECT;

  let orderBy: Prisma.MediaItemOrderByWithRelationInput | Prisma.MediaItemOrderByWithRelationInput[];
  const order = sortOrder === "desc" ? "desc" as const : "asc" as const;
  // Whitelist: an unknown column in orderBy is a Prisma validation error
  // (HTTP 500) — fall back to title for anything unrecognized.
  const SORTABLE = new Set([
    "title", "year", "rating", "audienceRating", "fileSize", "playCount",
    "lastPlayedAt", "addedAt", "duration", "resolution", "createdAt",
  ]);
  const sortField = SORTABLE.has(sortBy) ? sortBy : "title";
  if (sortField === "title") {
    orderBy = [{ titleSort: { sort: order, nulls: "last" } }, { title: order }];
  } else {
    orderBy = { [sortField]: order };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const findArgs: any = { where, orderBy, select: selectToUse };

  if (!useInMemoryPagination && limit > 0) {
    findArgs.skip = (page - 1) * limit;
    findArgs.take = limit;
  }

  onProgress?.({ type: "phase", key: "query" });
  const items = await prisma.mediaItem.findMany(findArgs);
  // Seasons Behind Latest has no column: measured per episode before Phase 2.
  if (hasSeasonsBehindLatestRules(groups)) await attachSeasonsBehindLatest(items as Array<Record<string, unknown>>);
  // The people criteria read credits, which are no column either.
  if (hasCreditRules(groups)) await attachCreditKeys(items as Array<Record<string, unknown>>, groups);
  if (hasRequesterWatchRules(groups)) await attachTitlePlays(items as Array<Record<string, unknown>>);

  let filteredItems = items;

  if (needsFullInMemoryEval) {
    // Unified in-memory evaluation: evaluates ALL rules (standard + external + wildcards)
    // with correct AND/OR group logic
    onProgress?.({ type: "phase", key: "evaluate", fraction: 0 });
    let crossSystemData: Map<string, { serverCount: number; matchedRuleSets: string[]; hasPendingAction: boolean }> | undefined;
    if (hasCrossSystem) {
      crossSystemData = await fetchCrossSystemData(filteredItems.map((i: Record<string, unknown>) => i.id as string));
    }
    const evalTotal = filteredItems.length;
    let evaluated = 0;
    filteredItems = filteredItems.filter((item: Record<string, unknown>) => {
      if (crossSystemData) {
        const crossData = crossSystemData.get(item.id as string);
        if (crossData) {
          item.serverCount = crossData.serverCount;
          item.matchedRuleSets = crossData.matchedRuleSets;
          item.hasPendingAction = crossData.hasPendingAction;
        }
      }
      const { arrMeta, seerrMeta } = lookupExternalMeta(item, arrDataByType, seerrDataByType);
      const keep = evaluateAllQueryRulesInMemory(groups, item, arrMeta, seerrMeta);
      if (onProgress && ++evaluated % EVAL_PROGRESS_INTERVAL === 0) {
        onProgress({ type: "phase", key: "evaluate", fraction: evaluated / evalTotal });
      }
      return keep;
    });
  }

  onProgress?.({ type: "phase", key: "finalize" });
  const serializedItems = filteredItems.map(serializeItem);

  if (useInMemoryPagination) {
    // In-memory pagination after filtering
    const total = serializedItems.length;
    if (limit === 0) {
      return { items: serializedItems, pagination: { page: 1, limit: 0, hasMore: false, total } };
    }
    const offset = (page - 1) * limit;
    const paged = serializedItems.slice(offset, offset + limit);
    const hasMore = total > page * limit;
    return { items: paged, pagination: { page, limit, hasMore, total } };
  }

  // DB-level pagination
  const total = await prisma.mediaItem.count({ where });
  const hasMore = limit > 0 && total > page * limit;

  return {
    items: serializedItems,
    pagination: { page, limit, hasMore, total },
  };
}

/**
 * Evaluate a query's rule groups in memory against one item, through the
 * evaluator the lifecycle engine uses (`evaluateRuleGroupsInMemory`). A query
 * with no enabled rule filters nothing, so it matches.
 */
export function evaluateAllQueryRulesInMemory(
  groups: QueryGroup[],
  item: Record<string, unknown>,
  arrMeta: ArrMetadata | undefined,
  seerrMeta: SeerrMetadata | undefined,
): boolean {
  return evaluateRuleGroupsInMemory(groups, item, arrMeta, seerrMeta) ?? true;
}

/** Look up Arr and Seerr metadata for an item from pre-fetched data maps */
function lookupExternalMeta(
  item: Record<string, unknown>,
  arrDataByType?: Record<string, ArrDataMap>,
  seerrDataByType?: Record<string, SeerrDataMap>,
): { arrMeta: ArrMetadata | undefined; seerrMeta: SeerrMetadata | undefined } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const externalIds = ((item as any).externalIds ?? []) as Array<{ source: string; externalId: string }>;
  const itemType = String(item.type ?? "");

  let arrMeta: ArrMetadata | undefined;
  if (arrDataByType) {
    const arrSource = itemType === "MOVIE" ? "TMDB" : itemType === "MUSIC" ? "MUSICBRAINZ" : "TVDB";
    const arrExtId = externalIds.find(e => e.source === arrSource);
    const arrData = arrDataByType[itemType];
    arrMeta = arrExtId && arrData ? arrData[arrExtId.externalId] : undefined;
  }

  let seerrMeta: SeerrMetadata | undefined;
  if (seerrDataByType) {
    seerrMeta = lookupSeerrMeta(externalIds, seerrDataByType[itemType], itemType);
  }

  return { arrMeta, seerrMeta };
}
