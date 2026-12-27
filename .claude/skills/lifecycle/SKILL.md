---
name: lifecycle
description: Lifecycle processing — detection (run metadata, Arr instance scoping, the evaluability guard, multi-server collapse, exceptions), action scheduling, the deletion ceiling, execution (identity checks, whole-record guard, single-flight), the query-actions route, lifecycle listings, rule set edits, Plex collections, artist identity and action naming. Use when changing anything under src/lib/lifecycle, the lifecycle or query-actions routes, or Plex collection sync.
---

# Lifecycle processing

Condition evaluation itself is in the `rule-engine` skill.

Three phases, orchestrated by `src/lib/lifecycle/processor.ts`.

**Phase 1 — Detection** (`detectAndSaveMatches` in `detect-matches.ts`)

- **Incremental** (default, the scheduler: adds new matches, removes stale ones) or **full re-evaluation** (atomic delete + recreate; "Re-evaluate All", or after a rule set edit clears its matches).
- **Run metadata** (`createRunMetadata`, `src/lib/lifecycle/run-metadata.ts`): the Arr and Seerr reads a run shares, decided up front from every rule set of the run. Detection and execution always read fresh.
  - Arr metadata is read once per owner, type and rule-set instance; Seerr is walked once per owner for every needed type. A failed read is remembered so later rule sets needing it skip at once.
  - Radarr custom-format scores (`/moviefile`, 100 ids a request, `MOVIE_FILE_QUERY_CONCURRENCY` 4) are read only when a rule set uses **Custom Format Score** (`hasCustomFormatScoreRules`).
  - The previews are the exception: **only the rule editor's preview, diff and Test Media read through a 45 s single-flight cache** (`loadPreviewMetadata` in `preview-metadata.ts` → `fetchArrMetadataForPreview` under `arr-metadata:`, `fetchSeerrMetadataForPreview` under `seerr-metadata:`; a read with scores serves one without, never the reverse).
  - `invalidateArrMetadataCache()` runs on Arr instance writes and after an execution run that attempted an action; Seerr's via `invalidateSeerrCaches()`.
  - Test Media asks each in-scope instance for the one record (`fetchArrRecordForPreview`) unless a preview just cached the library.
- **A rule set's Arr criteria are read from its own `arrInstanceId`** (`resolveArrInstanceScope` in `fetch-arr-metadata.ts`) — the instance its action runs against.
  - `fetchArrMetadata(userId, type, onProgress?, arrInstanceId?)`, `hasEnabledArrInstances(userId, type, arrInstanceId?)` and `checkLifecycleRuleEvaluability`'s fifth argument take it. Pass it at every call site: `processLifecycleRules`, `runDetection`, `detectAndSaveMatches`, the run route, and the preview/test-item/diff routes from the editor's unsaved value (diff falls back to the stored one).
  - A disabled scoped instance makes the rule set unevaluable.
  - An id naming no instance of the family reads every enabled instance, oldest first, and a title on several keeps the oldest's record.
  - `RuleSet.arrInstanceId`/`LifecycleAction.arrInstanceId` have no FK, so the Arr instance DELETE routes call `detachDeletedArrInstance` (`src/lib/arr/detach-instance.ts`) in the deleting transaction. It cancels the PENDING actions bound to the instance, clears the id on its rule sets and turns their action off (a "Do Nothing" action without tags stays on).
- **Evaluability guard** (`src/lib/lifecycle/evaluability.ts`, the single policy point; enforced by `processLifecycleRules`, `runDetection` and — defense in depth — `detectAndSaveMatches` via `checkLifecycleRuleEvaluability`; the preview/test-item/diff routes return its reason as a 400): an external dependency that cannot be answered must never be evaluated as empty (an empty map makes `foundInArr = false` vacuously true for the whole library).
  - Arr fields with no enabled instance of the family (or the scoped instance disabled) → skipped, matches untouched, warning logged. Seerr fields with no enabled Seerr instance → same.
  - **A per-episode/per-track criterion that could make a whole show or artist the action's target** (`groupScopeViolation`, rule-engine skill: at series or artist scope, or with the scope off under an action on the whole Sonarr series / Lidarr artist) is checked first, from the rule set alone.
    - **Transient**: the rule set is skipped and its matches and actions are left in place (the actions are held, below), never disarmed, because an edit resolves it.
    - The sixth argument is the scope: the rule set's `seriesScope`, or the editor's unsaved value read as each route routes evaluation (preview/diff `seriesScope !== false`, test-item `!!seriesScope`).
    - The seventh argument is the action: `processLifecycleRules`, `runDetection`, `detectAndSaveMatches` and `explainSkip` pass the rule set's; preview/test-item/diff pass the editor's unsaved one, so they refuse what a save would, with detection's reason.
      - `editorScopeAction` / `loadEditorScopeAction` (`src/lib/lifecycle/editor-action.ts`) take the body's `actionEnabled`/`actionType`/`addArrTags`/`removeArrTags`/`searchAfterAction`; each field left out is read from the stored rule set (`ruleSetId`, or the diff's `[id]`), else no action.
      - The editor sends its `savedAction` with all three.
    - `explainSkip` in the run route reports it in `skipped`; the rule editor lists it as a **Needs edit** chip (`rule-set-navigator.tsx`).
    - Create/update refuse it: restores and rule sets saved before the rule are the only way into that state.
    - The per-episode fields (Season Number, Episode Number, Seasons Behind Latest; rule-engine skill) are such criteria — blocked at series scope and under a whole-series action — so a rule set holding one is transient like any other.
  - Seerr fields on MUSIC are **permanently** unevaluable (`invalidForLibraryType: ["MUSIC"]` rejects them at create/update); detection **disarms** such rule sets (clears matches, cancels PENDING actions) and `executeLifecycleActions` cancels their actions as a backstop.
  - **Play activity**: a criterion reading play activity may only be answered where play activity is known.
    - Every field marked `readsPlayActivity` in the registry (`watchedByUser`, `playCount`, `lastPlayedAt`, `seriesLastPlayedAt`, `latestEpisodeViewDate`, `watchedEpisodeCount`, `watchedEpisodePercentage`) triggers `hasPlayActivityRules` (`conditions/helpers.ts` for groups, `rules/lifecycle-engine.ts` for either shape). A new play-derived field must set the flag.
    - `checkWatchHistoryCompleteness(userId, serverIds?)` is the shared check (also used directly by the query-actions route). Its `reason` names the server and which case applies (the rule editor mirrors it per server as `playHistoryFault`).
    - A server is un-established when `MediaServer.watchHistorySyncedAt` is null (a **positive** marker: null = unknown) or when it is Tracearr-mapped with `tracearrBackfillComplete` false.
    - **Pass `serverIds` at every call site** (`processLifecycleRules`, `runDetection`, preview/diff from body or rule set, `test-item` from the item's server, query-actions from `query.serverIds`).
  - **Plex ratings** (`imdbRating`, `tmdbRating`, `rtCriticRating`, `rtAudienceRating`; `hasProviderRatingRules`): `checkProviderRatingsCompleteness(userId, type)` refuses while any enabled Plex server has a movie/episode of that type in an enabled library with `serverUpdatedAt` NULL (`countPendingProviderRatings`, `src/lib/sync/provider-ratings.ts`) — a row whose details no full sync has read since migration 0035 or a restore of an older backup (`requeueProviderRatings`), so its ratings read empty. Not scoped to the rule set's servers: a Jellyfin/Emby copy carries its Plex copy's ratings (`mirrorProviderRatings`). Also enforced by the query-actions route. Transient.
  - **Cast and crew** (`hasCreditRules`; `actor`, `director`, `writer`, `seriesCast`): `checkCreditsCompleteness(userId, type, { serverIds, seriesCast })` refuses while an enabled library of the rule set's servers holds a movie/episode of that type with `creditsSyncedAt` NULL (`countPendingCredits`, `src/lib/people/credit-values.ts`), and for Series Cast while a show there has no `SeriesCast` row (`countShowsWithoutCast`). Such a row credits nobody, so `Cast is not X` would match it. Scoped to `serverIds`; also enforced by the query-actions route. Transient.
  - **Versions** (`hasVersionRules`; `versionCount`, `edition`): `checkVersionsCompleteness(userId, type, serverIds)` refuses while an enabled library of the rule set's servers holds a movie/episode of that type with `versionCount` NULL (`countPendingVersions`, `src/lib/sync/item-versions.ts`): no sync has read its versions, so its edition reads empty. Also enforced by the query-actions route. Transient.
  - `src/lib/media/watch-evidence.ts`: `markWatchHistoryEstablished(serverIds)` after every successful sync, even one finding no plays; `invalidateWatchHistoryEvidence(serverIds)` / `invalidateServersWithoutWatchHistory()` from **every path that destroys watch history in bulk** (it cascades with the media): the `/api/servers/[id]` PUT source switch, `/api/media/purge` (both branches), disable with `deleteData`, and `restoreBackup` (row-derived variant; it also restarts the Tracearr walk of each mapped server left without Tracearr rows, `restartTracearrBackfillWithoutPlays`). **Every withdrawal needs a writer that can undo it** (the Tracearr importer re-establishes the marker at the end of any complete run).
  - The ad-hoc query-actions route has the analogous guard: it refuses Arr rules with no selected/existing Arr server for the action's type, Seerr rules with no enabled Seerr instance or on a MUSIC action, and un-established play history.
- Matches are enriched with `matchedCriteria`, `actualValues`, `arrId` and `servers[]`. A show or artist matches through any member and is stored against its representative (same `mediaItemId`, group snapshot shape) carrying the per-member values of the member it matched through, which its criteria name (rule-engine skill, "A group matches through its members"). `runDetection(userId, ruleSetId?, fullReEval?, failures?)` records rule sets whose evaluation threw in `failures`; `/api/lifecycle/rules/run` reports them in `skipped` (sanitised).
- **Grouped matches** record the episodes/tracks they act on in `itemData.memberIds` — a series match in either scope, an artist-scope music match. Scheduling copies them onto the action (`matchedMediaItemIds`), and the manual execute route reads them from the stored match for every scope.
- **Multi-server collapse**: when a rule set targets more than one server, matches resolving to the same Arr record (same TMDB/TVDB/MBID) collapse into one (merging `servers[]`), so a title never schedules two destructive actions or double-counts `deletedBytes`.
  - Keyed on the Arr identity, not `dedupCanonical`.
  - With Arr metadata fetched only items that resolved to an Arr record collapse; with none fetched, the collapse keys on the external id alone whenever an action is armed.
  - Collection-only rule sets keep one match per server copy.
  - **Track-scope music** keys on artist MBID + `dedupKey`. With an artist-level action armed (`groupsTracksByArtist` in `cross-server-copies.ts`: any Lidarr action except member-scoped file deletes and Do Nothing) an artist's tracks fold into one match with `memberIds`.
  - The kept copy (`collapseCopies`, ranked by `copyRank`) is the one already matched, else one a held match lists in `copies`, else the lowest id — never the engine's unordered row order. The others go in `itemData.copies` (`id`/`libraryId`/`ratingKey`/titles) and in `RuleMatch.copyIds` (`TEXT[]`, GIN-indexed, written by every detection write; queried with `hasSome`). Consumers that are per copy: `buildContributionsFromMatches` (each server's own Plex collection), `fetchCrossSystemData`, and the rule diff.
  - **Carry-over**: when the kept copy stops matching while an absorbed copy still matches, the held match and its PENDING action MOVE to that copy (`mediaItemId` rewritten in place; a member-scoped action's members re-expressed by `dedupKey`), in both run modes, whatever the server count (`planActionCarryOver`, which never moves the Arr id).
  - Members merge as distinct items (a later copy's member with the same `dedupKey` is dropped).
  - `crossServerCopyKeys`/`arrIdSourceFor`/`copyIdsOf`/`arrExternalIdsOf` live in `src/lib/lifecycle/cross-server-copies.ts`, shared with `/api/lifecycle/rules/[id]/diff` (which uses the editor's unsaved `actionEnabled`/`actionType`, optional on `ruleDiffSchema`, and returns folded rows as `copyIds`).
  - Incremental runs rewrite a held match's `itemData` only when its members, servers or copies changed (`collapseFingerprint`) or its identity did (`identityFingerprint`, `match-identity.ts`: title, `parentTitle`, year, external ids), as one `UPDATE … FROM jsonb_to_recordset` per 500 matches (`REFRESH_CHUNK`); carry-over uses `updateMany`. Never `update` (P2025 on a row deleted mid-run rolls back the batch).
  - Detection records the Arr-family id on every match it stores (`arrExternalIdsOf`), so scheduling copies the id the item matched with.
- **An exception protects every copy of an item** (same `dedupKey` on any server/library): `findExceptedItemIds` (`exception-guard.ts`, candidate ids as ONE `= ANY($1::text[])` parameter, `dedupKey`s intersected in JS).
  - Used by detection's individual-scope filter, the scheduled executor, the manual execute route, force-retry, the query-actions route and the rule diff.
  - Grouped-scope filtering keys through `findExceptionProtectedGroups` + `isGroupProtected`.
  - The exceptions POST (individual and bulk series/artist/album scopes) disarms exactly what the next detection run would drop (`disarmExcludedItems`) — never more.
  - It also removes the kept copy and every listed copy from the match's Plex collection, each in its own library (one `removeItemsFromCollections` batch, each removal carrying its `libraryId`).
  - An excepted representative of a per-episode group is replaced by the lowest remaining member id.

**Phase 2 — Action scheduling** (`scheduleActionsForRuleSet`, called by `processLifecycleRules` and by `/api/lifecycle/rules/run` with `processActions`)

- Cancels PENDING `LifecycleAction`s for items no longer matched; creates new ones with `scheduledFor = now + actionDelayDays` (only when `actionEnabled`; `skipDuplicates: true`).
- Skips an item that already has a PENDING action **or** a COMPLETED/FAILED action with the **same config signature** (`actionConfigSignature`, `src/lib/lifecycle/action-signature.ts`: type, instance, quality profile, tags as sets, flags — not `actionDelayDays`), so non-destructive actions don't re-fire every cycle while a re-configured action does.
  - Destructive (`DELETE*`) actions are always re-schedulable.
  - A settled action suppresses only while the item stays matched: detection stamps `LifecycleAction.releasedAt` (migration `0032`) on the rule set's COMPLETED/FAILED actions of every match it drops, so an item that matches again is scheduled again.
    - Found by `mediaItemId`, and for a dropped group by its members via `matchedMediaItemIds`.
    - Never while the action's item or any of its members is still matched (a show's representative moving, a copy folded into another server's match).
    - Only for items on a server the run evaluated (a disabled server's dropped matches release nothing).
    - In both run modes: incremental only when the match is actually removed, never under sticky matches.
  - Every settled-action read that suppresses (scheduling, episode coverage, the Pending estimated rows, the execute route's coverage) filters `releasedAt: null` (`tests/integration/lifecycle/rematch-after-action.test.ts`).
- **Episode coverage** (`coverageOf` + `uncoveredEpisodes`, `src/lib/lifecycle/episode-coverage.ts`): an episode-scoped Unmonitor/Search (series scope off, `ruleSetActsOnEpisodes`; the Query page's episode view sets `ActionRecord.episodeScope`) is blocked only for episodes a settled same-signature action of the rule set acted on — read per episode from every such action, not from the current representative.
  - On a SERIES rule set the same coverage decides a whole-series non-destructive action; episodes matching later are scheduled as a new action carrying only them.
  - Whether an action acts on its member list is `actsOnMembers(actionType, episodeScope)` (`action-types.ts`).
  - Episode-scopable types (`actionCanScopeToEpisodes`): Unmonitor Only, Search for New Copy and Unmonitor & Delete Files (Sonarr). Coverage applies only to the non-destructive ones (the execute route gates it on `!isDestructiveActionType`).
- **Episode scope** (`src/lib/lifecycle/episode-scope.ts`, client-safe): `ruleSetActsOnEpisodes(actionType, { type, seriesScope, rules })` — Unmonitor/Search with series scope off; Unmonitor & Delete Files only when an enabled criterion is one episode's own (`hasEnabledPerMemberCriteria`), else it keeps unmonitoring the series. Every caller passes the rules (the Pending listing keeps them out of the response, `actsOnEpisodes` in `loadActionLookups`).
- **Whole seasons** (`ActionRecord.seasonScope`, `SeasonScope`): an episode-scoped Unmonitor (Only, or & Delete Files) on criteria that decide per season also unmonitors seasons whole.
  - Criteria decide per season under `isSeasonDetermined` in group-scope.ts: an enabled Season Number / Seasons Behind Latest, every other enabled criterion member-constant.
  - Rule-set paths pass `ruleSetSeasonScope` → `matched`: a season qualifies unless an exception protects an episode of it, or another library holds an episode that is no copy of a matched one — never judged from the coverage-narrowed members.
  - The query route passes `selected`: every episode any library holds of the season is a member or a copy.
  - Either way every member of the season must have resolved in Sonarr (`wholeSeasonsOf` in `actions.ts`, the show by `resolveSeriesKey`).
  - The executor unmonitors the episodes (missing ones included) through `episode/monitor`, then the season flags through `setSeasonsMonitored` (`POST /api/v3/seasonpass`, no series PUT).
  - Unmonitor & Delete Files resolves its members once and hands them to the delete; with no member list it changes nothing.
  - The Pending listing returns `ruleSet.wholeSeasons` (the **Whole seasons** chip); `buildActionBatches` splits an oversized show at season boundaries.
- The same signature and coverage rules drive the Pending page's "estimated" rows (`GET /api/lifecycle/actions`); the pending-bytes estimate (`GET /api/lifecycle/stats`, `computeDeletionStats`) counts only delete actions, which are always re-schedulable, so it counts every delete rule set's match without a PENDING delete action. The Pending page's Execute acts on exactly what the row lists (`episodesToExecute`).
- **Grouped-action hold**: `AppSettings.groupedActionsHeldUntil` (migration `0024`) is applied wherever a grouped action gets a date (`src/lib/lifecycle/grouped-action-hold.ts`: scheduling, the reschedule route, estimated rows); null on a new install, inert once passed.
- After **all** rule sets, `processLifecycleRules` calls `syncAllCollections(userId)` **once** (below, "Plex Collections").

**Deletion ceiling** (`AppSettings.maxAutoDeleteItems`, `src/lib/lifecycle/delete-ceiling.ts`): opt-in limit on how many items one destructive run may act on.

- `null` (default) = unlimited; a non-positive value reads as `null`.
- Counted per run across all rule sets over `isDestructiveActionType` actions only, and it **holds the whole batch** rather than trimming.
- Enforced on all three bulk paths: `executeLifecycleActions` (blocked actions stay PENDING — the Pending page's Execute is the manual approval), `POST /api/lifecycle/actions/execute` and `POST /api/query/actions`.
- A held run notifies Discord (`src/lib/lifecycle/deletion-held-notice.ts`): a scheduled run every time; a hand-started one — or a scheduled run queued through an API key (`throttle`) — at most once per 15 min via a pinned stamp.
- `checkDeleteCeiling(userId, types, kind)` words the refusal per run kind.

**Phase 3 — Execution** (`executeLifecycleActions`)

- **Two passes**: pass 1 applies every cancel-or-narrow check (item existence, MUSIC+Seerr, exception, stale match, identity swap, member-set intersection, whole-record protection) and collects survivors; the deletion ceiling counts survivors only; pass 2 executes. Pass 1's cancellations are deleted in slices afterwards (`deleteMany`). Detection and execution read only the snapshot keys they use (`loadStoredMatches(ruleSetIds, keys)`, `loadStoredMatchMembers`, `src/lib/lifecycle/match-snapshot.ts`).
- **Identity-swap guard** (a Plex Fix Match / Jellyfin Identify rewrites a row to another work under the same id): before acting, the executor compares the action's own snapshot with the joined row via `matchIdentityChange` (`src/lib/lifecycle/match-identity.ts`), and on a change cancels the action **and clears that item's `RuleMatch`**.
  - The snapshot is `mediaItemTitle`/`mediaItemParentTitle`/`mediaItemYear`/`mediaItemExternalId`, written by `scheduleActionsForRuleSet`. It lives on the action, not the match.
  - A grouped action's snapshot holds the GROUP (title = show/artist, parent null) against a representative episode/track — compare at the right level, never title to title.
  - Force-retry (`POST /api/lifecycle/actions/[id]`) runs the same check (409), narrows a member-scoped action's members to the current match's `memberIds`, drops excepted members, and refuses when none remain or a whole-record action has an excepted member.
- **Direct execution identity check**: `POST /api/lifecycle/actions/execute` compares each item with `RuleMatch.itemData` (title at the level Arr validates, the Arr-family id when the snapshot has one — a lost id is not a change — and the movie year ±1) and answers **409, executing nothing**, on a change; the refusal says to re-run detection, which re-snapshots via `identityFingerprint`. A snapshot without a title passes.
- **Whole-record exception guard** (`exception-guard.ts`): a whole-record destructive action (`DELETE_SONARR`/`DELETE_LIDARR`) is cancelled when ANY item of the same group carries an exception, even one never matched. The group is `protectionKey(item)` — **`seriesKey` for SERIES**, normalized artist title (+ id via `protectionKeys`/`isGroupProtected`) for MUSIC. Its lookup searches `parentTitle` OR `seriesKey` (OR, for MUSIC, the artist's MusicBrainz id) and re-keys through `protectionKeys` (legacy rows collide via `seriesKeyFromTitle`). Enforced in the scheduled executor (batch-resolved once, skipped with no exceptions), the manual execute route, force-retry and the query-actions route.
- **Single-flight** (`src/lib/lifecycle/execute-in-flight.ts`, pinned set; `tryBeginExecute`/`endExecute`; `tests/integration/lifecycle/execution-concurrency.test.ts`):
  - The manual execute route and force-retry are scoped by rule set id — a run claims the whole scope (Execute All) or only its items — and the query-actions route by `query:<userId>`; a collision answers 409.
  - The scheduled executor takes the same lock per item in pass 2 (an item held elsewhere stays PENDING).
  - Query runs and rule-set runs exclude each other as whole runs:
    - rule-set runs count themselves per user (`tryBeginRuleSetExecution`/`endRuleSetExecution`) and are refused while a query run holds `query:<userId>`;
    - a query run claims through `beginQueryExecution`, waiting up to `QUERY_EXECUTION_WAIT_MS` (60 s) for counted rule-set runs.
  - Under the item lock pass 2 re-reads the action and leaves for the next run one that is gone, not due, changed since load (`updatedAt`), on a disabled or held (`actionHoldFor`) rule set or one whose version changed since load (below, "Runs under way when a save lands"), or newly protected (`newlyProtected`).
  - Pass 1 cancels with `deleteMany`, pass 2 records with `updateMany`; a row removed mid-call has its result recorded as a new history row (`recordVanishedAction`; `recordHistory` in `run-actions.ts`).
- File deletes go through `deleteFilesConfirmed` (chunked, a timed-out chunk confirmed by reading the files back; arr-api skill), so an app that outlives the request does not record a delete that happened as FAILED.
- Tag operations run first, then the main action. Title validation via `normalizeTitle()` stops acting on the wrong Arr record. `extractActionError()` extracts the HTTP status and body.
- Completed actions record `deletedBytes` (`MediaItem.fileSize` or the sum over members; a whole-series delete sums every episode of the show in its library by `seriesKey`). Deletion stats: `GET /api/lifecycle/stats`; reset via `POST /api/lifecycle/stats/reset` (`AppSettings.deletionStatsResetAt`).
- **Preserved date added of deleted media**: every path that runs an action (scheduled executor, `executeActionsForItems`, the `[id]` retry) calls `captureDeletedAddedAt` before `executeAction` and `forgetDeletedAddedAt` right after it succeeds (`src/lib/lifecycle/deleted-added-at.ts`; both never throw), so a re-download is new rather than inheriting the deleted copy's date. A new execution path must do the same (`sync-engine` skill, "Original date added").
- **Manual run results**: an executor's `ActionOutcome.notActedOn` names the episodes or tracks it left alone (unresolved, numbered differently, gone from the library, a file shared with an unmatched member); `executeActionsForItems` collects them (`notActedOn`, at most `NOT_ACTED_ON_LIMIT`, and `notActedOnCount`) beside `failures`, and the query-actions and execute routes return all three (`src/lib/lifecycle/action-report.ts`). Both pages report through `toastActionResult` / `ActionResultDialog` (`src/components/action-result-dialog.tsx`): green only with no failure and nothing left alone, otherwise the toast opens the reasons.
- **Execute progress**: `POST /api/lifecycle/actions/execute?stream=1` (the Pending page; never under an API key) streams the run as NDJSON (`progressStreamResponse`, one `execute` phase from `executePhaseUpdate`, shared with the query route), refusals before the run staying plain JSON with their status; the stream holds the execute lock until the run ends (`adoptLock`).
- **The ad-hoc query-actions route** (`/api/query/actions`) refuses (400, before anything else) a whole-record action on results whose criteria a rule set with the scope off could not follow under that action. No `/api/v1` route reaches it.
  - `queryActionScopeViolation` (`src/lib/query/action-scope.ts`, client-safe) is `groupScopeViolation(type, false, query.groups, action)` with the action as the route runs it — tags, search after, and `episodeScope`; the reason is `queryActionScopeError`.
  - `episodeScope` is `queryActionEpisodeScope(type, includeEpisodes, actionType, criteria)`: Sonarr Unmonitor/Unmonitor & Delete Files/Search act on the selected episodes only in episode view or on a query with an enabled per-episode criterion (`hasEpisodeLevelRules` — a grouped show row then stands for its matched episodes, as the converted rule set with series scope off runs them). Otherwise, grouped by show, they act on the whole series, so they count as whole-record there.
  - File deletes and episode-view Unmonitor/Unmonitor & Delete Files/Search stay free.
  - The route also refuses an action on any instance but the query's own (`arrServerIds[family]`) or a disabled one when the query uses Arr criteria.
  - It collapses items to one action per Arr record (`collapseActionItems`, `src/lib/query/collapse-actions.ts`, members unioned).
  - It checks the deletion ceiling against the whole run (client-sent `runUnits` from `countActionUnits` in `src/lib/query/batch.ts`, plus a per-`runId` total, answering `stopped: true` past the ceiling).
  - `buildActionBatches` keeps an artist's tracks in one batch and the client refuses an oversized show for a whole-record action (`oversizedActionGroup`).
  - Records already acted on are remembered per `runId` (`src/lib/query/run-records.ts`, pinned store) and skipped.
  - Tag changes on a whole-record delete (`deletesArrRecord`) → 400.
  - **The query engine leaves out a media type whose Arr criteria nothing can answer** (`resolveQueryArrScope` in `fetch-arr-data.ts`) and says why in `QueryResult.warnings`.

**Lifecycle listings**

- `GET /api/lifecycle/actions` (Pending) reads PENDING actions, settled non-destructive actions, action-enabled match keys and lookups (`loadActionLookups`) in parallel, and loads full match rows only for matches with no action yet. Group rows are rolled up with `src/lib/lifecycle/group-aggregate.ts` (`loadGroupMemberStats`, `aggregateGroupMembers` — `null` for a movie — and `memberIdsFromItemData`), shared with `/api/lifecycle/rules/[id]/diff`; totals come from the members' current rows. A row without `matchedEpisodes` renders as an episode in `MediaTable` and the side panel.
- `GET /api/lifecycle/rules/[id]/members?mediaItemId=` lists a stored match's `itemData.memberIds` as their current rows (title, album, season/episode, size; sorted season → episode, MUSIC by album first; `missing` counts deleted members). The Matches page reads it through `MatchMembersList` (`src/components/match-members-list.tsx`): collapsed under a show/artist row's title in the table view, open in the side panel's `contextSection` (the card view's and the phone's way in).
- `GET /api/lifecycle/rules/matches` reads each snapshot as `"itemData"::text` and splices `detectedAt` in (`matchItemJson`, `src/lib/lifecycle/match-json.ts`, `jsonTextResponse`), ordered `detectedAt DESC, id`. `GET /api/lifecycle/actions`'s Completed/Failed/All listing (`?status=`) picks the newest action per (rule set, item) with `DISTINCT ON` (`latestActionIdPerPair`). `GET /api/lifecycle/exceptions?idsOnly=1` answers `{ mediaItemIds }`.

**Rule set edits**: a PUT clears all `RuleMatch` rows and cancels all PENDING actions by default. `clearMatches=false` (config-only save) keeps matches and re-snapshots the action config onto PENDING actions — except when `arrInstanceId` changes on a rule set with Arr fields, or `seriesScope` changes, which always clear (the editor counts both in `rulesChanged`).

- **`actionHoldOf(ruleSet)`** (`src/lib/lifecycle/held-actions.ts`, client-safe; the subject carries the rule set's action — select `HOLD_ACTION_SELECT`) is the one predicate every path that runs a rule set's actions checks (`tests/integration/lifecycle/group-scope-gate.test.ts`).
  - The paths: the scheduled executor (before pass 1, and in pass 2's re-read under the item lock), the manual execute route (so Execute All and the public API's execute) and force-retry, each answering 409 (the executor leaves them PENDING and logs why).
  - The executor and force-retry, which run a stored action's own snapshot, check **`actionHoldFor(ruleSet, action)`**: the rule set's hold, or the group-scope hold that snapshot (read as armed) makes.
  - Two holds:
    - `groupScope` — a per-episode/per-track criterion could make a whole show/artist the action's target (`groupScopeViolation` with the action). It is read from the rule set itself, so an action pending before the rule existed is held without a detection run, and released only by an edit (the reason text says so).
    - `edited` (`actionsHeldSince`, below).
- **A save that changes what the rule set matches holds its actions** until detection re-checks them: it stamps `RuleSet.actionsHeldSince` (migration `0031`), with or without `clearMatches` (a detection run already under way read the old rules).
  - Such a save: rules or servers that differ from the stored ones (`rulesChanged`/`serverIdsChanged`, `src/lib/lifecycle/rule-set-matching.ts` — the editor resends both on every save, and jsonb reorders keys), a series-scope change or an Arr-scope change.
  - So do two saves with the same rules (`releasesStoredMatches`, same file):
    - sticky matches turned off (what only stickiness kept would otherwise run before detection drops it);
    - a disabled rule set enabled again — the editor's or the list switch's, whose matches detection left frozen while it was off.
  - The editor counts both in `rulesChanged` (Save and re-detect / Save only).
- While it is set nothing of the rule set runs: the scheduled executor leaves its due actions PENDING, untouched and logged (filtered before pass 1; pass 2's re-read checks it again), and the manual execute route (so the public API) and force-retry answer 409.
- `detectAndSaveMatches` releases it after evaluating and writing the rule set's matches (`releaseHeldActions`; not on its skip paths), and only for the stamp read with the rules it evaluated (`RuleSetConfig.actionsHeldSince` — leave it out and nothing is released), so a save landing mid-run stays held. The still-matching actions keep their dates; the executor's stale-match/member checks and scheduling cancel the rest. `tests/integration/lifecycle/save-only-holds-actions.test.ts`.
- **Runs under way when a save lands — the rule-set version** (`ruleSetVersion` / `RULE_SET_VERSION_SELECT` / `lockRuleSetAtVersion` in `rule-set-matching.ts`): every step that writes or acts compares the version it read with the row's (`tests/integration/lifecycle/detection-races.test.ts`).
  - Nothing serialises detection: the scheduled run and `/api/lifecycle/rules/run` overlap, and the hold alone cannot tell an old run's writes from a new run's.
  - The version is the canonical rules, scope, servers and tags as sets, Arr instance, enabled, sticky, the action config; not the name, collection, notifications or the stamp.
  - Detection's match write and its hold release run in one interactive transaction (`commitDetection`, 10 min timeout) that first takes `SELECT … FOR UPDATE` on the rule set row and re-reads it. A different version rolls back and returns `discarded` (the processor `continue`s; `runDetection` reports `DISCARDED_REASON` in `failures`, so the run route lists it in `skipped`).
  - `scheduleActionsForRuleSet(…, { expectedVersion })` does all its reads and writes in one such transaction and changes nothing on a mismatch. Callers pass the version detection evaluated: the processor's row, `runDetection`'s `results[].version`.
  - The lock makes a concurrent PUT wait for the commit, after which the PUT stamps a new hold.
  - The scheduled executor loads `RULE_SET_VERSION_SELECT` with each action and pass 2's re-read leaves an action whose rule set's version changed since (the members pass 1 kept are the old rules').
  - The execute route passes `executeActionsForItems` a `beforeEach` that re-reads the rule set before every item and stops the loop on a changed version or a hold: `stopped` (`{ reason, remaining }`) → 409 when nothing ran, else 200 with `stopped`; the API budget is refunded for the items left.
  - RuleSetConfig `version` and `expectedVersion` are optional — omitted, nothing is checked (tests calling the functions directly).
- **The Pending page shows the hold**: `GET /api/lifecycle/actions` (every `?status=`, so the v1 mirror too) returns each group's `ruleSet.actionsHeldSince` (ISO or null) and `ruleSet.scopeHoldReason`, read with the rule-set lookups (`loadActionLookups`), never per row.
  - `ruleSet.scopeHoldReason` is the group-scope hold's reason, from its rules, scope and action, or null; `rules` and `actionEnabled` are read for it and never returned.
  - The page marks the group and its pending/failed rows with a **Held** chip and disables Execute, Execute All (which says how many it skips) and Retry, the reason on hover (`isActionHeld`/`heldActionCount`/`holdReasonOf`/`heldCountLabel` in `src/lib/lifecycle/held-actions.ts`, controls in `src/components/held-actions.tsx`, which take the reason string).
  - The 409s stay the guard.
  - It re-reads on `lifecycle:detection-completed`, which both detection paths (`processLifecycleRules`, `/api/lifecycle/rules/run`) emit after releasing; a refused Execute re-reads at once. No other event or poll.

## Plex Collections (merge)

A `Collection` is a reusable Plex-collection definition (`name`, `sortName`, `homeScreen`, `recommended`, `sort`, `sortDirection`) scoped to one `LibraryType`; a `RuleSet` references it via optional `collectionId` (`onDelete: SetNull`), and several rule sets may share one.

- **Union membership**: `syncCollection(collection, contributions, cache)` (`src/lib/lifecycle/collections.ts`) sets membership to the union of every contributing rule set's matches — **never sync a collection per rule set**.
- **Driven from `RuleMatch`**: `syncCollectionById(id)` builds contributions from every enabled assigned rule set's persisted matches (`buildContributionsFromMatches`); an orphaned collection resolves to an empty union (removing it on Plex). `syncAllCollections(userId?)` does every collection in scope.
- **Sort fields and direction** (`src/lib/lifecycle/collection-sort.ts`, client-safe: `COLLECTION_SORT_FIELDS`, `COLLECTION_SORT_OPTIONS`, `asc`/`desc`; migration `0034`): a new field needs an entry in both the field list and `MEDIA_SORT_SQL`.
  - Only `ALPHABETICAL`/`RELEASE_DATE` ascending use Plex's own mode (1/0, `plexCollectionSortMode`).
  - Every other field and either of those descending set Plex's custom mode (2) and the sync orders the members itself (`applyCustomOrder`), a missing value last in both directions, ties keeping Plex's order.
  - Values come from `actionDateValues` (ACTION_DATE) or `mediaFieldValues` (`MEDIA_SORT_SQL`):
    - a stored row by `ratingKey` in the library;
    - a series-scope show folds its episodes by `LOWER(TRIM("parentTitle"))` — MIN release/added, MAX last played, SUM play count/size/duration, AVG ratings;
    - Title reads the show's `titleSort` from Plex's show listing, as Plex's own alphabetical mode does.
- **Order preview** (`POST /api/lifecycle/collections/order-preview`, NDJSON via `progressStreamResponse`; the rule editor's **Preview Order** → `CollectionOrderPreviewDialog`): reads only.
  - `previewCollectionOrder` (`src/lib/lifecycle/collection-order-preview.ts`) runs the sync's own steps — `planLibraryMembership`, `collectionSortValues`, `orderCollectionKeys`, `planCollectionMoves` — so a change to the sync's membership or ordering lands in both.
  - The editor's unsaved rule set is evaluated through `evaluateEditorRuleSet` (`src/lib/lifecycle/editor-evaluation.ts`, the one routing shared with the rule preview and diff), exception-filtered, and contributes in place of its stored matches (`buildContributionsFromMatches(collectionId, excludeRuleSetId)` for the others; `buildEditorContribution` marks stored copies as `copyOf`).
  - `editorPendingActions` keeps a candidate's PENDING date and estimates now + delay for the rest (`estimated`) only where `scheduleActionsForRuleSet` would schedule (same signature and coverage rules over the editor's config, same grouped-action hold).
  - With sticky matches on and the rule logic unchanged (`rulesChanged`/`serverIdsChanged`, scope, the Arr instance when Arr criteria are used) the stored matches stay in (`loadMatchedItems`).
  - An existing collection's current order is read under its stored name (`plexName`), as the save renames it on Plex first.
  - Per library it reports `status` (`ok`, `currentUnknown`, `untouched`, `skipped`, `error`), items with value and old/new position, the members leaving, and the move count.
- **Ordering**: `ACTION_DATE` sort pools PENDING actions of all contributing rule sets, so collection sync runs **after** action scheduling (`processLifecycleRules` after its loop; the manual path via `syncCollectionsAfterDetection` from `/api/lifecycle/rules/run`).
- **Fewest Plex calls**: a pass shares a `CollectionSyncCache` (`collection-sync-cache.ts`) keyed by **library id**; settings Plex already holds are not rewritten; a custom order uses the fewest `move`s (`planCollectionMoves`). Exclusions go through `removeItemsFromCollections(userId, removals)`, grouped by library and collection (`removeItemFromCollections` is the one-entry form). Every write is preceded by `markSelfWrites` (the `realtime-events` skill).
- **CRUD**: `GET/POST /api/lifecycle/collections`, `PUT/DELETE /api/lifecycle/collections/[id]` (PUT renames on Plex + re-syncs; DELETE removes from Plex and detaches rules), `POST /api/lifecycle/collections/sync` (`{ collectionId }`). Managed from the rule editor's collection dropdown. `RuleSet` has no inline collection settings (migration `0010_add_collections`).

## Artist identity

No artist-identity column exists: tracks carry the artist as `parentTitle`, and every track stores its ARTIST's MusicBrainz id as `MUSICBRAINZ`. `src/lib/media/artist-key.ts` (client-safe) holds the rules; `normalizeArtistTitle` (same function as `normalizeSeriesTitle`) is used by every artist-title comparison.

- **Grouping** (`splitArtistGroupByMbid`): the artist-scope engine (`evaluateMusicScope`) and Test Media group by `parentTitle`, splitting a title group by id ONLY when every track carries an id and there are two or more distinct ones. Any untagged track keeps the group whole.
- **One artist under two ids** is invisible to the grouping, so `executeDeleteLidarr` runs `refuseSplitArtistDelete` (`lifecycle/actions.ts`): it throws (FAILED) when Lidarr resolves another id carried by the same title in the library to the same artist, or when the title carries more than `MAX_SPLIT_ID_CHECKS` (10).
- **Whole-artist exception guard** (`protectionKeys` + `isGroupProtected` in `exception-guard.ts`, used by every protection check): an artist is known by its normalized title AND its id, and an exception protects a target sharing EITHER — over-blocking only skips a delete. `findExceptionProtectedGroups` looks exceptions up by the targets' ids and by title case-insensitively. `hasProtectionGroup` is the "has a group" gate. `protectionKey` remains the title/SERIES key.
- Display listings (artist view, server presence, Exceptions grouping, query batching) still group by normalized title; `collapseActionItems` keys an artist by its id.

## Naming lifecycle actions

- **lifecycle actions** → `actionTargetTitle` (`src/lib/lifecycle/action-target.ts`): named by the show, `"<Show> SxxExx"` only when the action acts on exactly one episode.
  - That episode need not be the representative, so callers pass the members' rows as `memberEpisodes` (`loadMemberEpisodes` in `member-episodes.ts`, or rows `loadGroupMemberStats` already loaded).
  - Used by the executor's logs and Discord summaries, `executeActionsForItems`, force-retry and the Pending rows (`buildActionMediaItem`); the name goes to `executeAction` as `targetTitle`.
  - A run action is named from its snapshot (`snapshotTargetTitle`).
  - `actionTitleSnapshot` is what every COMPLETED/FAILED write stores (`mediaItemTitle`/`mediaItemParentTitle`: a series action keeps its show, parent null; `mediaItemSeasonNumber`/`mediaItemEpisodeNumber` for a one-episode action only).
  - The scheduled executor stores the members it actually acted on.
