import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { withListResponseCache } from "@/lib/api/cached-list-response";
import { jsonResponse } from "@/lib/api/json-response";
import { MAX_GROUPED_LIST_LIMIT, parseListPagination } from "@/lib/api/pagination";
import { prisma } from "@/lib/db";
import { resolveServerFilter } from "@/lib/dedup/server-filter";
import { getServerPresenceByGroup } from "@/lib/dedup/server-presence";
import type { ServerPresence } from "@/lib/dedup/deduplicate";
import { applyCommonFilters } from "@/lib/filters/build-where";
import { loadGenreSpellings } from "@/lib/filters/genre-spellings";
import { loadResolutionSpellings } from "@/lib/filters/resolution-spellings";
import { escapeLike } from "@/lib/filters/escape-like";
import { firstNonNullSql, qualityCountsSql, resolutionLabelSql } from "@/lib/media/series-sql";
import { loadMissingSummaries } from "@/lib/media/group-summaries";
import { letterOffsets, sumOf, wantsListIndex, type ListIndex } from "@/lib/media/list-index";
import { memoListRows } from "@/lib/api/list-rows-memo";
import { loadPersonSeriesCredits, parseCreditKind } from "@/lib/people/person-credits";
import type { Prisma } from "@/generated/prisma/client";

interface SeriesGroupRow {
  group_key: string;
  parentTitle: string;
  episodeCount: number;
  seasonCount: number;
  totalSize: string;
  lastPlayed: Date | null;
  addedAt: Date | null;
  qualityCounts: Record<string, number> | null;
  watchedEpisodeCount: number;
  lastEpisodeAiredAt: Date | null;
  isWatchlisted: boolean;
  genres: unknown;
  studio: string | null;
  contentRating: string | null;
  rating: number | null;
  ratingImage: string | null;
  audienceRating: number | null;
  audienceRatingImage: string | null;
  year: number | null;
  summaryItemId: string | null;
}

interface SeriesRepresentativeRow {
  group_key: string;
  mediaItemId: string;
  thumbUrl: string | null;
  summary: string | null;
}

function sortSeriesList<
  T extends {
    parentTitle: string;
    episodeCount: number;
    seasonCount: number;
    totalSize: string;
    lastPlayed: Date | null;
    addedAt: Date | null;
    watchedEpisodeCount: number;
    lastEpisodeAiredAt: Date | null;
  },
>(list: T[], sortBy: string, sortOrder: string): T[] {
  const dir = sortOrder === "desc" ? -1 : 1;
  return list.sort((a, b) => {
    switch (sortBy) {
      case "episodeCount":
        return (a.episodeCount - b.episodeCount) * dir;
      case "seasonCount":
        return (a.seasonCount - b.seasonCount) * dir;
      case "totalSize":
        return (Number(a.totalSize) - Number(b.totalSize)) * dir;
      case "lastPlayed": {
        const aTime = a.lastPlayed ? new Date(a.lastPlayed).getTime() : 0;
        const bTime = b.lastPlayed ? new Date(b.lastPlayed).getTime() : 0;
        return (aTime - bTime) * dir;
      }
      case "addedAt": {
        const aTime = a.addedAt ? new Date(a.addedAt).getTime() : 0;
        const bTime = b.addedAt ? new Date(b.addedAt).getTime() : 0;
        return (aTime - bTime) * dir;
      }
      case "watchedEpisodeCount":
        return (a.watchedEpisodeCount - b.watchedEpisodeCount) * dir;
      case "lastEpisodeAiredAt": {
        const aTime = a.lastEpisodeAiredAt ? new Date(a.lastEpisodeAiredAt).getTime() : 0;
        const bTime = b.lastEpisodeAiredAt ? new Date(b.lastEpisodeAiredAt).getTime() : 0;
        return (aTime - bTime) * dir;
      }
      default:
        return a.parentTitle.localeCompare(b.parentTitle) * dir;
    }
  });
}

/** Parse comparison conditions like "gte:5|lte:20" into filter functions */
function parseConditions(raw: string | null, logic: string): ((val: number) => boolean) | null {
  if (!raw) return null;
  const parts = raw.split("|").filter(Boolean);
  const fns: ((val: number) => boolean)[] = [];
  for (const part of parts) {
    const idx = part.indexOf(":");
    const op = idx === -1 ? "eq" : part.slice(0, idx);
    const num = parseFloat(idx === -1 ? part : part.slice(idx + 1));
    if (isNaN(num)) continue;
    switch (op) {
      case "gt": fns.push((v) => v > num); break;
      case "lt": fns.push((v) => v < num); break;
      case "gte": fns.push((v) => v >= num); break;
      case "lte": fns.push((v) => v <= num); break;
      case "eq":
      default: fns.push((v) => v === num); break;
    }
  }
  if (fns.length === 0) return null;
  return logic === "or"
    ? (val) => fns.some((fn) => fn(val))
    : (val) => fns.every((fn) => fn(val));
}

/**
 * Parse a date filter (min/max range or "last N days") into a predicate. Days
 * are UTC calendar days, as `applyCommonFilters` reads them for All Seasons and
 * every flat list: local midnight put a show played on the bound's own day
 * outside it on a server west of UTC.
 */
function parseDateFilter(
  params: URLSearchParams,
  minKey: string,
  maxKey: string,
  daysKey: string,
): ((val: Date | null) => boolean) | null {
  const daysStr = params.get(daysKey);
  if (daysStr) {
    const days = parseInt(daysStr);
    if (isNaN(days) || days <= 0) return null;
    const since = new Date(Date.now() - days * 86_400_000);
    since.setUTCHours(0, 0, 0, 0);
    return (val) => val != null && val >= since;
  }
  const minStr = params.get(minKey);
  const maxStr = params.get(maxKey);
  if (!minStr && !maxStr) return null;
  const minDate = minStr ? new Date(minStr) : null;
  const maxDate = maxStr ? new Date(maxStr) : null;
  if (maxDate) maxDate.setUTCHours(23, 59, 59, 999);
  return (val) => {
    if (val == null) return false;
    if (minDate && val < minDate) return false;
    if (maxDate && val > maxDate) return false;
    return true;
  };
}

interface SeriesItem {
  episodeCount: number;
  watchedEpisodeCount: number;
  watchedEpisodePercentage: number;
  lastPlayed: Date | null;
  addedAt: Date | null;
  lastEpisodeAiredAt: Date | null;
  isWatchlisted: boolean;
}

/**
 * The `applyCommonFilters` keys `applySeriesFilters` answers on the show's own
 * figures, so they are kept out of the per-episode match.
 */
const SHOW_LEVEL_FILTER_KEYS = [
  "lastPlayedAtMin", "lastPlayedAtMax", "lastPlayedAtDays",
  "addedAtMin", "addedAtMax", "addedAtDays",
  "isWatchlisted",
];

/** Apply post-aggregation filters on series-level fields */
function applySeriesFilters<T extends SeriesItem>(list: T[], params: URLSearchParams): T[] {
  let result = list;

  const episodeCountFilter = parseConditions(params.get("episodeCountConditions"), params.get("episodeCountLogic") ?? "and");
  if (episodeCountFilter) result = result.filter((s) => episodeCountFilter(s.episodeCount));

  const watchedCountFilter = parseConditions(params.get("watchedEpisodeCountConditions"), params.get("watchedEpisodeCountLogic") ?? "and");
  if (watchedCountFilter) result = result.filter((s) => watchedCountFilter(s.watchedEpisodeCount));

  const watchedPctFilter = parseConditions(params.get("watchedEpisodePercentageConditions"), params.get("watchedEpisodePercentageLogic") ?? "and");
  if (watchedPctFilter) result = result.filter((s) => watchedPctFilter(s.watchedEpisodePercentage));

  const lastPlayedFilter = parseDateFilter(params, "lastPlayedAtMin", "lastPlayedAtMax", "lastPlayedAtDays");
  if (lastPlayedFilter) result = result.filter((s) => lastPlayedFilter(s.lastPlayed));

  const addedAtFilter = parseDateFilter(params, "addedAtMin", "addedAtMax", "addedAtDays");
  if (addedAtFilter) result = result.filter((s) => addedAtFilter(s.addedAt));

  const lastAiredFilter = parseDateFilter(params, "lastEpisodeAiredAtMin", "lastEpisodeAiredAtMax", "lastEpisodeAiredAtDays");
  if (lastAiredFilter) result = result.filter((s) => lastAiredFilter(s.lastEpisodeAiredAt));

  const isWatchlisted = params.get("isWatchlisted");
  if (isWatchlisted === "true") result = result.filter((s) => s.isWatchlisted);
  else if (isWatchlisted === "false") result = result.filter((s) => !s.isWatchlisted);

  return result;
}

const listGet = withSession(async (session, request: NextRequest) => {
  const { searchParams } = new URL(request.url);
  // The shared parser, so `offset` (documented for every paged listing, and
  // what an offset-based client pages with) is honoured here too: a route that
  // reads only `page` answers `?limit=50&offset=50` with page 1 again and
  // `hasMore: true`, and a client paging by offset loops forever. "All" is
  // `isFullListingLimit` inside it, so the API-key guard's charge for a full
  // listing cannot drift from this route.
  const { page, limit, skip } = parseListPagination(searchParams, { maxLimit: MAX_GROUPED_LIST_LIMIT });
  const serverId = searchParams.get("serverId");
  const withIndex = wantsListIndex(searchParams);

  const sf = await resolveServerFilter(session.userId, serverId, "SERIES");
  if (!sf) {
    return NextResponse.json({
      series: [],
      pagination: { page, limit, hasMore: false },
      ...(withIndex && { index: seriesIndex([]) }),
    });
  }

  // A page of a listing the library page is scrolling through reads the
  // sorted shows kept from its previous page (`memoListRows`); everything
  // else (a `limit=0` read, which also places presence differently) computes
  // them for itself.
  const paged = limit > 0;
  const { rows: sorted, presenceAfterPaging } = paged
    ? await memoListRows("series-grouped", searchParams, () => loadSortedSeries(sf, searchParams, { paged }))
    : await loadSortedSeries(sf, searchParams, { paged });
  const index = withIndex ? seriesIndex(sorted) : undefined;

  // The presence of just the shows being returned, on copies: the rows may be
  // the shared ones above.
  // With `?personId=`, how the person is credited on each show returned —
  // on copies too.
  const personId = searchParams.get("personId");
  const personCredits = personId
    ? await loadPersonSeriesCredits(personId, sf.serverIds, parseCreditKind(searchParams.get("creditKind")))
    : null;
  const withPresence = async <T extends { seriesKey: string; servers: ServerPresence[] }>(rows: T[]) => {
    const credited = personCredits
      ? rows.map((row) => ({ ...row, credit: personCredits.bySeriesKey.get(row.seriesKey) ?? [] }))
      : rows;
    if (!presenceAfterPaging) return credited;
    const presence = await getServerPresenceByGroup("SERIES", sf.serverIds, presenceScope(rows.map((r) => r.seriesKey)));
    return credited.map((row) => ({ ...row, servers: presence.get(row.seriesKey) ?? [] }));
  };
  if (paged) {
    const pageRows = sorted.slice(skip, skip + limit + 1);
    const hasMore = pageRows.length > limit;
    if (hasMore) pageRows.pop();
    return jsonResponse(request, {
      series: await withPresence(pageRows),
      pagination: { page, limit, hasMore },
      ...(index && { index }),
    });
  }
  // `limit=0` is everything — after an explicit `offset`, as on the flat lists.
  return jsonResponse(request, {
    series: await withPresence(sorted.slice(skip)),
    pagination: { page, limit, hasMore: false },
    ...(index && { index }),
  });
});

type ServerFilter = NonNullable<Awaited<ReturnType<typeof resolveServerFilter>>>;

/** The index the Series page reads: the show count, the A–Z offsets, and the seasons and episodes it heads the page with. */
function seriesIndex(rows: readonly { parentTitle: string; seasonCount: number; episodeCount: number }[]): ListIndex {
  return {
    total: rows.length,
    letters: letterOffsets(rows.map((r) => r.parentTitle)),
    sums: { seasons: sumOf(rows, (r) => r.seasonCount), episodes: sumOf(rows, (r) => r.episodeCount) },
  };
}

/**
 * Every show of the listing, filtered and sorted. `presenceAfterPaging`: the
 * rows carry no presence yet, and the page cut from them reads its own.
 */
async function loadSortedSeries(
  sf: ServerFilter,
  searchParams: URLSearchParams,
  { paged }: { paged: boolean },
) {
  const search = searchParams.get("search");
  const sortBy = searchParams.get("sortBy") || "parentTitle";
  const sortOrder = searchParams.get("sortOrder") || "asc";
  const startsWith = searchParams.get("startsWith");

  // One SQL GROUP BY for every server count, a single server included: loading
  // every episode row into Node — with its `summary` and `parentSummary` prose
  // — and aggregating in JS transfers hundreds of values per show to keep one,
  // on the page every series view opens with. The only thing the two server
  // counts differ on is the `dedupCanonical` conjunct.
  const artworkServerId =
    sf.preferredArtworkServerId ?? sf.preferredTitleServerId ?? "";

  const filters: string[] = [];
  // Canonical selection only means something across servers; a single server
  // holds one copy of everything, and its rows may predate `dedupCanonical`.
  if (!sf.isSingleServer) filters.push(`AND mi."dedupCanonical" = true`);
  const params: unknown[] = [sf.serverIds];
  // `escapeLike`: these are LIKE patterns, so a literal `%`, `_` or `\` in
  // the search must not act as a wildcard.
  if (search) {
    params.push(escapeLike(search));
    filters.push(`AND mi."parentTitle" ILIKE '%' || $${params.length} || '%'`);
  }
  if (startsWith) {
    if (startsWith === "#") {
      filters.push(`AND mi."parentTitle" !~* '^[A-Za-z]'`);
    } else {
      params.push(escapeLike(startsWith));
      filters.push(`AND mi."parentTitle" ILIKE $${params.length} || '%'`);
    }
  }
  // The library filters (resolution, genre, year, codec, …) are per-episode
  // facts, so a show qualifies when ANY of its episodes matches — and its
  // figures stay the whole show's: a "4K" filter lists every show with a 4K
  // episode with its full episode count and quality mix. `applyCommonFilters`
  // builds a Prisma where with no SQL form here, so Prisma resolves the
  // qualifying series keys and the aggregate is scoped to them. The date and
  // watchlist filters are facts about the SHOW (its latest play, its newest
  // addition) and are answered on its own figures by `applySeriesFilters`
  // below — never per episode as well, where they would be ANDed into the one
  // episode that has to match: "4K, last played this month" would demand a
  // single episode that is both, and drop a show whose 4K episodes were
  // watched years ago and whose latest play was last week.
  const episodeParams = new URLSearchParams(searchParams);
  for (const key of SHOW_LEVEL_FILTER_KEYS) episodeParams.delete(key);
  const narrowing: Prisma.MediaItemWhereInput = {};
  // Every stored spelling of a genre, as the other listings match it, and a
  // resolution by the label its quality chip shows ("576" is 480P): this page
  // filtered resolution by those chips' labels before it filtered on the server.
  const [genreSpellings, resolutionSpellings] = await Promise.all([
    loadGenreSpellings(searchParams),
    loadResolutionSpellings(searchParams),
  ]);
  applyCommonFilters(narrowing, episodeParams, genreSpellings, resolutionSpellings, {
    resolutionOtherIncludesNull: true,
  });
  // The qualifying shows' keys, when a filter narrows the listing: known before
  // the aggregate runs, so the server presence below can be scoped to them.
  let qualifyingKeys: string[] | null = null;
  if (Object.keys(narrowing).length > 0) {
    // `groupBy`, not `findMany({ distinct })`: Prisma applies `distinct` in
    // Node, so that read one row per matching EPISODE and kept one per show;
    // `groupBy` is a SQL GROUP BY and returns one row per show.
    const qualifying = await prisma.mediaItem.groupBy({
      by: ["seriesKey"],
      where: {
        AND: [
          narrowing,
          {
            type: "SERIES",
            seriesKey: { not: null },
            parentTitle: { not: null },
            library: { mediaServerId: { in: sf.serverIds } },
            ...(sf.isSingleServer ? {} : { dedupCanonical: true }),
          },
        ],
      },
    });
    qualifyingKeys = qualifying.flatMap((r) => (r.seriesKey ? [r.seriesKey] : []));
  }
  // `?personId=` (the person page): only the shows that person is credited
  // on — in the show's own cast, or on any of its episodes — whole, like every
  // other filter here.
  const personId = searchParams.get("personId");
  if (personId) {
    const credited = await loadPersonSeriesCredits(personId, sf.serverIds, parseCreditKind(searchParams.get("creditKind")));
    qualifyingKeys = qualifyingKeys === null
      ? [...credited.bySeriesKey.keys()]
      : qualifyingKeys.filter((key) => credited.bySeriesKey.has(key));
  }
  if (qualifyingKeys !== null) {
    params.push(qualifyingKeys);
    filters.push(`AND mi."seriesKey" = ANY($${params.length}::text[])`);
  }

  // `parentTitle IS NOT NULL`: a row can carry a TVDB-derived seriesKey with no
  // show title, and MIN("parentTitle") over such a group is NULL, which the
  // title sort below cannot compare.
  const scope = `
      FROM "MediaItem" mi
      JOIN "Library" l ON mi."libraryId" = l.id
      WHERE mi.type = 'SERIES'::"LibraryType"
        AND mi."seriesKey" IS NOT NULL
        AND mi."parentTitle" IS NOT NULL
        AND l."mediaServerId" = ANY($1::text[])
        ${filters.join("\n        ")}`;

  const first = (col: string) => firstNonNullSql(col, `"seasonNumber", "episodeNumber", id`);

  // Two queries in parallel rather than one, on purpose. The aggregate below
  // is NARROW — counts, sums, maxes and a handful of scalar firsts — and the
  // representative row (artwork, summary, genres) is picked by a separate
  // DISTINCT ON. Folding the wide text columns into the aggregate as ordered
  // `array_agg`s makes the GroupAggregate carry 800-byte rows through a dozen
  // per-group sorts, which is slower than the pair. The resolution label is
  // computed once per row in a subquery pinned with `OFFSET 0`; inlined, the
  // planner substitutes the regex CASE into each of the six FILTER clauses and
  // evaluates it six times per row.
  //
  // `ORDER BY group_key`: the list is sorted below with a stable sort, so this
  // is the order of ties — shows with equal episode counts, or two same-titled
  // shows — and a page boundary falls in the same place on every request.
  const presenceSource = seriesPresenceSource(sf.isSingleServer, qualifyingKeys, {
    paged,
    titleFiltered: !!search || !!startsWith,
  });
  const [groups, representatives, groupServerPresence] = await Promise.all([
    prisma.$queryRawUnsafe<SeriesGroupRow[]>(
      `SELECT
        group_key,
        MIN("parentTitle") as "parentTitle",
        COUNT(*)::int as "episodeCount",
        COUNT(DISTINCT "seasonNumber")::int as "seasonCount",
        COALESCE(SUM("fileSize"), 0)::text as "totalSize",
        MAX("lastPlayedAt") as "lastPlayed",
        MAX("addedAt") as "addedAt",
        COUNT(*) FILTER (WHERE "playCount" > 0)::int as "watchedEpisodeCount",
        MAX("originallyAvailableAt") as "lastEpisodeAiredAt",
        BOOL_OR("isWatchlisted") as "isWatchlisted",
        ${qualityCountsSql("resolution_label")} as "qualityCounts",
        ${first(`"genres"`)} as "genres",
        ${first(`"studio"`)} as "studio",
        ${first(`"contentRating"`)} as "contentRating",
        ${first(`"rating"`)} as "rating",
        ${first(`"ratingImage"`)} as "ratingImage",
        ${first(`"audienceRating"`)} as "audienceRating",
        ${first(`"audienceRatingImage"`)} as "audienceRatingImage",
        ${first(`"year"`)} as "year",
        (array_agg(id ORDER BY "seasonNumber", "episodeNumber", id) FILTER (WHERE has_summary))[1] as "summaryItemId"
      FROM (
        SELECT
          mi."seriesKey" as group_key,
          mi.id,
          (COALESCE(NULLIF(mi."parentSummary", ''), NULLIF(mi."summary", '')) IS NOT NULL) as has_summary,
          mi."parentTitle",
          mi."seasonNumber",
          mi."episodeNumber",
          COALESCE(mi."totalFileSize", mi."fileSize") AS "fileSize",
          mi."lastPlayedAt",
          mi."addedAt",
          mi."playCount",
          mi."originallyAvailableAt",
          mi."isWatchlisted",
          mi."genres",
          mi."studio",
          mi."contentRating",
          mi."rating",
          mi."ratingImage",
          mi."audienceRating",
          mi."audienceRatingImage",
          mi."year",
          ${resolutionLabelSql("mi.resolution")} as resolution_label
        ${scope}
        OFFSET 0
      ) items
      GROUP BY group_key
      ORDER BY group_key`,
      ...params,
    ),
    // One row per show: show art wins over any server preference (a poster on
    // a non-preferred server beats an episode still on the preferred one —
    // the order the multi-server aggregate always used), the artwork-preferred
    // server breaks ties, then a row with a summary, then the first episode.
    prisma.$queryRawUnsafe<SeriesRepresentativeRow[]>(
      `SELECT DISTINCT ON (mi."seriesKey")
        mi."seriesKey" as group_key,
        mi.id as "mediaItemId",
        COALESCE(mi."parentThumbUrl", mi."thumbUrl") as "thumbUrl",
        COALESCE(NULLIF(mi."parentSummary", ''), NULLIF(mi."summary", '')) as "summary"
      ${scope}
      ORDER BY mi."seriesKey",
        (mi."parentThumbUrl" IS NOT NULL) DESC,
        (mi."thumbUrl" IS NOT NULL) DESC,
        (l."mediaServerId" = $${params.length + 1}) DESC,
        (COALESCE(NULLIF(mi."parentSummary", ''), NULLIF(mi."summary", '')) IS NOT NULL) DESC,
        mi."seasonNumber", mi."episodeNumber", mi.id`,
      ...params,
      artworkServerId,
    ),
    // On one server every show is on that server: the presence scan would only
    // ever say so. Otherwise it is read alongside the aggregate when it must
    // cover the whole library or the filter's shows, and after paging when
    // only the returned shows need it (`presenceSource`).
    presenceSource === "library"
      ? getServerPresenceByGroup("SERIES", sf.serverIds)
      : presenceSource === "qualifying"
        ? getServerPresenceByGroup("SERIES", sf.serverIds, { groupKeys: qualifyingKeys! })
        : null,
  ]);

  const repByKey = new Map(representatives.map((r) => [r.group_key, r]));
  const singleServer = sf.isSingleServer
    ? { serverId: sf.serverIds[0], ...sf.serverMap.get(sf.serverIds[0])! }
    : null;
  // The representative is chosen for artwork first, so a show whose art row
  // has no blurb but a sibling episode does would lose it; fetch those few
  // from the episode the aggregate flagged (a PK lookup, usually for none).
  const summaryByKey = await loadMissingSummaries(
    groups
      .filter((g) => !repByKey.get(g.group_key)?.summary && g.summaryItemId)
      .map((g) => [g.group_key, g.summaryItemId!] as const),
    "show",
  );

  let seriesList = groups.map((g) => {
    const rep = repByKey.get(g.group_key);
    return {
      parentTitle: g.parentTitle,
      seriesKey: g.group_key,
      mediaItemId: rep?.mediaItemId ?? "",
      episodeCount: g.episodeCount,
      seasonCount: g.seasonCount,
      totalSize: g.totalSize,
      lastPlayed: g.lastPlayed,
      addedAt: g.addedAt,
      watchedEpisodeCount: g.watchedEpisodeCount,
      watchedEpisodePercentage: g.episodeCount > 0 ? Math.round((g.watchedEpisodeCount / g.episodeCount) * 100) : 0,
      lastEpisodeAiredAt: g.lastEpisodeAiredAt,
      isWatchlisted: g.isWatchlisted,
      qualityCounts: (g.qualityCounts ?? {}) as Record<string, number>,
      thumbUrl: rep?.thumbUrl ?? null,
      // Filled in after paging when `presenceSource` is "page" — the key is
      // set here so it keeps its place in the row.
      servers: (singleServer
        ? [{ serverId: singleServer.serverId, serverName: singleServer.name, serverType: singleServer.type, mediaItemId: rep?.mediaItemId ?? "" }]
        : groupServerPresence?.get(g.group_key) ?? []) as ServerPresence[],
      summary: rep?.summary ?? summaryByKey.get(g.group_key) ?? null,
      genres: g.genres as string[] | null,
      studio: g.studio,
      contentRating: g.contentRating,
      rating: g.rating,
      ratingImage: g.ratingImage,
      audienceRating: g.audienceRating,
      audienceRatingImage: g.audienceRatingImage,
      year: g.year,
    };
  });

  // Post-aggregation filters on series-level computed fields
  seriesList = applySeriesFilters(seriesList, searchParams);

  return { rows: sortSeriesList(seriesList, sortBy, sortOrder), presenceAfterPaging: presenceSource === "page" };
}

/**
 * Above this many shows, presence is read for the whole library instead: past
 * it the scoped scan costs about what the full one does (measured: 50 shows
 * ~6 ms, 1,000 shows ~140 ms, the whole 1,500-show library ~150 ms).
 */
const PRESENCE_SCOPE_MAX_KEYS = 500;

function presenceScope(keys: string[]): { groupKeys: string[] } | undefined {
  return keys.length <= PRESENCE_SCOPE_MAX_KEYS ? { groupKeys: keys } : undefined;
}

/**
 * Where a multi-server listing's presence comes from: none on one server;
 * alongside the aggregate for the filter's shows when a filter named few of
 * them; after paging for the returned shows when a page, a search or a
 * letter makes the answer a part of the library; else for every show.
 */
function seriesPresenceSource(
  isSingleServer: boolean,
  qualifyingKeys: string[] | null,
  { paged, titleFiltered }: { paged: boolean; titleFiltered: boolean },
): "none" | "library" | "qualifying" | "page" {
  if (isSingleServer) return "none";
  if (paged) return "page";
  if (qualifyingKeys && qualifyingKeys.length <= PRESENCE_SCOPE_MAX_KEYS) return "qualifying";
  if (titleFiltered) return "page";
  return "library";
}

/**
 * Answered from the list response cache when the same listing was asked for
 * in the last minute (`withListResponseCache`).
 */
export const GET = withListResponseCache("media-series-grouped", listGet);
