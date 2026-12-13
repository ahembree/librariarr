---
name: frontend
description: Librariarr's frontend patterns — the Settings page (tabs, hash, request bundle), library detail pages and play history, the What's new dialog, list loading and caching (useLibraryList, list cache, poster grids, lazy code), shell settings, shared UI primitives, chips, hover popovers, DataTable, the media detail side panel and the hooks catalogue. Use when building or changing a page, component or hook under src/app or src/components.
---

# Frontend patterns

The dashboard has its own skill (`dashboard`); realtime subscriptions and fallback polls are in `realtime-events`. UI styling rules are in CLAUDE.md "Styling" and the style guide (`docs/src/content/docs/docs/development/style-guide.mdx`).

## Settings page (`/settings`)

- `page.tsx` holds the state and handlers; the 8 tabs in `settings/tabs/` render from props. Exception: the Integrations tab keeps its own form state through one `useIntegrationInstances(behavior, { instances, refresh })` per type (`settings/use-integration-instances.ts`; pure helpers `changesConnection`, `editRequestBody`, `testConnectionBody` in `settings/integration-instances.ts`) rendered by `IntegrationInstanceSection`, and stays mounted once opened (`forceMount`). Shared types in `settings/types.ts`. `MediaServerConnectionFields` is the server form both onboarding and Add Server render.
- Each tab's code loads on demand through `lazySettingsTab` (`settings/lazy-tab.tsx`), listed first in that tab's `TAB_CODE.<tab>.load`; a new tab needs a `TAB_CODE` entry. Each tab renders once its own data is in (`loadedTabs`), the open tab's requests issued first; a new fetcher goes in the list of every tab that renders its data.
- The open tab IS the URL hash, read through `useHashTab(validTabs, fallback)` (`src/hooks/use-hash-tab.ts` over `src/lib/url-hash.ts`, written with `replaceUrlHash`). Never read the hash once in a `useState` initializer — on a client-side navigation that is the previous page's hash.
- The opening reads arrive in one request, `GET /api/settings/bundle?paths=…`.
  - Fetchers read through `bundleOf(bundleRef).get(path)` (`src/lib/settings/request-bundle.ts`). The first read of each path in `SETTINGS_BUNDLE_PATHS` (`src/lib/settings/settings-bundle-paths.ts`) is answered by the bundle; later reads go to the route itself.
  - The bundle route runs each route's own GET (`{ parts: { [path]: { status, body } } }`) under one session check (`withSharedSession`, `src/lib/auth/shared-session.ts`), creating the settings row first.
  - **A new bundled fetcher's GET must be callable with no arguments** (`withSession(async (session) => …)`, or an optional request) and be added to both `SETTINGS_BUNDLE_PATHS` and the bundle route's `HANDLERS`.
  - The SSO and API-key sections' first reads are preloaded the same way (`preloadAuthSections` via `createPreloadedReads`, `settings/preloaded-reads.ts`, answered once).
- The System tab loads only when opened (`/api/system/info?updateCheck=false`, image-cache stats, changelog); its update status and dot come from `/api/system/update-check` at low priority. Without `updateCheck=false`, `/api/system/info` (and the v1 mirror) include `updateInfo`.
- **Data Fixes** (System tab, `tabs/system-fixes-section.tsx`): one Run Fix button per `SYSTEM_FIXES` entry (`src/lib/system-fixes/catalog.ts`, client-safe), run by `POST /api/system/fixes/[id]` → `runSystemFix` (`src/lib/system-fixes/run.ts`, which, when rows changed, calls `invalidateMediaCaches()` and emits `sync:completed` scoped to the runner's `libraryTypes`) → `{ changed }`. **Every fix must be idempotent** (a second run changes nothing; no confirmation dialog). A new fix adds a catalog entry, a runner in `RUNNERS`, a case in `tests/integration/system/fixes.test.ts` that runs it twice, and a bullet under "Data Fixes" in `getting-started/configuration.mdx`.

**What's new dialog** — `WhatsNewDialog` (`src/components/whats-new-dialog.tsx`, mounted in `AuthenticatedShell`) shows every release note newer than `AppSettings.lastSeenVersion` up to the running version (`GET /api/settings/whats-new`).

- `selectWhatsNew` and the release-please parser `parseReleaseSections` are in `src/lib/version/release-notes.ts`; `ReleaseNoteSections` renders for both it and the System tab.
- It reads `fetchReleaseNotes()` (100 releases), never the 10-item changelog; `truncated` flags older notes past that page.
- It opens only once the running version's release is listed.
- Closing `PUT`s the shown version under `FOR UPDATE`, never stepping it back.
- Setup stores `installedVersion()`; a restore keeps the newer of the file's and the in-use value (`keepSeenReleaseNotes`).

## Library detail pages

**Library** — `/library/movies`, `/library/series` (with `/seasons` and `/episodes`), `/library/music`. Detail pages:

- All seven detail pages load through `useMediaDetailRecord(id, { mediaType, plays, integrations?, children?, playLinks?, tickOn?, refetchOnTick? })` (`src/hooks/use-media-detail-record.ts`, which also holds `useBackOverride`; with `useDetailChildren` (`src/hooks/use-detail-children.ts`), and `DetailPageStates`/`RatingChips`/`genreChips` in `src/components/media-detail-parts.tsx`). It calls `prefetchMediaDetail` beside the record fetch once per id (first play-history page via `mediaPlaysUrl`, `/arr-info`, `/seerr-info`, the child list) and ignores a `sync:completed` whose `libraryTypes` leave out the page's type. Artist and album pages pass `integrations: false`.
- Show, season, artist and album pages read their child list by the record's id (`?itemId=` on `series/seasons`, `series`, `music/albums`, `music`; scope resolved by `loadDetailScope` in `src/lib/api/detail-scope.ts`, 404 when not the user's or not of the list's type), so `detailChildrenUrl` starts with the record. A season or album page lists exactly the group its card counts — NULL season as season 0, the album's normalised `artist::album` key, missing album as "Unknown Album" (`library-listings` skill); the album page titles a missing album with `albumTitleDisplay`.
- **People**: cast cards (`CastCarousel`, `src/components/cast-carousel.tsx`) and director/writer names in `MediaDetailContent` link to `/library/person/[id]` through `personUrl` (`src/lib/people/types.ts`, client-safe). A name links only when the record's `credits` name the same person at that kind and place (`creditPersonId`). The show page draws the show's own cast from `item.seriesCast`.
  - The person page reads `/api/people/[id]` (`useApiResource`) and lists Movies and Series through `useLibraryList` over the listings with `personId` (and `creditKind` from the Acting/Directing/Writing filter, preset by `?role=`); the tab is the URL hash (`useHashTab`), an empty one is disabled. Card lines come from `formatTitleCredits`. The card/table switch (`person-view-mode` in `localStorage`) draws either list as a `DataTable` with a Credit column, sorted by the server (`onSortChange`; each sortable column id is a sort its listing route answers).
- **`detailPrefetch`** (`src/lib/media/detail-prefetch.ts`): a 30 s store of GET answers keyed by URL. Everything that reads by id (`PlayHistory`, `IntegrationsSection`, detail pages, `MediaDetailContent`, `useMediaDetailPanel`) goes through `detailPrefetch.fetch`.
  - `take` hands each answer out once; errors are never kept. `peek` reads without consuming (the hover popover), so the record is still there for the click.
  - Library cards (`MediaCard`'s `prefetchMediaId`) and `MediaTable` rows warm the record on intent (`intentHandlers`, `src/lib/intent-prefetch.ts`: pointer resting `INTENT_DELAY_MS` 120 ms, mouse/pen press or focus — never a touch press).
  - Keep URL builders shared so both sides hit the same key.
  - Records and play pages are dropped with the list cache on every media-changing event.
- **Play history**: `PlayHistory` (`src/components/play-history.tsx`) lists the viewers first (`view=users`, paged `PLAY_HISTORY_VIEWER_PAGE_SIZE` at a time: one per account and server, with play count and latest play; a lone viewer starts expanded; an empty account name is a valid `username`), each expanding into their per-play rows (date-time / device / episode / Tracearr detail), read with `username` + `serverId` a page at a time (`ViewerPlays`). The item scope's URLs are `mediaPlayViewersUrl(id, page, serverId)` (page 1 is what `prefetchMediaDetail` warms) and `mediaPlaysUrl(id, page, serverId, username)`.
  - Show and season pages render it as a full-width section over `GET /api/media/series/watch-history`.
  - The episode page, `/library/movies/[id]` and `/library/music/track/[id]` pass it through `MediaDetailContent`'s `historySection` slot (`variant="card"`; movie and track with `mediaItemId singleItem` over `GET /api/media/[id]/plays`), which replaces the built-in per-user aggregate card and skips its live `/api/media/[id]/history` fetch (`hasHistorySection`).
  - `MediaDetailSidePanel` fills the same slot (series identity + season/episode for an episode, its own id otherwise).
  - `singleItem` drops the title line; `PlayRow` links out only for a SERIES row.
- `/api/media/[id]/history` (live per-user aggregate for one item, from the server) and `/api/media/[id]/plays` (stored per-play rows) are deliberate siblings, not substitutes. The two play routes share `src/lib/media/play-history.ts` (`PLAY_HISTORY_SELECT`, `serializePlayRow`, `fetchPlayHistory`, `fetchPlayHistoryViewers`, `parsePlayHistoryQuery` — `page`, `limit`, `serverId`, `username`, `view`) and differ ONLY in how they resolve in-scope items — add columns there, never to one route. `series/watch-history` matches on `seriesKey` (prefers a `seriesKey` param; legacy `parentTitle` matched case/space-insensitively), resolves in-scope episode ids first, includes every user's plays, and does **not** apply dedup (a play belongs to the copy that was played).
- A viewer's plays page 5 at a time (`PAGE_SIZE`) through the shared `src/components/pagination-controls.tsx` (also used by `/library/history`), **centred** (the fixed `BackToTop` button covers the right corner). Last/Next use `totalCount`, not `hasMore`; `multiServer` (server chips on the viewer rows) comes from the viewers' servers.
- `detailLoaded`: the movie, episode and track pages and the side panel (`useMediaDetailPanel`'s `panelProps.detailLoaded`) already load the full `/api/media/[id]` record, so `MediaDetailContent` reads streams and credits from `item` instead of fetching again. If the panel's request fails with a seed on screen, the flag turns false and the content fetches the record itself.
- The detail hero paints the grid card's poster under the full-size one when this tab already loaded it (`posterPlaceholderFor`, `src/lib/loaded-images.ts`, fed by `FadeImage`'s `onLoad`; never on a direct visit). The side panel's 80px poster requests `CACHE_WIDTH_GRID`.

## Frontend data loading

- **List cache** (`src/lib/media/list-cache.ts`): every library page's listing is kept there by `useLibraryList` — its index and every page read so far (`PagedListSnapshot`), keyed by URL with sorted listing params (no page params).
  - Fresh for `LIST_FRESH_MS` (60 s) while the stream is live; up to `LIST_MAX_AGE_MS` (15 min) it is shown at once and refreshed behind; at most 6 lists.
  - `AuthenticatedShell` drops it, and the detail-prefetch records and play pages (`dropMediaDerivedPrefetches`; Arr/Seerr answers are kept), on `sync:completed`, `sync:failed`, `watch-history:updated`, `server:changed` and `settings:changed` through `beforeRealtimeEvents`.
  - `set` takes the `generation()` read at the listing's load start, so pages that crossed a clear are handed to the page but not stored.
- **Every library page loads its list through `useLibraryList({ url, params, select, syncScope, debounceMs? })`** (`src/hooks/use-library-list.ts`), **a page at a time — never `limit=0`**. Paging rules are in `src/lib/media/paged-list.ts`.
  - The first page (`limit=LIST_PAGE_SIZE&offset=0&index=1`) brings the listing's index (`src/lib/media/list-index.ts`: `total`, A–Z `letters`, header `sums`).
  - `items` is `index.total` long, with `undefined` (a placeholder) for rows whose page has not answered.
  - The view's virtualizer calls `requestRange(start, end)` (`onVisibleRange` on `VirtualCardGrid`, `MediaTable`, `DataTable`), which reads the pages on screen plus `LIST_LOOKAHEAD_ROWS`:
    - with the held listing's own url and query (a range reported during a filter's debounce still pages the list on screen);
    - middle page first, at most `MAX_PAGES_IN_FLIGHT` (3) at once, a request the range has left aborted to free its slot;
    - a failed page retried after `pageRetryDelay` (2 s doubling to 60 s);
    - the range reset to the top for a new listing.
  - It bundles three hooks:
    - `useListFetch`: first fetch in a microtask; later filter/sort changes debounced 300 ms, movies 0.
    - `useLibrarySyncRefetch`: skips when `syncCompletedConcerns(event, scope)` in client-safe `src/lib/media/sync-scope.ts` shows the sync cannot have changed the view; missing meta always refetches.
    - `useLatestRequest`.
  - Params are compared by value (page params dropped); `select` is read through a ref; `refetch` is what `SyncLibraryButton`'s `onSyncComplete` calls.
  - A fetch for the listing on screen is a quiet refresh — also on `sync:failed`, `watch-history:updated`, `server:changed` and `settings:changed` (`MEDIA_CHANGE_EVENTS`, real events only: a resync is `useLibrarySyncRefetch`'s):
    - page 0 and the index are read again and swapped in inside `startTransition`;
    - the other pages stay shown (stale) until read again in range, so keyed cards stay mounted.
  - The list cache never holds a stale page, and a listing keeps the age of its index there (`set(key, value, generation, readAt)`; showing a kept listing stores nothing).
  - New params show the skeleton until their first page.
  - A failed first page keeps the list only when it answered the same params; a failed page stays a placeholder and is retried when the range moves.
- **Whole-list features come from the server**, never from the rows held:
  - The header counts and sums: `index.total`, `index.sums`.
  - The A–Z rail: `useLibraryAlphabet({ letters: index.letters, items, titleOf, titleSorted, grid, viewMode })`. Its jump scrolls the virtualizer to the letter's first row; its active letter is a loaded row's title, or for a row not loaded `letterAt` over the offsets only in a title sort.
  - Sorting: a library `DataTable` is controlled (`defaultSortId={sortBy}`, `defaultSortOrder`, `onSortChange={setSort}` from `useLibraryListState`) and each sortable column id is a sort its route answers.
- Placeholders: `MediaCardPlaceholder` (same height as a `MediaCard` of the aspect) as `VirtualCardGrid`'s `placeholder`; the tables draw their own placeholder rows. Scroll restoration is ready once `!loading && items.length > 0`.
- Detail sub-views read their child list through `useDetailChildren`: a season's episodes and an album's tracks a page (`LIST_PAGE_SIZE`) at a time — the first with `index=1`, whose `total` lets the rest go out together, then on while `pagination.hasMore` — handed over whole (`detailChildrenUrl(kind, id, offset)`); a later page that fails or answers an error status keeps what is on screen. A show's seasons and an artist's albums are one aggregate answer.
- **Poster grids** — the seven list pages, Query, Matches, Pending and the rule preview — render through `useVirtualPosterGrid` + `VirtualCardGrid` (`src/hooks/use-virtual-poster-grid.ts`, `src/components/virtual-card-grid.tsx`; `scrollElement: "main"` or `"own"`; `POSTER_ASPECT`/`SQUARE_ASPECT`/`WIDE_ASPECT`; overscan starts at one row and widens after first paint via `useDeferredOverscan`). Cells are memoised `GridCell`s, so the page's `renderItem` must be stable (`useCallback`).
- List pages share view mode, sort and filters through `useLibraryListState` (`src/hooks/use-library-list-state.ts`, view mode via `useLocalStorage`; `setSort(field, order)` for a server-sorted table) and their empty state through `LibraryEmptyState`. A page whose filters persist starts from the restored filters and ignores re-broadcasts of identical filters (`sameFilters`, `src/lib/filters/same-filters.ts`). **Clear Filters goes through `useFilterPanelReset`** (its `resetKey` makes `MediaFilters` empty itself in place). Alphabet navigation jumps by the server's letter offsets (above).
- **Code most pages never use loads through `lazyComponent`** (`src/components/lazy-component.tsx`, loader in `src/lib/module-loader.ts`), **never `next/dynamic`** (its Suspense fallback brings back React's 300 ms reveal throttle). Lazy today:
  - recharts users (`CustomChartCard`, `EvidenceCard`);
  - the dashboard's drag-and-drop `SortableCardGrid` (edit mode only; `StaticDashboardCard`s otherwise and as fallback);
  - `RulePreviewSection`, every Settings tab, What's new, the add-card menu, the custom card dialog and the Seerr drill-down;
  - the search palette (loaded when `usePrefetchReady` says idle, or on pointer/focus through its `preload()`);
  - the reauth dialog (`reauth-dialog.tsx`, loaded by `reauth-dialog-host.tsx` through `createModuleLoader` directly; one whose code cannot load answers false).
- `MediaFilters` fetches `/api/media/distinct-values` only once its panel is about to open, is open, or a filter is set. Sidebar badges fetch at `priority: "low"`.
- **A re-read of the listing on screen never swaps it for a spinner.** Pending, Exceptions, TRaSH Sync and History remember which tab/instance/query their rows belong to (`shownStatusRef`, `shownTabRef`, `shownInstanceRef`, `shownQueryRef`) and set `loading` only for the first load or a different tab/instance/query (History: a failed re-read keeps the rows); a re-read after an Execute, removal or event keeps the rows mounted, so neither the page's scroll nor a rule set's own scroll box resets to the top (`e2e/lifecycle-refresh.spec.ts`, `e2e/scroll-position.spec.ts`).
- **The page's scroll box is `findScrollContainer()`** (`src/lib/scroll-utils.ts`): `<main>`, or a box within 3 levels that scrolls vertically AND fills `<main>`'s content area from its top (a lifecycle page's `h-full overflow-y-auto`; of two, the one with more to scroll). A sideways scroller (a table's `overflow-x-auto` wrapper, a tab strip) computes `overflow-y: auto` too but grows with its content, so it never qualifies. Scroll restoration, Back to top, the reset on navigation and the mobile header's tap-to-top all read it.
- **Every `useVirtualizer` starts from its scroll element's current offset, and none is ever `enabled: false`** (`tests/unit/components/virtualizer-initial-offset.test.ts`).
  - TanStack reads `initialOffset` the first time it needs an offset (`getVirtualItems()` in render), keeps it, and writes it to the element on attaching; the tables and poster grids scroll the shell's shared `<main>`.
  - `DataTable`/`MediaTable` find their element in a layout effect, so they ask for no rows (`scrollReady`, `NO_ROWS`) until it is found and `initialOffset` reads that element.
  - `useVirtualPosterGrid` in `"main"` mode reads `<main>` (guarded for the server).
  - A disabled virtualizer measures nothing (0px tall for a render, clamping the page).
  - A table with no row in range measures nothing either: `DataTable`, `MediaTable` and Pending's table draw a spacer of `getTotalSize()` then.
- **A list shown two ways keeps its place across the switch** — `useListPositionMemory` (`src/hooks/use-list-position-memory.ts`).
  - The page owns a `ListPositionMemory` (item key by list id: a rule set's id, with Pending's status tab).
  - Each view (Pending's and Matches' table and card grid) records the key at the centre of its own box as it scrolls; the other view, mounting, centres it a frame later through its virtualizer (`scrollBoxToIndex`; `indexAtOffset` from `useVirtualPosterGrid` uses measured rows).
  - Only a box capped in height that scrolls (`md:max-h-[60dvh]`, a tablet up): on a phone the box grows with its list, the toggle above it brings the list's start on screen, and the page keeps its offset.
  - Nothing is recorded before the view's own restore has run (its mounting moves the box), nor while its centre stays on the restored row.
- **A tab switch that fails to load shows an error, not the previous tab's rows** (Pending, Exceptions: `listError`, Retry); a failed re-read of the tab on screen keeps its rows.
- **No `loading.tsx` under `(authenticated)/`** (`tests/unit/app/no-route-loading.test.ts`): pages render their own skeletons. Sidebar, `LibraryTabs` and dashboard links use full `prefetch` through `DeferredPrefetchLink` / `usePrefetchReady` (`src/components/deferred-prefetch-link.tsx`): prefetching starts after `load` (waited for at most 5 s) and the browser is idle.
- `useIsMobile`'s server snapshot is the layout's user-agent guess (`isLikelyPhone`, `src/lib/device.ts`, via `MobileGuessProvider`).

## Shell settings

- `src/lib/settings/shell-settings.ts` — `loadShellSettings(userId)` reads, in one query selecting only these fields (the row also holds credentials), the accent (a removed preset reads as `default`), the user chip's name and sign-in method (`authMethodLabel`), chip colours, table column and card display preferences, the dashboard layout, the two revisions below, `whatsNewDue` and `maintenanceActive` (`AppSettings.maintenanceMode`), plus `credentialsUnreadable` (the stored-secret status, for the shell's banner; `auth-security` skill) and in parallel the library types (`loadLibraryTypes`, `src/lib/media/library-types.ts`). It and `getRequestSession` are wrapped in React `cache()`. `GET /api/settings/shell` serves the same read.
- The authenticated layout seeds `ShellSettingsProvider` (`src/components/shell-settings-provider.tsx`); the client copy is `createShellSettingsStore` (`shell-settings-store.ts`).
  - The layout renders only on full page loads, so the store must follow saves made elsewhere: **every route that saves one of these values calls `announceDisplaySettingsChanged`** (`display-settings-events.ts`) — including `change-password` (rename), `plex/link`, `sso/link` POST/DELETE and `sso/revert`.
  - The call emits `display-settings:changed` → `store.refresh()` (also on reconnect resync and a tab returning after ≥ 60 s hidden).
  - Readers use `useShellSnapshot()`; `useShellSettings()` is the store for saving.
  - `null` from the hooks (outside the shell, or the read failed) means each reader fetches and saves on its own.
- **Dashboard layout and column preferences save with a revision** (`AppSettings.dashboardLayoutRevision`/`columnPreferencesRevision`).
  - The PUT carries the held revision and the route answers 409 `stale_revision` via a conditional `updateMany`; a PUT without `revision` is unconditional.
  - The store applies saves at once, queues them one at a time (each with the revision the previous returned), debounces columns 500 ms per type, refuses saves queued behind a 409, then refreshes.
  - A refresh waits for pending saves and drops answers that crossed a local change. A refresh bringing another accent dispatches `accent-color-changed`.
  - Card display preferences keep `localStorage` first; chip colours are saved by their callers.
  - Inside the shell the dashboard never GETs `/api/settings/dashboard-layout` (it reads the store's copy and saves through `saveDashboardLayout`); only with `useShellSettings()` null does it read and PUT the layout itself.
- `useLibraryTypes` (`src/hooks/use-library-types.ts`) is a `createRealtimeResource` over `/api/media/library-types` (stale on `server:changed` and `sync:completed`), seeded from the layout's copy. The dashboard uses that copy only on the render that hydrates the server HTML; on later visits it reads the store, re-reading unless `isRealtimeLive() && !libraryTypesResource.needsRefresh()`.

## Component Patterns

- `src/components/ui/` — shadcn/ui primitives ("new-york"); do not edit directly.
- Custom components: `authenticated-shell.tsx` (sidebar, mobile glass header + drawer, global maintenance banner), `sidebar.tsx`, `media-table.tsx`, `media-filters.tsx`, `media-detail-side-panel.tsx`, `rule-builder.tsx`, `quality-chart.tsx`, `theme-provider.tsx`, `dashboard/` (fixed zones `status-strip.tsx`, `library-tiles.tsx`, `lifecycle-pipeline.tsx`); the customizable Insights grid is `dashboard-card-grid.tsx` (in `src/components/`) + `src/lib/dashboard/card-registry.ts`.
- **Use the shared primitives rather than writing the pattern again**:
  - `PageHeader` (`page-header.tsx`): the page `<h1>` in the required style, its `title` one inline item beside the icon so a title of text and elements wraps as one sentence; `icon`/`meta`/`description`, `actions` that wrap on a phone, `actionsInline`.
  - `ConfirmDialog` (`confirm-dialog.tsx`): `destructive`, `pending`; an `onConfirm` returning a promise keeps it open and spinning; resolving `false` or rejecting keeps it open.
  - `LoadingButton`: size an icon under 16px with `size-*` (`Button` gives every icon without one `size-4`, overriding `h-3.5 w-3.5`).
  - `InlineError` (`multiline`).
  - `ConnectionTestResult` (`banner`/`badge`, `connectionTestLabel`): `label` for a test that is not a connection, as the OIDC discovery check; the badge wraps a long answer.
  - `UserAvatar` (`src/components/user-avatar.tsx`, colours from `src/lib/avatar.ts`): the initial, under a `src` image that falls back to it on error. `src` is only ever an app proxy route, never a third-party URL: `seerrAvatarUrl(userKey)` for a Seerr requester, `mediaServerAvatarUrl(name, serverId?)` for a media-server user (History's User column and Users filter, `PlayHistory` rows, the detail watched-by list, Stream Manager cards). The sidebar's `UserChip` overlays `/api/auth/me/avatar` on its initial.
  - `ListSearchInput` (`list-search-input.tsx`): a search box with its own clear button and Escape-to-clear (stopped there, so a dialog stays open); `size="sm"` for card and dialog toolbars.
  - `DotSeparated` (`dot-separated.tsx`): an inline "a · b · c" line whose wrapped lines never start with a dot.
  - `DayOfWeekPicker` (`type="button"` toggles by `Date.getDay()` index) with `formatScheduleWindow` (`src/lib/schedule-format.ts`).
  - `pagination-controls.tsx`.
- `src/lib/format.ts`: `formatDateTime`, `formatWatchedAt`, `formatSyncEta`, `formatChannels(n, { verbose })`, `formatRelativeDate(date, { largestUnit })`, `localDateString`, `toDatetimeLocalValue`, `formatDateOnly` — reach for these before formatting a date inline.
- **Hover popovers** (`MediaHoverPopover`) always receive the same universal field set regardless of page or view, built with the `src/lib/media/hover-data.ts` builders (`hoverDataFromListItem`, `hoverDataFromSeriesGroup`, `hoverDataFromSeason`, `hoverDataFromArtistGroup`, `hoverDataFromAlbum`, `hoverDataFromRecord`); table and card views on a page pass identical fields. `summary` is the one async field: where a list omits it, pass `summaryUrl` (`hoverSummaryUrl(id)`), fetched on open through `detailPrefetch.peek`. `LazyMediaHoverPopover` serves the dashboard's top-played lists and the Recently Added shelf. Rules in the style guide's "Hover Popovers".
- **Rating chips** come from `ratingChipsOf` (`src/lib/media/rating-chips.ts`): Plex's per-provider scores (IMDb, RT Critics, RT Audience, TMDB), then the server's critic/audience ratings when their source is not one of those, then the user's.
  - The detail pages (`RatingChips`), the hover popover and the Stream Manager's session sheet all draw it; a new surface showing ratings uses it too.
  - A group (show, season, artist, album) never shows per-provider scores — its record is one member's: `RatingChips providers={false}` on the show page, `NO_PROVIDER_RATINGS` in the group hover builders and grouped list rows, null on a show/artist row of `/api/lifecycle/actions` and the Query engine's grouped rows.
  - Every row source a hover card reads for one item returns the four columns (flat listings, history, exceptions, pending actions, Query, match snapshots, `/api/media/[id]`).
- **Quality chips and bars** come from `src/lib/media/quality-chips.ts` (`qualityChips`, the `*ChipLabel` helpers, `orderedQualityCounts`/`orderedAudioCodecCounts`, `qualitySegments`), drawn by `QualityChip`/`QualityChips` (`src/components/quality-chips.tsx`) and `QualityBar` (`media-card.tsx`). A missing value is no chip (a table's plain `-`), SDR is shown (as a chip — the card's quality bar draws no SDR segment, since every file has it), codecs are upper-cased, counts are canonically ordered. Style guide "Quality Chips".
- **Chips vs badges**: every value, status, label, tag or criterion is a `ColorChip` (`src/components/color-chip.tsx`, rounded-rect; it takes no ref, so under `TooltipTrigger asChild` wrap it in `<span className="inline-flex">`). A shadcn `Badge` (rounded-full) is only a bare count on a control or heading, or a filter trigger's selection summary. Style guide "Chips vs Badges".
- **Transcode vs direct**: `streamDecision({ isTranscode, videoDecision, audioDecision })` (`src/lib/media/stream-decision.ts`) — any re-encode (audio-only included) is Transcode, `copy` is Direct Stream, anything else Direct Play, `null` when unknown; colours from `decisionChipClass(kind)`.
- **The search palette** (`src/components/search-palette.tsx`, over `GET /api/media/search`):
  - A query starting with a double quote is an exact title, case-insensitive, closing quote optional (`parseTitleSearch`, `src/lib/search/title-search.ts`; the route matches through `titleSearchPattern`/`titleSearchFilter`, escaped).
  - Below `sm` it fills the visual viewport (`--palette-top`/`--palette-height` from `window.visualViewport`, set on the content element held in state: the portal renders it a render after the dialog mounts), so nothing sits under the iOS keyboard.
  - There the list takes the rest of the height with `overscroll-y-contain`, a drag through it blurs the input, and **Cancel** replaces Esc and the key hints.
  - `e2e/search-palette.spec.ts` drags it with CDP touch events.
- **The Query page's action bar** (`src/components/query-action-bar.tsx`) takes the criteria and view of the run whose results are on screen (`criteria`, `episodeMode`, from the page's `lastRunDefinition` state) and applies the server's group-scope gate (`src/lib/query/action-scope.ts`): `queryActionGate` offers each whole-record action, the tag pickers and Lidarr's **Search after** disabled with the reason (the option's `title` and tooltip, `BlockedReason` on the others), and **Run Action** is off with `BlockedReason` while `queryActionScopeViolation` holds for the configured action. `tests/unit/components/query-action-bar.test.ts`.
- **Manual action results**: the Query page's action run and the Pending page's Execute / Execute All report through `toastActionResult` + `useActionResultDialog` (`src/components/action-result-dialog.tsx`; `addActionResult` sums batches). The Pending page streams Execute (`?stream=1`) into per-run bars on `RuleSetGroupCard`'s `banner` (`applyProgressUpdate`/`EMPTY_PROGRESS` from `query-progress.tsx`).
- `data-table.tsx` (`DataTable`):
  - `data` may hold `undefined` rows (a paged listing's placeholders, drawn as placeholder rows; a client sort keeps them last) and `onVisibleRange` reports the rendered rows.
  - Headers are never narrower than their title (`resolveColumnWidth`).
  - A drawn horizontal scrollbar is stuck to the viewport bottom (`src/lib/scroll-thumb.ts`).
  - `pinning` is opt-in (`{ storageKey, defaultPinned }`, `src/lib/table-pinning.ts`, column `alwaysPinned`): pins past `MAX_PINNED_SHARE` (60%) of the visible width are suspended and named in a note above the table; pin buttons hide until hover only under `@media (hover: hover)`. The Query page pins Type/Title/Year by default.
  - Layout work keys on a column-shape signature (`columnShapeKey`/`parseColumnShapes`), client sort on the sort column's own `sortValue`.
- **Table row surfaces** come from `rowSurfaceClass({ index, tone?, interactive? })` (`src/lib/table-row-surface.ts`) in `MediaTable`, `DataTable`, Matches and Pending.
  - The zebra stripe follows the virtual row's `index`, **never `even:`/`odd:`** (a virtualized row's `:nth-child` shifts as the window moves, flipping every stripe while scrolling; `tests/unit/table-row-surface.test.ts` refuses the variants under `src/`).
  - A toned row (`RowTone`: `added`/`removed`, `MediaTable`'s `rowTone` prop, fed by the rule editor's preview diff) takes no stripe and keeps its fill on hover (`hover:bg-<tone>` replaces `TableRow`'s `hover:bg-muted/50`; hover answers with a stronger ring in the tone's hue).
  - A tone is never colour alone: `RowToneChip` (`src/components/row-tone-chip.tsx`, "+ New" / "− Removed", `ROW_TONE_LABELS`) leads the row's title and sits on the preview card's top-right corner (`tests/unit/components/media-table-tone.test.ts`).
- **Every page that opens `MediaDetailSidePanel` uses `useMediaDetailPanel`** (`src/hooks/use-media-detail-panel.ts`): one remembered width (`media-detail-panel-width`), the selection, and the load of the current `/api/media/[id]` record (a `seed` row shows meanwhile; slower earlier responses are dropped), with `prefetchMediaDetail` on `open()`.
  - A grouped row is described with `DetailPanelGroup` (`src/lib/media/detail-panel-item.ts`): `groupOfRow`; `buildDetailPanelItem` lays group title/count/size/plays over the representative record; `detailPanelUrl` is the only "Open full page" rule.
  - The Stream Manager resolves a session's item through `GET /api/media/by-rating-key` (exactly one match or 404) and shows `SessionStreamDetails` in `contextSection`.
  - Matches passes the rule set's grouped `rules` as `ruleGroups` (with `builderConfig`) for the Logic Preview.
- **Hooks** (`src/hooks/`):
  - `useVirtualGridAlphabet` / `useTableAlphabet` (grid vs table, not interchangeable; both take the listing's `letters` and a `letterAt(index)`; `scrollToLetter`, `activeLetter`, `availableLetters`), composed by `useLibraryAlphabet` (`use-library-grid.ts`); `useScrollRestoration`, `useCardSize`, `useColumnResize`, `useIsMobile`.
  - `createRealtimeResource` / `useRealtimeResource` (`use-realtime-resource.ts`) — one route's answer held for the tab; its `events` mark it stale through `beforeRealtimeEvents` even with no reader; a mounting reader re-reads when missing, stale, or older than `TRUST_WITHOUT_STREAM_MS` (10 s) while not live; `seed` takes a value read elsewhere. `useServers` (`/api/servers?fields=basic` + the page's `selectedServerId`, re-read on `server:changed`) and `useLibraryTypes` are built on it.
  - `useApiResource(url, { select?, realtime? })` — `GET url` as state; prefer it for a new page's reads. `useLatestRequest()` (`begin()`/`isCurrent(token)`/`cancel()`) instead of a hand-written `reqToken` ref.
  - `useRealtimeRefetch(eventTypes, refetch)` — re-read for a run the page started: `begin()` before the request, `settle({ expectEvent, isOwn })` after; the direct re-read is skipped only when the request's own event arrived (within `OWN_EVENT_GRACE_MS`, 1.5 s) and the stream is live.
  - `useSetState`, `useStoredSet(key, defaults)` (over `useLocalStorageJSON`); `useHashTab`, `useHydrated`; `useCronScheduleSetting({ endpoint, bodyKey, … })` (one Settings → Scheduling schedule).
  - The rule editor's collection section has **Preview Order** (`handleOrderPreview`, gated like Preview) opening `CollectionOrderPreviewDialog` (`src/components/collection-order-preview-dialog.tsx`; `formatCollectionSortValue` by `COLLECTION_SORT_VALUE_KIND`, `positionChange`); closing the dialog aborts the stream (`lifecycle` skill, "Order preview").
  - `useRuleEditorData()` — the rule editor's tab-independent data, loaded once by `/lifecycle/rules` and passed to each tab's `LifecycleRulePage` as `data`; dialogs in `lifecycle-rule-dialogs.tsx`.
  - The editor's gate (`groupScopeViolation` with the editor's scope and action as a save would send it, rule-engine skill) lives in `src/components/rule-scope-gate.tsx` (`tests/unit/components/rule-scope-gate.test.ts`):
    - `EvaluationScopeCard`: the switch, and the warning naming the blocked criteria with the valid ways out — **Turn off series/artist scope** only when the action acts on the matched members, **Turn on series/artist scope** only when the whole show/artist answers every blocked criterion, never a click from one violation into the other.
    - `BlockedReason`: a disabled control's reason on hover/focus.
    - `SaveRuleSetButton`, `PreviewRuleSetButton` and `TestMediaButton`: all three off with the same reason while the editor's state — scope, rules and the action as a save would send it, `savedAction` — breaks the gate. The editor sends `savedAction` with Preview, Test Media and the diff, whose routes refuse the same.
    - `ActionTypeSelect` over `actionTypeOptionStates`: whole-record actions offered disabled, with the reason, while the scope is off and the rules hold per-member criteria; `wholeRecordSwitchReason` does the same for **Manage Tags** and Lidarr's **Search after**.
    - The builder disables the judgement's blocked fields and **Stream Query** through `RuleBuilder`'s `groupScope` prop (`groupScopeGateOf(type, seriesScope, action)` → `FieldContext.groupScope` `{ type, judgement, wholeRecordAction }`, `getStreamQueryDisabledTooltip`).
  - `useGroupSearch(expanded, toggleExpanded)` — the Matches and Pending search box (`ListSearchInput`, `src/components/list-search-input.tsx`): terms from `parseItemSearch` (`src/lib/lifecycle/item-search.ts`, every word in any field, a quoted phrase equal to a whole field, case- and accent-insensitive; `searchGroups` drops groups without a hit, `filterBySearch` for Exceptions' rows), every group with a hit expanded while searching, a header click collapsing it for that search only, the unsearched expansion restored on clear.
  - `useLifecycleExceptions({ announce? })` (excepted ids via `?idsOnly=1`, exclude POST, `ExcludeReasonDialog`); `useRuleSetTypeFilter` and `RuleSetGroupCard` for Matches/Pending.
  - `useDashboardCardDisplay(display, onChange, filterType)` — an Insights card's saved display choices (`dashboard` skill); not to be confused with `useCardDisplay`, the library grids' badge/metadata toggles.
  - `use-live-session-count.ts` — the Stream Manager publishes its count (`publishLiveSessionCount`) and the sidebar badge uses it instead of reading `/api/tools/sessions`.
  - Plus `useLibraryList`, `useLibraryListState`, `useLibrarySyncRefetch`, `useFilterPanelReset`, `useVirtualPosterGrid`, `useMediaDetailRecord`, `useBackOverride`, `useDetailChildren` (above), and `useFallbackPoll` (`realtime-events` skill).

## Naming series and episodes

An episode row's `title` is the episode's name; the show is `parentTitle`. Name TV items through `src/lib/media/display-title.ts` (client-safe):

- a **show** → `seriesTitleOf`;
- **one episode** → `formatEpisodeTitle` → `"<Show> SxxExx"` (unnumbered: `"<Show> — <episode title>"`), or `formatMediaItemTitle` for a row of any type; `formatEpisodeCode` is the bare `S01E02`. The episode's own title is fine only where the show is already on screen or as secondary detail.
- **lifecycle actions** → `actionTargetTitle` (`src/lib/lifecycle/action-target.ts`; rules in the `lifecycle` skill, "Naming lifecycle actions")
- **All Episodes grid** heads each card `"<Show> SxxExx"`, lists by show then SxxExx (`sortBy=parentTitle`), with the episode title as the extra line (`episodeTitle`); a season's grid uses `SEASON_EPISODE_TOGGLES`.
- **Playback sessions** carry `seasonNumber`/`episodeNumber` (episodes only); `formatSessionMediaTitle` (`src/lib/media-server/session-title.ts`, over `formatEpisodeTitle`) names an episode from `grandparentTitle` — never `parentTitle` (the season there).
