---
name: dashboard
description: The dashboard — server-rendered seed figures, hydration-safe text, the page's ownership of its stats, zones, custom cards and their batch request, src/lib/dashboard logic, deletion stats. Use when changing the dashboard page, its zones or cards, or the routes it reads.
---

# Dashboard

- `src/app/(authenticated)/page.tsx` is a server component around the client `dashboard-page.tsx`. **On a document request** it runs `loadDashboardSeed` (`src/lib/dashboard/load-dashboard-seed.ts`), so the HTML carries the page's opening reads.
  - A document request is `isDocumentRequest` (`src/lib/document-request.ts`): `Sec-Fetch-Dest: document`, else `Accept: text/html` — never `headers().get("rsc")`, which Next strips.
  - The seed is the routes' own GET handlers for stats, sparklines, Recently Added, lifecycle summary, schedule info, sync status and servers, under one `withSharedSession`. Database reads only.
  - Each read gets `DASHBOARD_SEED_BUDGET_MS` (1.5 s); late or failed reads are left to the zone.
  - URLs are built once in `src/lib/dashboard/seed-urls.ts` for both sides.
  - Zones take their answer through `useDashboardSeed(url)` (`src/components/dashboard/dashboard-seed.tsx`), handed out once (`DashboardSeedProvider` marks it consumed).
  - Client navigations and prefetches get no seed.
- **The server HTML and the hydrating render must write identical text** (otherwise React rebuilds the page, #418): format time-relative text against `useRenderNow()` (`formatRelativeDate`/`formatUntil`/`formatSyncEta` take a `now`), counts through `useCountFormat()`, and the greeting/date through `useServerClock()` (`serverClock()` from the page). Recently Added and the Insights grid render only after hydration (the grid inside a `startTransition`); zones are `memo`'d. `resyncIfEventsSince(seed.at)` covers events emitted before the stream connected. `e2e/dashboard-server-render.spec.ts` covers this.
- **The page owns its stats**: fetched on load (unless seeded), on a server pick, on `sync:completed` and on `FIGURE_EVENTS` (`sync:failed`, `server:changed`, `watch-history:updated`), and at most every 10 s while a sync runs (`LIVE_STATS_INTERVAL_MS`, through the indicator's `onSyncActive`). The current server filter is read through a ref; the saved layout is read only once (a re-read could revert an in-flight save). Lifecycle events refresh only the schedule info.
- Zones render at once and apply each response as it lands: the status strip, lifecycle zone and Recently Added mount immediately; library tiles mount once types are known (`stats: null` allowed); the Insights grid waits for `layoutSettled`/`typesSettled`. "Failed to load dashboard" shows only when the LATEST stats request failed and no stats are on screen (`statsFailed`).
- Servers come from `useServers`, types from `useLibraryTypes`. Sparklines come from one `GET /api/media/stats/sparklines?types=…&serverId=` through the `timeline:` cache (`getTimelineCached`). The sync indicator and status strip share `/api/sync/status` via `fetchSyncStatus` (`src/lib/sync/sync-status-client.ts`).
- **Custom cards** also sit on the media-server user page (`frontend` skill, "Users"): there `customCardRequest`'s `user` scope adds `user`/`since` to the request, and the custom, cross-tab and timeline routes count only the items that account played (`src/lib/media/user-played-items.ts`: `parsePlayedBy`, `userPlayedItemIds`, its cache-key part `playedByCacheKey`; the ids reach each statement as one `= ANY($n)` array through `itemRestrictionSql`, never dedup). `AddCardDropdown` takes the user page's `options`; it and `CustomCardDialog` pass `userScope` to the preview.
- **Custom cards** load through `customCardBatcher` (`src/lib/dashboard/custom-card-data.ts`) → one `POST /api/media/stats/custom-batch` per synchronous turn (≤ `CUSTOM_CARD_BATCH_LIMIT` 50, repeats sent once), each answered by its own route's GET as `{ status, body }`, six at a time under `withSharedSession`; one card's failure fails only that card.
- `computeDeletionStats(userId)` (`src/lib/lifecycle/deletion-stats.ts`) backs `GET /api/lifecycle/stats` and `GET /api/lifecycle/summary` (exactly the pipeline zone's figures). It drops matches with a PENDING delete in SQL, takes sizes from one `id = ANY($1)` lookup, and deliberately does not sum member sizes in one correlated statement (see JIT under "Prisma and Database" in CLAUDE.md).

- **Insights cards are never re-created by the editor**: Customize/Done keep every card's state and data.
  - `DashboardCardGrid` draws through `CardGridFrame` (`src/components/card-grid-frame.tsx`, shared with the media-server user page), which renders each card's content once, through a portal, into a per-card host node (`CardHosts`, class `CARD_HOST_CLASS`); the plain cell and the editor's frame only hold that node (`CardSlot`). The frame takes a stable `renderCard(card, ctx)`, a memoised `ctx`, `limitsOf` and (for the drag label) `chromeOf`.
  - Content is a memoised `CardBody`, redrawn only when the shared context or the card's own `config`/`display` changes (`sameCardDisplay`) — not on moves, resizes, drag markers or unrelated page state.
  - The page resolves the layout in a `useMemo` and its editing callbacks read the latest layout from `layoutRef`, so they stay stable. Keep both, or every chart redraws on every page update.
- **Per-card display choices** (`src/lib/dashboard/card-display.ts`) live in `CardEntry.display` and are saved with the layout. Cards read and write them through `useDashboardCardDisplay` (`src/hooks/`).
  - A breakdown card: view, Top N, type pick, hidden values and click mode (`click: "search"`; absent = a click hides the value). A custom card: type pick and hidden values.
  - Top Played: its time range (`range`, presets in `src/lib/dashboard/play-range.ts`). Absent = all time, the stats payload's `playCount` lists. A preset reads `GET /api/media/stats/top-played?range=` → `computeTopPlayedInWindow` (`src/lib/media/top-played-window.ts`): completed `WatchHistory` plays in the window, cached under `stats:`, refetched whenever the page's stats change.
  - Seerr Requests: `view: "table"` (absent = the ranked list), Top N (absent = 5, `null` = every user), and the table's `sortBy`/`sortDir` over `SEERR_SORT_COLUMNS` (absent = by total; a direction is stored only when it differs from `defaultSortDir`).
  - Top Played's lists are those the Insights filter allows and `availableTypes` has, less the types in its `display.hidden` (never all of them; `src/lib/dashboard/top-played-lists.ts`).
  - Saved choices are validated by `isValidCardDisplay` in `isValidLayout` and loaded leniently by `normalizeCardDisplay`; defaults are not stored.
  - Without `onChange` (the custom-card dialog's preview) the choices are local.
  - Changing the Insights type filter clears every card's type pick in one save (`clearTypePicks`).
- **Editor actions**: Remove and Reset each toast an Undo (`handleCardRemove`, `handleResetLayout`); the size handles are focusable separators moved by the keyboard (`widthForKey`/`heightForKey`, `src/lib/dashboard/resize-keys.ts`); a set height applies only from `md` up (`dashboardCardStyle`).
- **Insights layout editor** (`sortable-card-grid.tsx`, loaded only in edit mode; `sortable-card.tsx`):
  - The grid holds still while a card is dragged (`holdInPlace` strategy, `DragOverlay` label).
  - The drop target is the card nearest the pointer within its row, before/after by which half (`pickDropTarget`, `moveCard` in `src/lib/dashboard/card-drop.ts`); the keyboard steps through `adjacentCardId`.
  - Resize handles sit in the grid gap, outside the card.
  - **A card never paints outside its cell**: the card's host node carries `.dashboard-cell` (`globals.css`) — a size container whose direct `Card` clips and whose `CardContent` scrolls; a card whose root is not a `Card` (`TopPlayed`) scrolls itself.
  - Lay card content out by the card's width (`@sm:`, `@sm/card-header:`), not the window's.
  - `e2e/dashboard-layout-editor.spec.ts` covers the editor and the cell rule.

## `src/lib/dashboard/`

- `src/lib/dashboard/` — pure dashboard logic, unit-tested:
  - `card-registry.ts`; `card-label.ts` (a card's name); `card-display.ts` (per-card display choices); `card-drop.ts` (drop targeting and reordering for the layout editor); `resize-keys.ts` (keyboard resizing); `pipeline.ts` (`pipelineStateFrom`).
  - `server-selection.ts`: `selectableServers` drops disabled servers, `reconcileSelectedServer`, `dashboardStatsUrl`, `reconcileSelectedType`.
  - `sparkline.ts`: `buildSparkPoints` — 12 months ending at the current month.
  - `custom-dimensions.ts`: `supportsTimelineBreakdown` — only direct/value_map/numeric_bucket, the timeline route 400s on the rest; `canCrossTabulate` — never two stream dimensions; `isSubmittableCustomCard`; `breakdownValueLabel`; `customCardTitle` — a custom card's title, shared by the card and the drag label.
- A dimension's `excludeTypes` is applied by `computeBreakdown`, `computeCrossTab` and the timeline breakdown (`excludedTypesSql`). Cross-tab date buckets are UTC and stream dimensions count per item (`SELECT DISTINCT mi.id`, `MAX_ROWS_PER_TYPE`). `computeTimeline` gap-fills at most 5,000 buckets.

- **Breakdown search mode** (`src/lib/dashboard/breakdown-query.ts`): in search mode a click on a value opens the Query page searching for what the card counted under it. How each kind of value becomes a filter is documented on `BreakdownFilter`, `buildBreakdownQuery` and `customDimensionFilter`; the rules around them:
  - **Who offers it**: a built-in breakdown card with `searchFilterFor` + `onSearch` shows a hide/search toggle; every custom card type takes the same `click` choice through `CustomCardSlot` → `CustomChartCard`.
  - **Handoff**: a row or strip click builds a `QueryDefinition` (`buildBreakdownQuery`), writes it to sessionStorage with its time (`writeQueryHandoff`, `QUERY_HANDOFF_KEY`; storage read inside the `try`) and pushes `/library/query`. The page takes it once on mount (`takeQueryHandoff`, refusing one older than `QUERY_HANDOFF_MAX_AGE_MS`), replaces any draft — a toast offers **Restore** for the one it replaced — and runs it.
  - **Server**: a built-in card searches the server its stats were read for (`shownStatsServerRef`, source `"stats"`), a custom card the selected one (`"card"`).
  - **Types**: the card's type or its available types; a strip segment its strip's type. With no type picked a card searches the library's types among its `countedTypes` (the video cards' are MOVIE+SERIES), those while the library's are unknown. `buildBreakdownQuery` drops the types a field's `invalidForLibraryType` names; a type list is never narrowed to none.
  - **Episodes or shows**: `includeEpisodes` when series are in scope, unless every filter is `perShow` — set by whoever counted the value once per show: the Genre card (`searchPerShow`) and a custom JSON-array dimension's breakdown, never a heatmap (`countedPerItem`).
  - **Built-in values**: `equals` the stored value, `isNull` for the null label, Quality's "Other" also `isNull`. `BreakdownChart` searches its `searchField` with each label's stored value (`searchValue` when the label is a display form, e.g. audio channels).
  - **"Other"**: an "Other" row searches its only member when the fold holds one value (`otherMembers`), else nothing; `BreakdownChart`'s folded "Other" tail has no search. A timeline legend's "Other" is the fold only when the series exceed the card's Top N.
  - **Custom values**: legend entries, bar/pie/treemap clicks, line/area/radar clicks (the chart's `activeLabel`), timeline legend entries (`dimension2` values), heatmap cells (both dimensions, one query group each) and axis labels (one) search through `customDimensionFilter(dimensionId, label)`. It maps the null label, a blank label (`foldsBlankValues`; a blank JSON-array value has no search), numeric and date buckets, Audio/Subtitle Language (a stream query) and `countries` (the `country` field) to the search that matches what the card counted.
  - **Timelines**: a click searches the date bucket under the pointer (`timelinePointFilter` → `dateBucketDays`, by `timelineBin`). A legend entry also requires the timeline's date (`dateSetFilter`).
  - **Count cards**: the figure searches `countCardFilters` — one value, any of several (`anyOf`, split into OR'd sub-groups to stay within the schema's 50 rules / 10 sub-groups per group), or none selected: one empty group, every item in scope.
  - The Query builder's value select lists a rule's own value when it isn't among the options.
