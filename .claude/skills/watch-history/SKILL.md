---
name: watch-history
description: Watch history — the WatchHistory table, the completed-play predicate, native Plex/Jellyfin/Emby history sync, play-state reconciliation, the Tracearr import (passes, joining, backfill, status), and the Tracearr public REST API reference. Use when touching watch history, play counts / last played, Tracearr, or any code reading WatchHistory.
---

# Watch history & Tracearr

- A `WatchHistory` row is **one play event** (per-item aggregates are `MediaItem.playCount`/`lastPlayedAt`). `source` is `"NATIVE"` (the server's history API; also the migration default) or `"TRACEARR"`. Native rows populate only `serverUsername`/`watchedAt`/`deviceName`/`platform`. Tracearr rows add `sourceEventId` (the resume-chain id; `@@unique([mediaServerId, sourceEventId])`, NULL for native rows), `referenceId`, completion columns (`watched`, `percentComplete`, `state`, `progressMs`, `durationMs` (summed in-window watch time), `totalDurationMs` (runtime), `segmentCount` (>1 = resumed), `stoppedAt`), client columns (`player`, `product`) and stream columns (`isTranscode`, `videoDecision`, `audioDecision`, `bitrate` kbps, `resolution`, source/stream codecs, Json `transcodeInfo`, `subtitleInfo`, `streamQuality`).
- **Completed-play predicate** — `src/lib/media/watch-completion.ts` holds both dialects: `completedPlaySql(alias)` (raw SQL, `watched IS DISTINCT FROM false`) and `COMPLETED_PLAY_FILTER` (Prisma, an explicit `OR [true, null]`). Both must admit the NULL a native row carries.
  - A partial or still-running Tracearr play is stored and shown but must not count as a play: `playCount`/`lastPlayedAt` are monotonic, so one such row would permanently disarm every "not played in N months" rule.
  - Consumers that must use it:
    - **both** helpers in `watch-reconcile.ts` (change both or neither);
    - the `watchedByUser` rule in **both** phases (Phase-1 relation filter in `conditions/where-builder.ts`, Phase-2 eager loads in both engines);
    - the removed-item eager load in `/api/lifecycle/rules/[id]/diff`;
    - **both** Seerr watch-correlation paths (`request-stats.ts`, `/api/seerr/users/[userKey]/requests`).
  - `watch-analytics.ts` deliberately does not (engagement, not deletion). A new consumer must decide explicitly.
- **`src/lib/sync/watch-reconcile.ts`** reconciles the server-wide per-user `WatchHistory` into `playCount`/`lastPlayedAt` (and through them `seriesLastPlayedAt`, `watchedEpisodeCount`, `watchedEpisodePercentage`), because item sync derives play state from account-scoped metadata (Plex admin token views; Jellyfin/Emby admin `UserData`). Monotonic (`GREATEST`/`Math.max`).
  - `reconcileWatchStateFromHistory(serverId, { mediaItemIds? })` runs (non-fatal) after every `syncWatchHistory`: scoped to the items written after an append, a Tracearr run or recovery (nothing when nothing was written); unscoped after a native full replace or with `reconcileAll`.
  - It also runs unscoped in `syncMediaServer` whenever `skipWatchHistory` is set.
- **Native path** (`syncWatchHistory`): full replace (delete this server's rows, re-insert what the server reports) in 5,000-row `unnest` batches (`BATCH_SIZE`).
  - **It appends instead** only when all of these hold: the realtime manager enqueued `TASK_SYNC_WATCH_HISTORY` with `incremental: true`, the client asserts `supportsHistorySince` (Plex), `watchHistorySyncedAt` is set, and a stored row exists to resume from.
  - The append asks Plex `viewedAt>=` (newest stored play − 1 h; written into the URL verbatim — Plex ignores the percent-encoded form), drops older entries client-side and dedupes the overlap on item + user + `watchedAt`.
  - The jobKey `watch-history:<serverId>` is shared with `/api/sync/by-type`'s deferred full refresh; `enqueueJob` drops the `incremental` flag while a full replace is still queued under the key (`keepQueuedFullReplace`).
  - Both modes take a per-server `pg_advisory_xact_lock` (the History page's Refresh runs outside `MAIN_QUEUE`).
  - The scheduled dispatcher, Refresh and the full sync keep the full replace (which also reconciles plays the server deleted).
  - On abort the native path **throws** (rolling back the replace).
- **Progress** (`src/lib/sync/watch-history-progress.ts`): `POST /api/media/history/sync` streams one phase per server (`key` = server id), terminal result `{ success: true, counts }` (a failed server `-1`). Native reports a real `fraction`; Tracearr omits it (keyset API, no total) and reports counts, rendered as an indeterminate bar — **never synthesise a percentage**. The reporter and `AbortSignal` are optional; only the streaming route supplies them.
- **Source per server**:
  - `MediaServer.tracearrServerId` + an enabled `TracearrInstance` → Tracearr import; no mapping → native.
  - Mapped but the instance is disabled/deleted → **skipped outright** (a native fallback deletes the imported rows and double-counts after re-enable).
  - The serving instance is found by asking each enabled instance which servers it monitors (`listServers()`; a single instance short-circuits; an unreachable one is skipped).
  - The importer drops any `NATIVE` rows for the server once its own rows have landed, only while the server is still mapped to the run's Tracearr server: after an unlink the NATIVE rows are the server's fresh history. `purgeNativeStratum` does the `FOR SHARE` check and the DELETE in one transaction, like `writeBatch`, and is skipped outright when a write already hit `TracearrMappingChangedError`.
  - Changing the mapping in `PUT /api/servers/[id]` (either direction, Tracearr→Tracearr included; `tracearrMappingChanged`) wipes that server's `WatchHistory` once, resets `tracearrBackfillComplete`, `tracearrBackfillCursorAt`, `tracearrOldestPlayAt` and `tracearrForwardResumeAt`, and clears `watchHistorySyncedAt` in the same write.
  - A mapping change is refused (409) when another server already maps that `tracearrServerId`.
  - Play state is not walked back, and **Tracearr-side deletions do not propagate**.
- **Client** (`src/lib/tracearr/tracearr-client.ts`, read-only axios) spans two API versions:
  - `/api/v1/public/health` — connectivity and the server list (where the client reads `server_id` UUIDs; the current v2 spec also lists them at `/servers`).
  - `/api/v2/public/history` — plays (carries `rating_key` + TVDB/TMDB/IMDB ids, keyset-paginated, **newest first**). Plays under 2 minutes that never crossed the watched threshold are absent — never read a missing row as a join failure.
  - `/api/v2/public/users` — the account-name map.
  - A 429 is retried once with a bounded delay (`BULK_RATE_LIMIT_MAX_RETRIES` = 5 for the archive walk, `getHistoryForItem` and `/users`).
  - A `HistoryRecord` is a resume-chain aggregate: a re-sighting must UPDATE the row.
  - `findOldestPlayAt(tracearrServerId, { signal?, floor? })` bisects `until` at hour precision between `floor` (default 2008-01-01) and the newest play (~19 calls); stored once per server in `MediaServer.tracearrOldestPlayAt`, best-effort.
- **Import** — `syncTracearrHistory(serverId, { onProgress?, signal?, passes?, deadlineMs?, yieldTo? })` → `{ count, backfillPending, backfillOutcome?, joinIndex? }`:
  - **FORWARD** pass: `since = MAX(watchedAt) − 1 h`, reaching further back to the oldest still-open chain (not watched, or not stopped), clamped to 7 days before `MAX` and never past now; skipped with no watermark. **BACKFILL** pass: `until = MIN(watchedAt)` (inclusive; the boundary play is merged), walking older until exhausted. A lone forward watermark is unsafe on a newest-first API: an interrupted first import would abandon all older history.
  - **An unfinished forward window is resumed** from `MediaServer.tracearrForwardResumeAt`: the next forward `since` is `min(row-derived since, resume point)` (past the 7-day clamp), so a forward walk that stops after a page does not leave the stretch below its newest plays unread once `MAX` has moved past it.
    - `recordForwardResume` records the walk's `since` (kept at the oldest) before committing a page that stores rows while more pages follow. No write in the steady state (a one-page catch-up).
    - Only an exhausted forward walk clears it (`clearForwardResume`, only a point at or after its own `since`).
    - A targeted write (`importTracearrRecords`, i.e. recovery) that would store a play newer than the newest stored one records the current row-derived `since` the same way first (`holdForwardWatermark`, before the write commits). An older play, or a server with no rows (its resume point already is its watermark), records nothing.
  - **Boundaries come from the rows** (`resolveImportWindow`: three subqueries — not one `FILTER` aggregate, which defeats the `(mediaServerId, source, watchedAt)` index).
    - Persisted state is only `MediaServer.tracearrBackfillCursorAt` (how far a backfill walk reached; measured per walk, never inherited from the forward pass), `tracearrBackfillComplete` and `tracearrForwardResumeAt`.
    - "Complete" with no Tracearr rows is **not** stale by itself: an archive whose every play is unjoinable completes having stored nothing.
    - It is stale (`staleBackfillState`, reset in the DB together with the cursor and the resume point) only when `watchHistorySyncedAt` has also been withdrawn (a restore by an earlier version) or no forward watermark is recorded (a walk completed before one was).
    - Purge, disable-with-delete, a source change and restore reset the flag themselves.
  - **A server holding no Tracearr rows** has no row-derived forward `since`, so `tracearrForwardResumeAt` is its forward watermark (`rowlessForwardStart`):
    - a backfill slice that leaves no rows records its upper boundary (`until`, or its start when walking from the newest play) − 1 h when none is recorded, in the slice's compare-and-set state write;
    - the forward `since` is that point;
    - an exhausted forward walk that still stored nothing moves it to its own start − 1 h instead of clearing it;
    - it is not a gap for the marker (`forwardGapOpen` needs rows).
  - `walk()` returns `"exhausted"` **only** when `nextCursor === null`; cancel, page cap, stalled cursor, deadline, yield and a mid-run mapping change are `"stopped"`; fetch/write errors are `"errored"`. Only an exhausted walk that **saw at least one record** may mark the backfill complete.
  - `syncWatchHistory` runs `passes: "forward"` only (bounded; the user may be waiting) and enqueues `TASK_TRACEARR_BACKFILL` on every Tracearr run — not only while `backfillPending`, since a finished walk's job runs the re-added-item recovery — unless that job is backing off (`isJobRetrying`).
  - On cancel the importer breaks at the next page (the signal also aborts the HTTP call and rate-limit waits) and keeps what it wrote — resumable in both directions; the route reports `cancelled: true`.
  - **The account-name map is a precondition of every writing pass** (forward, backfill, recovery): `getServerAccountNames()` maps `server_user_id` → the media server's own username (the vocabulary `serverUsername` and `watchedByUser` use; `user.username` is Tracearr's cross-server label). Missing **or empty** → the run writes nothing and the backfill reports `"errored"`.
  - Upsert on `@@unique([mediaServerId, sourceEventId])` is `ON CONFLICT DO UPDATE`, **non-regressive** (`since` also narrows the aggregation): `GREATEST` for `percentComplete`/`progressMs`/`durationMs`/`segmentCount`/`stoppedAt`, `watched` and `isTranscode` latch, descriptive columns `COALESCE(excluded, stored)`.
  - `writeBatch` runs in a transaction that selects the `MediaServer` row `FOR SHARE` with the expected `tracearrServerId` (`TracearrMappingChangedError` → `"stopped"`), and re-checks item existence just before inserting (the walk's catch stays the backstop for the residual race).
  - `MAX_PAGES` (20,000) is a runaway-cursor backstop only; the per-page dedup set is page-scoped. The next page is prefetched while the current one is written (aborted if unused). The join index is built lazily on the first page holding this server's records and handed to recovery. Instance-ownership probes run in parallel.
  - `watchHistorySyncedAt` is written at the end of any run whose account map loaded, whose archive walk is complete, and that leaves no unfinished forward window (`forwardGapOpen`: one this run left, or a recorded one reaching back past the rows' own `since` that this run did not walk to its end) — the completion write omits it then too, and the run that closes the window writes it.
- **Joining** (`src/lib/sync/tracearr-join.ts`) — **a dropped play beats a wrong one** (a wrong `serverUsername` arms `watchedByUser` DELETE rules and nothing revisits the row).
  - `rating_key` → `MediaItem.ratingKey` on the server, then corroborated: the type must match, plus `contradictsIdentity` at the same granularity.
  - **Episodes compare `grandparent_rating_key`**: never provider ids (Tracearr sends episode-level ids while we store series-level ones), never season/episode numbers.
  - Movies and tracks compare TMDB/IMDB ids (never TVDB) where both sides carry one.
  - Absence on either side is accepted.
  - The provider-id fallback (`tmdb_id` → `imdb_id`, never TVDB) is for movies and tracks only — **never episodes**.
  - Every ambiguity (two rating-key hits, two same-type rows sharing a provider id, a type mismatch or contradiction) is a skip.
  - **Canonical-media fallback** (`resolveByCanonicalMedia`): a record left `unresolved` that carries `media_id` (`canResolveByCanonicalMedia`) is retried after its page through `TracearrClient.getMedia` (`GET /api/v2/public/media/{id}`; 404 and other permanent 4xx → null; 401/403 → `TracearrMediaUnavailableError`; malformed availability entries dropped). The resource must be the record's media type; only this server's live availability entries (`removed_at` null) count, and their `rating_key`s must resolve to exactly one row of that type. A movie/track row must not contradict the resource's ids (with no live copy indexed it takes the provider-id fallback on them); an **episode** row's `grandparentRatingKey` must be a live key of the resource its `show_media_id` names (looked up too; its `media_type` is not checked) — no show or no show key is a skip. Lookups run `CANONICAL_MEDIA_CONCURRENCY` (4) at a time; answers are cached per instance + id (`CANONICAL_MEDIA_LIVE_TTL_MS` 30 min for an answer naming a live copy, `CANONICAL_MEDIA_TTL_MS` 6 h otherwise; bounded, pinned to `globalThis`). A 401/403 logs one WARN and answers "no media" for the rest of the run. **Any other failure throws before the page commits** (the run ends `"errored"`, the page is re-walked); a cancel, or the slice deadline once the call has fetched at least one answer, returns `"stopped"` without committing (fetched answers stay cached, so the next slice gets further). Counted as `viaCanonicalMedia`. Recovery uses it too (`importTracearrRecords`' `canonical` argument).
  - **`Int` columns**: `asInt` rounds a fraction and stores NULL for a value outside Postgres `INTEGER` (one out-of-range value used to fail its page on every retry); `outOfRangeIntCount` feeds the summary line's "out-of-range value(s) stored as empty".
  - The index is built once per run with two queries.
- **`TASK_TRACEARR_BACKFILL`** (`tracearr-backfill`, payload `{ serverId }`, `MAIN_QUEUE`, `maxAttempts: 3`): runs the backfill pass for a 5-minute slice (`TRACEARR_BACKFILL_SLICE_MS` — bounded below by the per-run join-index cost, above by `MAIN_QUEUE` being serial), then `invalidateMediaCaches()`, then re-enqueues while `backfillPending` (not after an `"exhausted"` walk with nothing found; an `"errored"` slice throws so graphile-worker's backoff and `maxAttempts` apply). **One slice at a time, across every server and process**: the task runs under the Postgres advisory lock `librariarr:tracearr-backfill` (`withExclusiveLock`, `src/lib/jobs/client.ts`, on its own connection, not the jobs pool); a slice that finds it held walks nothing and re-enqueues itself 60 s later. Its jobKey `tracearr-backfill:<serverId>` is **shared** with `syncWatchHistory`'s enqueue so a Refresh mid-backfill collapses onto it. All resume state is in the DB, so a killed slice just resumes.
- **Re-added items**: `WatchHistory.mediaItem` is a required FK with `onDelete: Cascade`, so deleting an item deletes its plays and a re-add reads as never watched. Once the archive walk is complete, the backfill task runs `recoverHistoryForNewItems`.
  - **Candidates**: items created in the last 7 days (the window stays on the row's `createdAt`) holding no TRACEARR play from **before they were added**.
  - "Added" is the media server's `addedAt`, the row's `createdAt` only when it is NULL (`addedTimeOf`, and `COALESCE("addedAt", "createdAt")` in the candidate query): a re-added item played again first holds only that newer play, which predates its row when it was played before the sync saw it.
  - **Bounds**: a capped number of candidates per run (`DEFAULT_CANDIDATE_LIMIT` 200, `MAX_CANDIDATE_LIMIT` 500), one `rating_key` request each, skipping items Tracearr already answered for (`answeredItems`, in memory). It stops at the first host-level failure or 429.
  - A non-episode whose key answer holds no play of this server from before it was added gets one more TMDB→IMDB request, deduped per run; a movie still without one asks `getHistoryForMedia("movie:tmdb|imdb:…")` (`canonicalRefFor`). All answers go to the importer.
  - **An episode with series ids** skips the per-episode requests: one `getHistoryForMedia("show:tvdb|tmdb|imdb:…")` per show per run (`queriedRefs`) returns every episode's plays, and every candidate of that show is answered by it. An episode without series ids takes the rating-key request only. Never a provider-id filter for an episode.
  - The importer runs with the canonical-media fallback (`importTracearrRecords`' `canonical` argument, the walk's `resolveDeferredByCanonicalMedia` and cached lookup), so a play under a rating key the server no longer has resolves to the item's current key with the walk's corroboration. A 401/403 on media lookups logs once and the rest of the pass uses rating key and provider ids only.
  - A recovered play newer than every stored one holds the forward watermark first (`holdForwardWatermark`, above).
  - **Re-reading history** (plays an earlier version's matching dropped): the Data Fix `tracearr-reread-history` (`src/lib/system-fixes/run.ts`) calls `restartTracearrBackfill` for every mapped server whose walk is complete (rows kept) and enqueues its first slice. Nothing runs it on upgrade. It pauses play-activity rule sets on the server until the walk finishes (`checkWatchHistoryCompleteness`).
  - Bulk destruction (`/api/media/purge`, disable with `deleteData`) calls `restartTracearrBackfill` (`watch-evidence.ts`: flag false, cursor = now, forward resume point cleared).
  - `restoreBackup` calls it, inside its transaction, for every mapped server it leaves holding no TRACEARR rows (`restartTracearrBackfillWithoutPlays` — the restored row's mid-walk cursor would otherwise strand the newer stretch).
  - The backfill's end-of-slice state write is compare-and-set.
- **Status route** (`GET /api/integrations/tracearr/status`):
  - `backfillFraction` measures **time covered, not records** (many fetched plays are never stored because their media is gone): `1` when complete; `null` without `oldestPlayAt`, without rows, or with a non-positive span; otherwise `clamp01((newestImported − reached) / (newestImported − oldestPlayAt))`, `reached` = `tracearrBackfillCursorAt` ?? `oldestImported`.
  - **`null` (indeterminate bar) and `0` are different states.**
  - `activeImport` (`{ pass, startedAt, pages, imported, oldestReached }` or `null`) comes from the in-process registry `src/lib/sync/tracearr-import-activity.ts` — entries per run, addressed by the handle `beginTracearrImport` returns (never by server id), pinned to `globalThis`.
  - A backfill-only run (`continuesBackfill`) is one slice of a walk: its readout continues the figures (`startedAt`, pages, plays, oldest reached) the previous slice left when it ended with `backfillContinues` (walk unfinished), within `BACKFILL_CARRY_TTL_MS` (30 min); a finished walk, a throw or a forward run's figures never carry. Counted per run, the readout fell back to "Preparing…" and zero at every slice boundary.
  - With runs overlapping (a Refresh's forward pass beside a slice), `getTracearrImportActivity` shows the backfill-only run; without one, the newest.
  - Settings renders one status line per server (`TracearrImportStatusLine` → `TracearrLiveImportLine`).
- Import progress is pushed: `tracearr:import-progress` (`meta.serverId` only) after each page **commits**, throttled 2 s per server (`IMPORT_PROGRESS_THROTTLE_MS`, a per-server map pinned to `globalThis`), plus unthrottled at run start and end. Settings and History refetch the status route; Settings' 30 s `useFallbackPoll` covers a dropped stream while a backfill is owed or any import is live, and History polls every 30 s (plain interval) until no backfill is pending.

Routes: `api/integrations/tracearr/` — also `[id]/servers` (the Tracearr-side server list for the per-server mapping) and `status` (see "Status route" above).

## Tracearr API reference

Tracearr monitors Plex, Jellyfin and Emby from one instance and exposes a read-only public REST API (plus one stream-termination endpoint).

**Source of truth — the OpenAPI spec, published as a GitHub release asset.** Every stable release attaches `openapi-v1.json` and `openapi-v2.json`; `releases/latest/download` tracks the newest stable release. No auth needed:

- v2: `https://github.com/connorgallopo/tracearr/releases/latest/download/openapi-v2.json`
- v1 (legacy — no media identifier, see below): `https://github.com/connorgallopo/tracearr/releases/latest/download/openapi-v1.json`

```bash
V2=https://github.com/connorgallopo/tracearr/releases/latest/download/openapi-v2.json
curl -sL $V2 | jq '.paths | keys'                                  # list endpoints
curl -sL $V2 | jq '.paths."/api/v2/public/history".get'            # one endpoint (params, responses)
curl -sL $V2 | jq '.components.schemas.HistoryRecord'              # a response schema
curl -sL $V2 | jq '.components.securitySchemes'                    # auth
```

Other sources: **docs.tracearr.com/api** renders the same two assets (browser only). A running instance serves its own build's spec at **`GET /api/v2/public/docs`** (bearer token). The route source (`apps/server/src/routes/publicV2/*.ts` + `publicV2.openapi.ts` in `connorgallopo/Tracearr`) is the last resort.

- **Auth**: `Authorization: Bearer trr_pub_<token>` (generated in Tracearr's Settings > Data & API > API; the v1 spec still says Settings > General).
- **Paths**: `/api/v1/public/*` and `/api/v2/public/*`; an instance may sit under a base path (`/tracearr/api/v2/...`), so never hardcode the root.
- **Rate limit**: per key, a per-minute budget every v2 route shares (240 by default, configurable in Tracearr) — handle 429 (`Retry-After`) and back off. Fastify backend: failures are real HTTP status codes.
- **Use v2 for anything that joins to a `MediaItem`.** v1's `SessionHistory` carries only title strings. v2's `HistoryRecord` carries `rating_key`, `parent_rating_key`, `grandparent_rating_key`, `media_id`, `show_media_id`, `imdb_id`, `tmdb_id`, `tvdb_id`, `library_id`, `server_id`, `server_type`, plus `state`, `percent_complete`, `progress_ms`/`duration_ms`, `is_transcode`, `video_decision`, `audio_decision`.
- **Pagination**: v1 `page`/`pageSize`; v2 keyset — an opaque `cursor` (pass back `meta.nextCursor`; a chain never splits across pages), `pageSize` default 25, max 100 (`HistoryResponse` + `CursorMeta`), newest first, no total.
- **v2 `/history` filters**: `user_id`, `server_id`, `media_id`, `rating_key` (a single string, not a list), `imdb_id`, `tmdb_id`, `tvdb_id`, `media_type` (`movie|episode|track|live|photo|trailer|unknown`; trailers are left out unless asked for), `watched`, `since`, `until`.
- **Other v2 routes** (all GET): `/media/{ref}`, `/media/{ref}/children`, `/media/{ref}/stats`, `/media/{ref}/watchers`, `/media/{ref}/history`, `/users`, `/users/{id}`, `/users/{id}/history`, `/users/{id}/stats`, `/recently-added`, `/libraries`, `/watched-media`, `/streams`, `/servers`, `/violations`, `/violations/{id}`, `/events` (SSE), `/docs`. The stream-termination endpoint is v1 (`POST /api/v1/public/streams/{id}/terminate`).
