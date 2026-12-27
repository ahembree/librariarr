import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { withListResponseCache } from "@/lib/api/cached-list-response";
import { jsonResponse, mapInSlices } from "@/lib/api/json-response";
import { prisma } from "@/lib/db";
import { escapeLike } from "@/lib/filters/escape-like";
import type { Prisma } from "@/generated/prisma/client";
import { applyCommonFilters, intEqualsFilter } from "@/lib/filters/build-where";
import { loadGenreSpellings } from "@/lib/filters/genre-spellings";
import { loadResolutionSpellings } from "@/lib/filters/resolution-spellings";
import { resolveServerFilter } from "@/lib/dedup/server-filter";
import { parseListPagination } from "@/lib/api/pagination";
import { loadDetailScope } from "@/lib/api/detail-scope";
import { getServerPresenceByDedupKey } from "@/lib/dedup/server-presence";
import { wantsListIndex } from "@/lib/media/list-index";
import { listSortTerm } from "@/lib/api/sort-term";
import { VERSION_SUMMARY_SELECT } from "@/lib/media/versions";

// Valid MediaItem scalar sort columns; anything else falls back to title.
const SORT_COLUMNS = new Set([
  "title",
  "year",
  "parentTitle",
  "seasonNumber",
  "episodeNumber",
  "resolution",
  "videoCodec",
  "audioCodec",
  "fileSize",
  "duration",
  "playCount",
  "lastPlayedAt",
  "addedAt",
  "rating",
  "audienceRating",
  "imdbRating",
  "tmdbRating",
  "rtCriticRating",
  "rtAudienceRating",
  "contentRating",
  // Every column the library table (src/components/media-table.tsx) offers a
  // sort header for. A field missing here silently sorted by title while the
  // header showed the clicked column's arrow — Dynamic Range is visible by
  // default. All are plain MediaItem columns; `{ id: "asc" }` keeps the order
  // total as with the rest.
  "dynamicRange",
  "audioProfile",
  "audioChannels",
  "container",
  "studio",
  "videoBitDepth",
  "videoFrameRate",
  "videoBitrate",
  "aspectRatio",
  "originallyAvailableAt",
  "edition",
  "versionCount",
]);

const listGet = withSession(async (session, request: NextRequest) => {
  const { searchParams } = new URL(request.url);
  const { page, limit, skip } = parseListPagination(searchParams);
  const withIndex = wantsListIndex(searchParams);
  const search = searchParams.get("search");
  // `seriesKey` (series identity) is preferred; `parentTitle` stays as a
  // backward-compatible fallback (ambiguous across same-titled shows).
  let seriesKey = searchParams.get("seriesKey");
  let parentTitle = searchParams.get("parentTitle");
  let seasonNumber = searchParams.get("seasonNumber");
  const rawSortBy = searchParams.get("sortBy") ?? "title";
  const sortBy = SORT_COLUMNS.has(rawSortBy) ? rawSortBy : "title";
  const sortOrder = searchParams.get("sortOrder") === "desc" ? "desc" : "asc";
  const serverId = searchParams.get("serverId");

  // `itemId` names a season page's record: the list is that season of its
  // show, read here (`loadDetailScope`) so the page need not wait for the
  // record. It replaces `seriesKey`, `parentTitle` and `seasonNumber`.
  const itemId = searchParams.get("itemId");
  if (itemId) {
    const scope = await loadDetailScope(session.userId, itemId, "SERIES");
    if (!scope) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    // An episode with no show title belongs to no season list (the page
    // listed nothing for one).
    if (!scope.parentTitle) {
      return NextResponse.json({ items: [], pagination: { page, limit, total: 0, pages: 0, hasMore: false }, ...(withIndex && { index: { total: 0 } }) });
    }
    seriesKey = scope.seriesKey;
    parentTitle = scope.parentTitle;
    seasonNumber = String(scope.seasonNumber ?? 0);
  }

  const sf = await resolveServerFilter(session.userId, serverId, "SERIES");
  if (!sf) {
    return NextResponse.json({ items: [], pagination: { page, limit, total: 0, pages: 0, hasMore: false }, ...(withIndex && { index: { total: 0 } }) });
  }

  const where: Prisma.MediaItemWhereInput = {
    library: { mediaServerId: { in: sf.serverIds } },
    type: "SERIES",
  };

  if (seriesKey) where.seriesKey = seriesKey;
  else if (parentTitle) where.parentTitle = parentTitle;
  if (seasonNumber) {
    const n = parseInt(seasonNumber);
    if (Number.isNaN(n)) {
      return NextResponse.json({ error: "seasonNumber must be an integer" }, { status: 400 });
    }
    // Season 0 holds the episodes with no season too, as the season listings
    // group them (`COALESCE("seasonNumber", 0)`): matched exactly, a Specials
    // card made of unnumbered episodes opened an empty season page. In an AND,
    // as `search` below takes `OR`.
    if (n === 0) where.AND = [{ OR: [{ seasonNumber: 0 }, { seasonNumber: null }] }];
    // Out of the column's range it matches nothing, rather than failing the query.
    else where.seasonNumber = intEqualsFilter(n);
  }
  // `escapeLike`: `search` becomes a LIKE pattern, and nothing else escapes
  // `%` / `_` / `\` — unescaped, `?search=1_ Things` matches "10 Things I Hate
  // About You" and `?search=%` matches everything (see escape-like.ts).
  if (search) {
    where.OR = [
      { title: { contains: escapeLike(search), mode: "insensitive" } },
      { parentTitle: { contains: escapeLike(search), mode: "insensitive" } },
    ];
  }

  const [genreSpellings, resolutionSpellings] = await Promise.all([
    loadGenreSpellings(searchParams),
    loadResolutionSpellings(searchParams),
  ]);
  applyCommonFilters(where, searchParams, genreSpellings, resolutionSpellings);

  // Select only fields needed for card/table rendering.
  // Full item data is fetched on demand by the detail panel via /api/media/{id}.
  const selectBase = {
    id: true,
    title: true,
    year: true,
    type: true,
    parentTitle: true,
    seasonNumber: true,
    episodeNumber: true,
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
    totalFileSize: true,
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
    genres: true,
    studio: true,
    dedupKey: true,
    dedupCanonical: true,
    library: {
      select: {
        title: true,
        mediaServer: { select: { id: true, name: true, type: true } },
      },
    },
  };

  // For multi-server, filter to canonical items only (pre-computed dedup)
  if (!sf.isSingleServer) {
    where.dedupCanonical = true;
  }

  // `total` is part of this route's contract, but the COUNT(*) behind it is a
  // filtered scan of the largest table in the schema. It is only *needed* when a
  // page size is set (to derive `pages`); when the caller asked for everything
  // after `skip`, the total is exactly `skip + items.length`. Deriving it there
  // spares a `limit=0` read (the public API's whole listing) a second scan.
  const items = await prisma.mediaItem.findMany({
    where,
    ...(limit > 0 ? { skip, take: limit + 1 } : { skip }),
    // `id` is the tiebreaker, not decoration: without a total order Postgres is
    // free to return tied rows in any order, and the pages of a listing are
    // planned differently (bounded top-N heapsort vs full quicksort or external
    // merge). The tie block straddling a page boundary then permutes between
    // the requests, so the paged list shows some rows twice and drops others
    // entirely. Reproduced at 80 duplicated / 80 missing out of 20k rows.
    // By show, a show's episodes run in SxxExx order — the order a list headed
    // "<Show> SxxExx" reads in, rather than whatever their ids happen to be.
    orderBy: [
      listSortTerm(sortBy, sortOrder),
      ...(sortBy === "parentTitle"
        ? [{ seasonNumber: "asc" as const }, { episodeNumber: "asc" as const }]
        : []),
      { id: "asc" as const },
    ],
    select: selectBase,
  });

  const hasMore = limit > 0 && items.length > limit;
  if (hasMore) items.pop();

  const total = limit > 0 ? await prisma.mediaItem.count({ where }) : skip + items.length;

  // For multi-server, attach server presence from all servers sharing dedupKey
  let serversByKey: Map<string, { serverId: string; serverName: string; serverType: string; mediaItemId: string }[]> | null = null;
  if (!sf.isSingleServer) {
    const dedupKeys = items.map((i) => i.dedupKey).filter((k): k is string => k != null);
    serversByKey = await getServerPresenceByDedupKey(dedupKeys, sf.serverIds);
  }

  const serializedItems = await mapInSlices(items, (item) => ({
    ...item,
    fileSize: item.fileSize?.toString() ?? null,
    totalFileSize: item.totalFileSize?.toString() ?? null,
    servers: serversByKey?.get(item.dedupKey!) ?? [
      {
        serverId: item.library.mediaServer!.id,
        serverName: item.library.mediaServer!.name,
        serverType: item.library.mediaServer!.type,
      },
    ],
  }));

  return jsonResponse(request, {
    items: serializedItems,
    pagination: { page, limit, total, pages: limit > 0 ? Math.ceil(total / limit) : 1, hasMore },
    // The All Episodes tab's first page: the count it sizes its list with.
    ...(withIndex && { index: { total } }),
  });
});

/**
 * Answered from the list response cache when the same listing was asked for
 * in the last minute (`withListResponseCache`).
 */
export const GET = withListResponseCache("media-series", listGet);
