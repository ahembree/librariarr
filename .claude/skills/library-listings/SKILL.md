---
name: library-listings
description: Library listing routes — pagination details, the SQL aggregates behind the series/season and artist/album listings, server presence, the listing response cache, filter internals (applyCommonFilters arguments, spellings, range clamping, track counts) and the shared media compute in src/lib/media. Use when changing a media list or stats route, a filter, or a listing query.
---

# Library listings

The rules every route follows (`parseListPagination`, total order, `resolveServerFilter`, `escapeLike`, `invalidateMediaCaches()`) are in CLAUDE.md; this is the detail behind them.

## Pagination

- Params: `page` (1-based, default 1), `limit` (default 50, capped at 100–200; `0` = all — the public API's whole listing, which the library pages never send), `offset`, `sortBy`, `sortOrder`, `index`.
  - `parseListPagination` (`src/lib/api/pagination.ts`) → `{ page, limit, skip }` parses them for the flat list routes (`movies`, `series`, `music`) and the grouped `series/grouped`, `music/grouped`, `music/albums/all`, `series/all-seasons` (`{ maxLimit: MAX_GROUPED_LIST_LIMIT }`, 200).
  - `series/all-seasons` answers everything when no `limit` is sent.
  - `offset` overrides the page-derived skip and applies even with `limit=0`.
  - The library pages read every listing as `limit=LIST_PAGE_SIZE&offset=<n>` (`src/lib/media/paged-list.ts`), page 0 with `index=1`.
- **The listing index** (`?index=1`, `wantsListIndex`; type and helpers in client-safe `src/lib/media/list-index.ts`) is answered beside the page as `index` and describes the WHOLE listing under the same filters and sort.
  - `total`: every listing route. `series` already counts for `pagination.total`; `music` counts beside the page only when asked.
  - `letters` (`letterOffsets` — each `getLetterForTitle` letter's first row offset, in list order): `movies` (from `titleSort || title`, read as two columns of the whole ordered set, beside the page query or from the stream-count candidates) and the four grouped routes (from their sorted rows).
  - `sums`: `series/grouped` (`seasons`, `episodes`) and `music/grouped` (`albums`, `tracks`).
  - Without `index` the answer is unchanged. Every empty answer (no servers) carries an empty index when asked.
- **The grouped routes keep their sorted rows between page requests** through `memoListRows(name, searchParams, compute)` (`src/lib/api/list-rows-memo.ts`), as does `movies` under a track-count filter (its ordered matches).
  - A paged request (`limit > 0`) reads the whole sorted listing from `appCache` under `media-list:rows:<name>?<query without page params>` (`listingParams`, the pages' own rule): 60 s, single-flight, dropped by `invalidateMediaCaches()` with the rest of `media-list:`.
  - Bounds: `LIST_ROWS_MEMO_MAX_ENTRIES` (8) listings, `LIST_ROWS_MEMO_MAX_TOTAL_BYTES` (24 MB) together; a listing over `LIST_ROWS_MEMO_MAX_BYTES` (8 MB) is answered but not kept. Sizes are estimates (`estimateRowsBytes`).
  - **Rows are shared**: a page's presence is attached on copies, never written into them.
  - A `limit=0` read computes for itself (it places presence differently).
- **Every pageable list route orders by a total order** — append `{ id: "asc" }` after the user's sort; without a unique tiebreaker, rows straddling a page boundary duplicate or vanish ("stable ordering" in `tests/integration/media/movies.test.ts`).
- N+1 trick: fetch `limit + 1`; if over, pop and set `hasMore: true`. Response: `{ items: [...], pagination: { page, limit, hasMore } }`.
- `startsWith` for server-side alphabet filtering (A–Z, or `#` for non-alpha).
- Each flat route's `SORT_COLUMNS` must include every column `MediaTable` offers a sort header for (`tests/integration/media/table-sort-columns.test.ts`); `history-sort-columns.test.ts` does the same for the History page's `SORT_MAP`.
- A descending `NULLS LAST` sort matches no B-tree index. `/api/media/history` therefore runs a descending sort on a play column (`PLAY_SORT_OUTPUT`) as an index walk over the non-null rows, reading null rows only when the page reaches past them, up to `SPLIT_MAX_REACH` (10,000); deeper pages keep the plain query (`tests/integration/media/history-order.test.ts`).
- `tests/integration/media/list-index-paging.test.ts` reads every listing as the pages do (page by page, the index on the first) and checks the pages join into the whole listing, the index's figures, and that a grouped listing aggregates once per listing.
- List payloads **exclude `summary`** (only the hover popover renders it, fetched via `summaryUrl`). List state is typed `MediaListItem` (`Omit<MediaItemWithRelations, "summary">`, `src/lib/types.ts`), so reading a summary from a list is a compile error. `MediaTable` is generic over its row type with `MediaListItem` as the floor.

**Series and season listings aggregate in SQL for every server count** (`/api/media/series/grouped`, `/api/media/series/all-seasons`; the multi-server form only adds the `dedupCanonical` conjunct).

- Each runs two statements in parallel: a narrow aggregate (counts, sums, maxes, quality counts, scalar firsts ordered by season, episode, id) and a `DISTINCT ON` representative row per group (artwork-preferred) for `mediaItemId`/`thumbUrl`/`summary`/`genres`. Aggregates are ordered by group key for a stable sort.
- The resolution-label CASE is `resolutionLabelSql()` (`src/lib/resolution.ts`), the SQL twin of `normalizeResolutionLabel()` (`tests/integration/media/resolution-label-sql.test.ts`), computed in a subquery pinned with `OFFSET 0`.
- Shared fragments `firstNonNullSql`/`qualityCountsSql` live in `src/lib/media/series-sql.ts`.
- Search and `startsWith` go through `escapeLike()`.
- `loadMissingSummaries` (`src/lib/media/group-summaries.ts`) fetches the blurb by primary key only for groups whose art row has none (`summaryItemId`).
- Both routes apply `applyCommonFilters`: a show or season qualifies when ANY episode matches, and its figures stay whole-group. Last-played, added-at and (Series) watchlist filters are answered only on the group's own figures (`applySeriesFilters`; all-seasons' own check), never per episode. Show-level date filters (`parseDateFilter`) read UTC calendar days. The Series page sends every filter to the route and filters nothing client-side.
- The sorts each grouped route answers are the library tables' sortable column ids (the tables are server-sorted): Series `parentTitle`, `seasonCount`, `episodeCount`, `totalSize`, `lastPlayed`, `addedAt` (+ `watchedEpisodeCount`, `lastEpisodeAiredAt`); All Seasons `parentTitle`, `seasonNumber`, `episodeCount`, `totalSize`, `totalPlayCount`, `lastPlayed`, `addedAt`; Artists `parentTitle`, `albumCount`, `trackCount`, `totalSize`, `lastPlayed`, `addedAt`; Albums `albumTitle`, `artistName`, `trackCount`, `totalSize`. A new table column that sorts needs its sort here.
- Resolution matches the quality chip's label through `loadResolutionSpellings` (`src/lib/filters/resolution-spellings.ts`, `applyCommonFilters`' fourth argument — every listing route passes it). "Other" takes a NULL resolution only on these two routes (`{ resolutionOtherIncludesNull: true }`, the fifth argument).

**Artist and album listings aggregate in SQL too** (`/api/media/music/grouped`, `/api/media/music/albums/all`, fragments in `src/lib/media/music-sql.ts`).

- Three parallel statements (aggregate, `DISTINCT ON` representative row, codec counts), ordered by key; the display title comes from the representative row (`albumTitleDisplaySql`).
- Keys: `LOWER(TRIM(parentTitle))` for an artist and `artist::album` for an album (`albumArtistKeySql` + `albumTitleKeySql`: lower-cased and trimmed, NULL artist → `Unknown Artist`, NULL or blank album → `Unknown Album`).
- **Every album view uses that one album key** (`tests/integration/media/card-page-agreement.test.ts`): the All Albums tab, the artist page's fold (`albumTitleKey`, the JS twin — spaces-only trim like SQL `TRIM`), the album page (`/api/media/music?itemId=` resolves the card's group to its stored spellings) and the artist card's `albumCount` (and `group-summary`'s).
- Likewise the season page (`/api/media/series?itemId=` or `seasonNumber=0`) and a season's watch history put NULL-season episodes in season 0, as the season listings' `COALESCE("seasonNumber", 0)` does.
- Filters stay Prisma's: when `search`, `startsWith` or `applyCommonFilters` narrows the listing, Prisma resolves matching ids first and the aggregate runs over `mi.id = ANY($n)`.

## People

- `?personId=` (optional `creditKind=ACTOR|DIRECTOR|WRITER`, anything else ignored) on `movies` and `series/grouped` lists only what one person is credited on, and each row then carries `credit: [{ kind, character, episodeCount }]` (attached on copies of the memoized rows). Readers in `src/lib/people/person-credits.ts`.
  - Movies: a movie is matched through any of its copies (`id` or `dedupKey` of a credited row), so the canonical copy lists even when only another server's copy holds the credit.
  - Shows: by the show's own cast (`SeriesCredit`, `episodeCount: null`) or by credits on its episodes (`episodeCount` set); per kind the show's own credit wins. The keys go into the aggregate's `seriesKey = ANY(…)` conjunct, intersected with any other filter's.
- `GET /api/people/[id]` (name, `imageUrl`, `keys`, counts in all and per kind, `sameName`; 404 without a credit on the caller's servers) and `GET /api/people?search=` (the rule builder's picker: name through `escapeLike`, an exact name then most credited first; the candidates are cut by credit count in SQL (`SEARCH_CANDIDATES`), never by name, before their credits on the caller's servers are counted, with `keys` and `knownFor`).
- `GET /api/media/[id]` returns `credits` (`loadItemCredits`) and, for an episode, `seriesCast` (`loadSeriesCastOf`; null until the show is stored). The image proxy serves a credited person's photo with `type=credit|seriesCredit&kind=&index=`.
- Tests: `tests/integration/people/routes.test.ts`, `credit-image.test.ts`.

## Server presence and canonical copies

- `dedupKey` is a normalized hash of item metadata (`computeDedupKey`, `src/lib/dedup/compute-dedup-key.ts`; no SQL twin); `dedupCanonical = true` marks the preferred copy.
  - A track's key names artist, album and title (`track:<artist>:<album>:<title>`), so a song's versions on different albums are different tracks.
  - A key still in the album-less legacy shape (`music:`) is re-keyed **in place, never through NULL** (a keyless row is canonical by default, so its copies show twice and an exception stops protecting them) by `rekeyLegacyTrackKeys`. `runBackfillIfNeeded` runs it at startup and `restoreBackup` at the end of every restore.
  - Each re-key batch is one transaction of whole legacy groups (`LEGACY_TRACK_GROUPS_PER_BATCH`, 500) that writes the keys and the touched groups' canonical flags together (`writeCanonicalFlags` on the transaction), under `withDeadlockRetry`; the next run resumes from whatever is still `music:`.
  - `runBackfillIfNeeded` never throws and drops the media caches whenever a key changed, even after a failure part-way (`tests/integration/dedup/recompute-canonical-backfill.test.ts`, `tests/integration/backup/restore-legacy-track-keys.test.ts`).
  - `recomputeCanonical(userId, { dedupKeys? })` (`src/lib/dedup/recompute-canonical.ts`) picks a copy on an **enabled** server first, then the preferred title server, then the oldest, then the lowest id — one `ROW_NUMBER` pass writing only changed rows; `dedupKeys` scopes it.
- Server presence attaches `servers[]` (sorted by server name then id; a server holding two copies links the oldest):
  - `getServerPresenceByDedupKey` — flat routes. One raw statement with the keys as a single `= ANY($1::text[])` parameter, since a `limit=0` listing passes one key per canonical row (`tests/integration/dedup/server-presence-large.test.ts`).
  - `getServerPresenceByGroup` — grouped routes; SERIES by `seriesKey`, MUSIC by normalized `parentTitle`.
  - `groupKeys` limits presence to the returned groups: `series/grouped` (`seriesPresenceSource`) and `music/grouped` read it after paging when a page, search or letter narrows the answer, alongside the aggregate for a filter's qualifying keys up to `PRESENCE_SCOPE_MAX_KEYS` (500), and for the whole library otherwise.
  - `getServerPresenceForGroup` — the one-group form.

## Listing response cache

- **Library listing responses** (`movies`, `series`, `music`, `series/grouped`, `series/all-seasons`, `music/grouped`, `music/albums/all`, and their v1 mirrors) are cached under `media-list:` (`LIST_RESPONSE_CACHE_PREFIX`, `src/lib/cache/list-response-prefix.ts`) by `withListResponseCache(name, handler)` (`src/lib/api/cached-list-response.ts`).
  - 60 s, keyed by name + sorted query, so each page is its own entry. Identical concurrent requests share one run; unauthenticated requests pass straight through.
  - The body is kept gzipped and answered decompressed (Next.js compresses it on the way out).
  - Only 200s ≤ 8 MB are kept, bounded by `LIST_RESPONSE_CACHE_MAX_ENTRIES` (256 — pages are a few KB each) and `LIST_RESPONSE_CACHE_MAX_TOTAL_BYTES` (48 MB).
  - The grouped routes' sorted rows are kept beside them (`memoListRows`, above).
- Other users: `resolveServerFilter`, `recently-added:` (`/api/media/recently-added`), `watch-history-filters:` (10 min), `stats:` (10 min), `group-summary:` (e.g. `/api/media/[id]/series-summary`, 5 min), `integration-metadata:` (60 s, not media-derived), `arr-metadata:`/`seerr-metadata:` (45 s, preview only).

## Filters (`src/lib/filters/`)

- `applyCommonFilters(where, params, genreSpellings?, resolutionSpellings?, { resolutionOtherIncludesNull? })` mutates a `Prisma.MediaItemWhereInput` from the standard params. Multi-select values are pipe-separated (`?resolution=4K|1080P`); condition filters are `op:value` pairs with logic (`?yearConditions=gte:2020|lte:2024&yearLogic=and`). `applyStartsWithFilter(where, field, startsWith)` handles `#` and A–Z.
- **Filters on what a file is** (`VERSION_FILTER_FIELDS` and the size, duration, bitrate, channels, bit depth and `edition` params) are ANDed into ONE clause asked of a single version: `{ OR: [file, { versions: { some: file } }] }`, the item's own columns (its main version) or one stored version. Never spread them over separate clauses: *4K* + *HDR10* would match an SDR 4K file beside an HDR10 1080p one. `multipleVersions=true|false` reads `versionCount`. A new per-file filter joins `file`/`fileAnd` when `MediaItemVersion` stores its column.
- **Versions in a listing**: the flat routes select `VERSION_SUMMARY_SELECT` (no `orderBy`: a `limit=0` listing's relation load must stay splittable; `versionQualities` orders by `position`), and return `edition`, `versionCount`, `totalFileSize`. `fileSize` stays the main version's; every SUM of sizes reads `COALESCE("totalFileSize", "fileSize")`. The dropdown values (`distinct-values.ts`, `loadResolutionSpellings`) include the stored versions'. `GET /api/media/[id]` answers `versions` (the item's own summaries) and `allVersions` (`listVersions`, `src/lib/media/item-versions.ts`: its files, then its `dedupKey` copies').
- **Every user-supplied value that lands in a LIKE-shaped comparison goes through `escapeLike`** (`src/lib/filters/escape-like.ts`, re-exported from `conditions/where-builder.ts`) — Prisma `contains`/`startsWith`/insensitive `equals` and raw `ILIKE` all treat `%`/`_` as wildcards (list `search`, `contains` multi-selects, `startsWith`, `media/search`'s `q`, the history ILIKEs, `system/logs`, the language filters). Escape at the site of use, never in a parser (double escaping searches for a backslash).
- **Genre is case-insensitive**: pass every stored spelling (`loadGenreSpellings`, `src/lib/filters/genre-spellings.ts`, cached under `distinct-values:genres`) as the third argument; each selected genre ORs `array_contains` over its spellings.
- **Every number and date is clamped to its column's range** (`int` ±2^31, `bigint` ±2^63, float ±1e308, dates 0001-01-01 – 9999-12-31), keeping its meaning (`comparisonOpToFilter`, `intEqualsFilter`), so out-of-range input never 500s.
- **Track-count filters** (`audioStreamCountConditions`/`subtitleStreamCountConditions`, each with its `…StreamCountLogic`; movies only) go through `parseStreamCountFilters` + `filterIdsByStreamCounts` (`src/lib/filters/stream-count.ts`): one `unnest($1::text[])` LEFT JOIN over the ordered candidates, then the page is cut. Only Movies offers them (`MediaFilters`' `streamCountFilters`), and only the Series tab offers show-level filters (`seriesAggregateFilters`).

## Shared media compute (`src/lib/media/`)

- `src/lib/media/` — shared compute used by the routes AND the AI tools:
  - `library-stats.ts` (`computeLibraryStats`): one `FILTER`ed totals aggregate + one `GROUPING SETS` pass + genre count + top-played lists. The top-played lists sum every copy's plays — with dedup on, films grouped by `dedupKey` (`topMoviesAcrossCopies`), shows by `seriesKey`, artists by title — and list each title under its canonical copy; top shows/artists are picked with raw `DISTINCT ON`, not Prisma `distinct:`.
  - `breakdown.ts`, `cross-tab.ts`, `timeline.ts`, `stats-scope.ts` (`resolveStatsScope`), `watch-analytics.ts` (trending/leaderboards over `watchedAt`), `series-key.ts`, `artist-key.ts`.
  - `distinct-values.ts`: `getDistinctValues(userId, "library" | "query")` behind both dropdown routes, computed through single-flight `getOrSet` under `distinct-values` / `query-distinct-values`.
  - `sql-literal.ts`: `escapeSqlLiteral` — only for the dimension registry's fixed labels; request input is always a bind parameter.
  - The helpers named elsewhere: `watch-completion.ts`, `display-title.ts`, `quality-chips.ts`, `hover-data.ts`, `stream-decision.ts`, `detail-prefetch.ts`, `play-history.ts`, `series-sql.ts`, `music-sql.ts`, `group-summaries.ts`, `library-types.ts`.
