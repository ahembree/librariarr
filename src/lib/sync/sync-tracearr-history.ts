import { randomUUID } from "crypto";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { invalidateMediaCaches } from "@/lib/cache/invalidate";
import { reconcileWatchStateFromHistory } from "@/lib/sync/watch-reconcile";
import {
  buildTracearrJoinIndex,
  canResolveByCanonicalMedia,
  resolveByCanonicalMedia,
  resolveMediaItemId,
  type TracearrJoinIndex,
  type TracearrJoinSkipReason,
} from "@/lib/sync/tracearr-join";
import {
  formatPlayCount,
  type WatchHistoryProgressReporter,
} from "@/lib/sync/watch-history-progress";
import {
  MAX_PAGE_SIZE,
  TracearrClient,
  type TracearrHistoryRecord,
  type TracearrMediaResource,
  TracearrMediaUnavailableError,
} from "@/lib/tracearr/tracearr-client";
import { mapWithConcurrency } from "@/lib/concurrency";
import { eventBus } from "@/lib/events/event-bus";
import {
  beginTracearrImport,
  endTracearrImport,
  recordTracearrImportPage,
  restartTracearrImportReadout,
  type TracearrImportHandle,
} from "@/lib/sync/tracearr-import-activity";
import { TracearrMappingChangedError } from "@/lib/sync/tracearr-mapping-changed";

/**
 * Incremental import of Tracearr play history into `WatchHistory`.
 *
 * This is the alternative to the native full-replace in `sync-watch-history.ts`,
 * chosen per media server by `MediaServer.tracearrServerId`. The two differ in
 * kind, not just in source:
 *
 *  - The native path DELETEs the server's rows and re-inserts everything the
 *    media server currently reports, because that is all a media server can
 *    tell us (Plex prunes, Jellyfin only exposes per-item counts).
 *  - Tracearr is a durable, keyset-paginated, `since`-filterable log with a
 *    stable id per play, so this path only ever **appends and upserts**. It
 *    never deletes. That is what makes a partial run safe: a mid-sync failure
 *    leaves the pages already written durably imported and nothing corrupt.
 *
 * The other structural difference — and the reason for the ON CONFLICT DO UPDATE
 * below rather than DO NOTHING — is that a Tracearr `HistoryRecord` is an
 * **aggregate over a resume chain**, not an immutable event. See the comment on
 * `WATCH_HISTORY_UPSERT_SUFFIX`.
 */

/**
 * How far back before the watermark to re-pull on every run.
 *
 * `since` is inclusive AND — per the API spec — also scopes the aggregation:
 * `duration_ms`, `segment_count` and `percent_complete` cover only the segments
 * inside the window. A chain whose first segment predates the window is
 * therefore reported with a *truncated* completion figure, so pulling from the
 * watermark itself would import a 100%-watched play as, say, 40% watched. One
 * hour of overlap is cheap (the upsert makes re-delivery idempotent) and covers
 * both that and any clock skew between us and Tracearr.
 */
const OVERLAP_MS = 60 * 60 * 1000;

/**
 * The hard floor on how far back an unfinished chain may drag `since`.
 *
 * A chain that is still `playing`/`paused`, or that never crossed the
 * completion threshold, is a row we must re-fetch until it settles — but an
 * abandoned one never settles. Without this clamp a single "playing" row from
 * six months ago would pin the watermark to six months ago and turn every
 * subsequent sync back into a full re-pull.
 */
const OPEN_CHAIN_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Defensive bound on the paging loop — a runaway-cursor backstop, nothing else.
 *
 * It must sit far above any REAL first import, because tripping it silently
 * truncates history. At 20k pages this is 2M plays, which no single media
 * server plausibly reaches, while still stopping a non-terminating cursor long
 * before it runs forever.
 *
 * The cursor-repeat guard below is the real protection against a stuck keyset;
 * this is only the backstop for a cursor that keeps changing without advancing.
 */
const MAX_PAGES = 20_000;

/**
 * The insert column list, in order. Everything else (the VALUES tuples, the
 * conflict UPDATE set, the batch size) is derived from this array so the column
 * list and the parameter order cannot drift apart.
 */
const INSERT_COLUMNS = [
  "id",
  "mediaItemId",
  "mediaServerId",
  "serverUsername",
  "watchedAt",
  "deviceName",
  "platform",
  "createdAt",
  "source",
  "sourceEventId",
  "referenceId",
  "watched",
  "percentComplete",
  "state",
  "progressMs",
  "durationMs",
  "totalDurationMs",
  "segmentCount",
  "stoppedAt",
  "player",
  "product",
  "isTranscode",
  "videoDecision",
  "audioDecision",
  "bitrate",
  "resolution",
  "sourceVideoCodec",
  "sourceAudioCodec",
  "streamVideoCodec",
  "streamAudioCodec",
  "transcodeInfo",
  "subtitleInfo",
  "streamQuality",
] as const;

type InsertColumn = (typeof INSERT_COLUMNS)[number];

/** `Json?` columns — passed as JSON text and cast, so the placeholder needs `::jsonb`. */
const JSON_COLUMNS = new Set<InsertColumn>([
  "transcodeInfo",
  "subtitleInfo",
  "streamQuality",
]);

/**
 * The columns a re-delivered chain is allowed to overwrite.
 *
 * Deliberately excluded: `id` and `createdAt` (ours, and stable), `watchedAt`
 * (the chain's start instant — it is what the watermark is computed from, so it
 * must not move), and `mediaServerId`/`source`/`sourceEventId`/`referenceId`
 * (the identity we conflicted on, plus a value the spec defines as equal to it).
 */
const MUTABLE_COLUMNS = [
  "mediaItemId",
  "serverUsername",
  "deviceName",
  "platform",
  "watched",
  "percentComplete",
  "state",
  "progressMs",
  "durationMs",
  "totalDurationMs",
  "segmentCount",
  "stoppedAt",
  "player",
  "product",
  "isTranscode",
  "videoDecision",
  "audioDecision",
  "bitrate",
  "resolution",
  "sourceVideoCodec",
  "sourceAudioCodec",
  "streamVideoCodec",
  "streamAudioCodec",
  "transcodeInfo",
  "subtitleInfo",
  "streamQuality",
] as const satisfies readonly InsertColumn[];

/**
 * Columns whose re-delivered value may be *smaller* than the one we already
 * stored, and which must therefore only ever move forward.
 *
 * `since` scopes the aggregation as well as the selection (see `OVERLAP_MS`),
 * so a chain that *started* before the window but has one segment inside it
 * comes back describing only that segment. A film watched end-to-end on Monday
 * and dipped into again on Thursday is re-delivered on Thursday as
 * `percent_complete ≈ 12, duration_ms ≈ 5min, segment_count 1` — and a blind
 * `= EXCLUDED` would overwrite the stored 100% with it. `watched` follows the
 * same truncated completion, so the row would flip back to `false` and
 * `watch-reconcile.ts` would stop counting a play that really happened.
 *
 * `OPEN_CHAIN_LOOKBACK_MS` guarantees this eventually happens to any long-lived
 * chain, so `GREATEST` here is the correctness boundary, not belt-and-braces —
 * the same monotonic rule the reconcile applies to `playCount`/`lastPlayedAt`.
 * (`GREATEST` ignores NULLs in Postgres, so a null in either side keeps the
 * other value rather than erasing it.)
 */
const MONOTONIC_COLUMNS = new Set<InsertColumn>([
  "percentComplete",
  "progressMs",
  "durationMs",
  "segmentCount",
  "stoppedAt",
]);

/**
 * Columns describing the most recent segment. A truncated window still reports
 * these honestly, but it can report them as NULL where we already hold a real
 * value (a page that only saw a segment with no stream detail), so prefer the
 * new value and fall back to the stored one rather than erasing it.
 */
const PREFER_NEW_NON_NULL_COLUMNS = new Set<InsertColumn>([
  "deviceName",
  "platform",
  "state",
  "totalDurationMs",
  "player",
  "product",
  "videoDecision",
  "audioDecision",
  "bitrate",
  "resolution",
  "sourceVideoCodec",
  "sourceAudioCodec",
  "streamVideoCodec",
  "streamAudioCodec",
  "transcodeInfo",
  "subtitleInfo",
  "streamQuality",
]);

/**
 * How one column is merged when a chain is re-delivered. See the sets above.
 *
 * `trustIncomingUsername` says whether the rows this statement carries had their
 * `serverUsername` bridged through the account map or fell back to Tracearr's
 * identity label. `writeBatch` groups a batch by exactly that, because a
 * statement carries one `ON CONFLICT` clause and the two classes need different
 * merges for that one column.
 */
function upsertAssignment(
  column: InsertColumn,
  trustIncomingUsername: boolean,
): string {
  const col = `"${column}"`;
  const stored = `"WatchHistory".${col}`;
  const incoming = `EXCLUDED.${col}`;

  // `serverUsername` is the one column whose merge depends on where the incoming
  // value CAME FROM rather than on what it is.
  //
  // Two rows can carry the same identity-label fallback for very different
  // reasons: the account map could not be loaded at all, or that user is
  // genuinely gone from the server (Tracearr's `/users` drops a removed
  // account). Neither is worth as much as a name we already bridged through
  // `UserAccount.username`, and the blind `COALESCE(EXCLUDED, stored)` every
  // other descriptive column uses would let either overwrite one — silently
  // re-labelling already-correct history the moment a chain is re-delivered,
  // which the one-hour overlap window guarantees for every recent play.
  // `watchedByUser` rules match on this string, so that is a rule that quietly
  // stops matching (including a rule PROTECTING content from a delete), not a
  // cosmetic difference.
  //
  // So: a bridged name may overwrite anything — it is the best value there is,
  // and it corrects an earlier fallback write for an account the map did not
  // cover then and does now. A fallback name may only fill a NULL.
  if (column === "serverUsername") {
    return trustIncomingUsername
      ? `${col} = COALESCE(${incoming}, ${stored})`
      : `${col} = COALESCE(${stored}, ${incoming})`;
  }

  if (MONOTONIC_COLUMNS.has(column)) {
    return `${col} = GREATEST(${stored}, ${incoming})`;
  }
  // `watched` is a latch: a play that once crossed the completion threshold
  // stays watched even if a later, window-truncated view of the same chain
  // reports a partial figure. Written as an explicit IS TRUE test so a NULL on
  // either side reads as "not watched" rather than poisoning the OR.
  if (column === "watched") {
    return `${col} = (${stored} IS TRUE OR ${incoming} IS TRUE)`;
  }
  // `isTranscode` is a latch for the same reason: any segment of the play that
  // transcoded makes the play a transcode, and a later direct-play segment must
  // not erase that.
  if (column === "isTranscode") {
    return `${col} = (${stored} IS TRUE OR ${incoming} IS TRUE)`;
  }
  if (PREFER_NEW_NON_NULL_COLUMNS.has(column)) {
    return `${col} = COALESCE(${incoming}, ${stored})`;
  }
  // `mediaItemId` — the join result, non-null by construction and re-resolved
  // every run, so the newest resolution wins outright.
  return `${col} = ${incoming}`;
}

/**
 * **ON CONFLICT DO UPDATE, never DO NOTHING.**
 *
 * The API spec defines a `HistoryRecord` as an aggregate over a resume chain
 * keyed by the chain id, so the same `sourceEventId` is re-delivered with
 * *different* values as the play progresses: `state`, `stopped_at`,
 * `progress_ms`, `duration_ms`, `percent_complete`, `segment_count` and —
 * critically — `watched` all move.
 *
 * `DO NOTHING` would freeze a play at whatever partial state it happened to
 * have when it was first imported. A movie imported at 12% while still playing
 * would stay `watched = false` forever, and `watch-reconcile.ts` skips
 * `watched = false` rows on purpose — so that play would never count toward
 * `playCount`/`lastPlayedAt`, and the lifecycle rules reading those columns
 * would treat a fully-watched film as untouched.
 */
function buildUpsertSuffix(trustIncomingUsername: boolean): string {
  return `ON CONFLICT ("mediaServerId","sourceEventId") DO UPDATE SET ${MUTABLE_COLUMNS.map(
    (column) => upsertAssignment(column, trustIncomingUsername),
  ).join(",")}`;
}

/** For rows whose username came from the account map. */
const WATCH_HISTORY_UPSERT_SUFFIX = buildUpsertSuffix(true);
/** For rows carrying the identity-label fallback — see `upsertAssignment`. */
const WATCH_HISTORY_UPSERT_SUFFIX_FALLBACK_USERNAME = buildUpsertSuffix(false);

const INSERT_COLUMN_LIST = INSERT_COLUMNS.map((column) => `"${column}"`).join(
  ",",
);

/**
 * Rows per INSERT, derived from the column count rather than a copied
 * constant. Postgres caps a statement at 65535 bind parameters; these rows are
 * ~4× wider than the native path's 8-column ones and carry three JSON blobs
 * each, so the budget is kept modest — the payload size, not the round-trip
 * count, is what matters here.
 */
const MAX_BIND_PARAMS_PER_STATEMENT = 6_000;
const BATCH_SIZE = Math.max(
  1,
  Math.floor(MAX_BIND_PARAMS_PER_STATEMENT / INSERT_COLUMNS.length),
);

type WatchHistoryRow = Record<InsertColumn, unknown>;

/**
 * A mapped row plus the one thing its columns cannot tell the SQL: whether
 * `serverUsername` was bridged through the account map or is Tracearr's
 * identity-label fallback. `writeBatch` groups on it so each statement gets the
 * right `ON CONFLICT` merge for that column — see `upsertAssignment`.
 */
interface PendingRow {
  row: WatchHistoryRow;
  usernameFromAccountMap: boolean;
}

/** Per-run tallies, for the summary log line. */
interface ImportCounters {
  inserted: number;
  updated: number;
  skipped: Record<TracearrJoinSkipReason, number>;
  /** Records whose `server_id` was not the one we asked for. */
  foreignServer: number;
  /** Records with an unparseable `started_at` — `watchedAt` is the whole point. */
  invalidTimestamp: number;
  /** The same chain id delivered more than once in a run (the overlap window). */
  duplicate: number;
  /**
   * Rows dropped at write time because their `MediaItem` was deleted after this
   * run's join index was built.
   *
   * Kept apart from `skipped.unresolved` because it is a different event: the
   * item WAS there when the record resolved, and something removed it while the
   * run was still walking. The next run — which rebuilds the index — will count
   * the same play as `unresolved` instead, so seeing this counter move is the
   * only signal that a delete raced an in-flight import.
   */
  vanished: number;
  /** Plays matched only through their canonical `media_id` (counted at match, before the write). */
  viaCanonicalMedia: number;
  /** Values stored as NULL because an `Int` column cannot hold them (`asInt`). */
  droppedOutOfRange: number;
}

/**
 * How long a canonical-media answer is reused before Tracearr is asked again.
 * An answer naming a live copy is kept briefly: a removed copy's rating key can
 * be handed to another item, and a stale "live" key must not outlive that by
 * long. No media, or only removed copies, cannot point anywhere wrong.
 */
const CANONICAL_MEDIA_LIVE_TTL_MS = 30 * 60 * 1000;
const CANONICAL_MEDIA_TTL_MS = 6 * 60 * 60 * 1000;
/** Bound on the answers kept, oldest dropped first. */
const CANONICAL_MEDIA_MAX_ENTRIES = 50_000;
/** Lookups in flight at once — well inside Tracearr's per-key minute budget. */
const CANONICAL_MEDIA_CONCURRENCY = 4;

/**
 * `<instance>:<media_id>` → canonical resource (null for no media), kept across
 * runs so a backfill's 5-minute slices — and the forward pass after them — do
 * not ask again about the same removed items, whose plays are most of what
 * stays unresolved. Pinned to `globalThis`: the worker and the History page's
 * Refresh route both run imports (CLAUDE.md, "Cross-bundle singletons").
 */
const globalForCanonicalMedia = globalThis as unknown as {
  tracearrCanonicalMediaCache?: Map<string, { at: number; resource: TracearrMediaResource | null }>;
};
const canonicalMediaCache = (globalForCanonicalMedia.tracearrCanonicalMediaCache ??= new Map());

function canonicalMediaTtl(resource: TracearrMediaResource | null): number {
  return resource?.availability.some((copy) => !copy.removed_at)
    ? CANONICAL_MEDIA_LIVE_TTL_MS
    : CANONICAL_MEDIA_TTL_MS;
}

/** Test hook: forget every cached canonical-media answer. */
export function clearCanonicalMediaCache(): void {
  canonicalMediaCache.clear();
}

/**
 * `media_id` → canonical resource for `resolveByCanonicalMedia`, at most
 * `CANONICAL_MEDIA_CONCURRENCY` requests at a time, one per distinct id
 * (cached as above).
 *
 * - A 401/403 means the key cannot read media at all: logged once, and every
 *   id of the run is then answered "no media" (uncached) — those plays stay
 *   unresolved, as before this fallback existed, and the import goes on.
 * - Any other failure THROWS: the walk ends the run as `"errored"` before the
 *   page commits, so the page is walked again instead of passed for good.
 * - A cancel or the slice deadline stops the lookups: `complete` is false and
 *   the caller commits nothing. Answers already fetched stay cached, so the
 *   next slice starts further on.
 */
export function createCanonicalMediaLookup(
  client: TracearrClient,
  instanceId: string,
  serverName: string,
) {
  let unavailable = false;
  return {
    async lookup(
      ids: string[],
      options: { signal?: AbortSignal; deadlineMs?: number },
    ): Promise<{ found: Map<string, TracearrMediaResource | null>; complete: boolean }> {
      const { signal, deadlineMs } = options;
      const found = new Map<string, TracearrMediaResource | null>();
      const now = Date.now();
      const pending: string[] = [];
      for (const id of new Set(ids)) {
        const cached = canonicalMediaCache.get(`${instanceId}:${id}`);
        if (cached && now - cached.at < canonicalMediaTtl(cached.resource)) found.set(id, cached.resource);
        else if (unavailable) found.set(id, null);
        else pending.push(id);
      }
      let complete = true;
      // The deadline only applies once this call has fetched something: a
      // slice whose budget went on the join index must still move forward,
      // or it would stop here, re-enqueue and stop here again.
      let fetched = 0;
      const stopNow = () =>
        signal?.aborted === true ||
        (fetched > 0 && deadlineMs !== undefined && Date.now() >= deadlineMs);

      await mapWithConcurrency(pending, CANONICAL_MEDIA_CONCURRENCY, async (id) => {
        if (!complete || stopNow()) {
          complete = false;
          return;
        }
        if (unavailable) {
          found.set(id, null);
          return;
        }
        let resource: TracearrMediaResource | null;
        try {
          resource = await client.getMedia(id, { signal });
        } catch (error) {
          if (signal?.aborted) {
            complete = false;
            return;
          }
          if (error instanceof TracearrMediaUnavailableError) {
            if (!unavailable) {
              unavailable = true;
              logger.warn(
                "Tracearr",
                `Media lookups refused for "${serverName}" (HTTP ${error.status}) — plays recorded under ` +
                  `a replaced rating key stay unresolved; check the API key's access`,
              );
            }
            found.set(id, null);
            return;
          }
          throw error;
        }
        fetched++;
        found.set(id, resource);
        const key = `${instanceId}:${id}`;
        canonicalMediaCache.delete(key);
        canonicalMediaCache.set(key, { at: Date.now(), resource });
        while (canonicalMediaCache.size > CANONICAL_MEDIA_MAX_ENTRIES) {
          const oldest = canonicalMediaCache.keys().next().value;
          if (oldest === undefined) break;
          canonicalMediaCache.delete(oldest);
        }
      });
      return { found, complete };
    },
  };
}

/**
 * The `since` for the next pull, from the two watermark aggregates.
 *
 * An off-by-one here silently costs plays (too late a `since` skips them) or
 * costs a full re-pull every run (too early).
 */
function resolveSince(
  maxWatchedAt: Date | null,
  oldestOpenChain: Date | null,
  now: number = Date.now(),
): Date | undefined {
  // First run: no Tracearr rows at all for this server, so pull the whole
  // history once. Tracearr keeps it durably; we only do this once per server.
  if (!maxWatchedAt) return undefined;

  const maxMs = maxWatchedAt.getTime();
  let sinceMs = maxMs - OVERLAP_MS;

  // An unfinished chain must be re-fetched until it settles, so reach back to
  // the oldest one we hold rather than to the newest row overall.
  if (oldestOpenChain != null) {
    sinceMs = Math.min(sinceMs, oldestOpenChain.getTime());
  }

  // ...but never further than the lookback floor, or one abandoned play pins
  // the watermark and every sync becomes a full re-pull.
  sinceMs = Math.max(sinceMs, maxMs - OPEN_CHAIN_LOOKBACK_MS);

  // Never ask for a window that starts in the future. `watchedAt` comes from
  // Tracearr's `started_at`, so a clock skewed ahead on the Tracearr host (or
  // one bogus record) puts `maxWatchedAt` past now — and since the watermark is
  // derived from the rows we store, a future `since` would match nothing, store
  // nothing, and leave the watermark exactly where it was. That is a permanent
  // stall, not a transient one, so clamp instead: re-fetching a little extra is
  // free (the upsert dedups), whereas importing nothing forever is not.
  return new Date(Math.min(sinceMs, now));
}

/** Which of the two boundaries a run should walk. */
type TracearrImportPass = "forward" | "backfill" | "both";

interface TracearrImportOptions {
  onProgress?: WatchHistoryProgressReporter;
  /**
   * Cancels the import between pages.
   *
   * Checked at the top of every page and passed into the HTTP call, so a cancel
   * takes effect within one page and interrupts a rate-limit backoff rather
   * than waiting it out. Stopping early is a normal outcome, not a failure: the
   * import only appends and upserts, the backfill boundary is derived from the
   * rows already written and its cursor, and a forward window left unfinished
   * is recorded (`tracearrForwardResumeAt`), so the next run resumes where this
   * one stopped in both directions.
   */
  signal?: AbortSignal;
  /**
   * Which boundaries to walk. Defaults to `"both"`.
   *
   * The split exists because the two passes have opposite cost profiles. The
   * FORWARD pass is small and bounded — an hour of overlap — and belongs in the
   * foreground, where a user pressing Refresh expects an answer in seconds. The
   * BACKFILL pass walks a server's entire retained history and belongs on the
   * job queue, where it can outlive the request, the tab, and the container.
   */
  passes?: TracearrImportPass;
  /**
   * Epoch-ms budget: no NEW page is started past this instant.
   *
   * How a background backfill stays a well-behaved queue citizen. `MAIN_QUEUE`
   * is serial, so a single job that ran for an hour would block every sync and
   * lifecycle run behind it. Instead each run takes a slice and re-enqueues.
   * Never interrupts a page mid-flight — the deadline gates starting the next
   * one, so a slice always ends on a committed page boundary.
   */
  deadlineMs?: number;
  /**
   * End the walk early, at the next page boundary, once this returns true.
   *
   * The background backfill passes one so a sync the user is waiting on does
   * not sit behind the rest of a 5-minute slice: `MAIN_QUEUE` is serial, and
   * the job cannot be pre-empted from outside. Checked exactly where
   * `deadlineMs` is — never mid-page, and never before this walk has fetched
   * one page — so a yield is the same clean, resumable stop as a spent slice
   * and cannot turn into a slice that makes no progress.
   */
  yieldTo?: () => boolean;
}

interface TracearrImportResult {
  /**
   * How the backfill pass ended, when one ran. `"errored"` means the run could
   * not reach Tracearr — the caller must NOT immediately re-enqueue on it, or
   * an unreachable instance becomes a hot loop.
   */
  backfillOutcome?: WalkOutcome;
  /** Rows inserted plus rows updated across every pass this run made. */
  count: number;
  /**
   * Older history remains un-walked, so a backfill run is still owed. Drives
   * both the job's self-re-enqueue and the UI's "still importing" state.
   */
  backfillPending: boolean;
  /**
   * The join index this run built, when it built one (only a run that met a
   * page of this server's records does). Handed on so the backfill task's
   * recovery pass can reuse it instead of loading every item again.
   */
  joinIndex?: TracearrJoinIndex;
}

/**
 * Throttled `tracearr:import-progress` emitter.
 *
 * The importer commits a page roughly every second across thousands of pages,
 * and every event costs a listening client one status query — so an unthrottled
 * emit would turn a background archive walk into a steady query load for as
 * long as it runs. Two seconds is below the threshold at which a moving number
 * reads as stuttering, and bounds that load regardless of how fast the walk goes.
 *
 * Keyed per server so two servers importing at once cannot starve each other's
 * updates. Module-level rather than per-run because the backfill runs as a
 * series of separate five-minute slices, and a fresh map each slice would let
 * the first page of every slice through unthrottled. Pinned to globalThis
 * because the History page's Refresh imports from a route bundle while the
 * backfill imports from the job worker, and a production build gives each its
 * own copy of this module — one throttle per side would let both through.
 */
const lastImportProgressEmit = ((
  globalThis as unknown as { tracearrImportProgressEmit?: Map<string, number> }
).tracearrImportProgressEmit ??= new Map<string, number>());
const IMPORT_PROGRESS_THROTTLE_MS = 2_000;

function emitImportProgress(userId: string, serverId: string, force = false): void {
  const now = Date.now();
  const last = lastImportProgressEmit.get(serverId) ?? 0;
  if (!force && now - last < IMPORT_PROGRESS_THROTTLE_MS) return;
  lastImportProgressEmit.set(serverId, now);
  eventBus.emit({ type: "tracearr:import-progress", userId, meta: { serverId } });
}

export async function syncTracearrHistory(
  serverId: string,
  options: TracearrImportOptions = {},
): Promise<TracearrImportResult> {
  const activity: { handle?: TracearrImportHandle } = {};
  try {
    return await runTracearrImport(serverId, options, activity);
  } finally {
    // A normal exit clears its activity entry itself, just before its final
    // progress event. One still registered here was left by a throw, and
    // Settings would otherwise report an import running that is not — until a
    // restart — so clear it and tell the page.
    const orphaned = activity.handle && endTracearrImport(activity.handle);
    if (orphaned) emitImportProgress(orphaned.userId, serverId, true);
  }
}

async function runTracearrImport(
  serverId: string,
  options: TracearrImportOptions,
  activity: { handle?: TracearrImportHandle },
): Promise<TracearrImportResult> {
  const { onProgress, signal, passes = "both", deadlineMs, yieldTo } = options;
  const server = await prisma.mediaServer.findFirst({
    where: { id: serverId },
    select: {
      id: true,
      name: true,
      enabled: true,
      tracearrServerId: true,
      tracearrBackfillComplete: true,
      tracearrOldestPlayAt: true,
      tracearrBackfillCursorAt: true,
      tracearrForwardResumeAt: true,
      watchHistorySyncedAt: true,
      userId: true,
    },
  });

  if (!server) {
    logger.warn(
      "WatchHistory",
      `Tracearr history sync skipped — MediaServer not found: ${serverId}`,
    );
    return { count: 0, backfillPending: false };
  }

  if (!server.enabled) {
    logger.info(
      "WatchHistory",
      `Skipping Tracearr history sync for disabled server "${server.name}"`,
    );
    return { count: 0, backfillPending: false };
  }

  const tracearrServerId = server.tracearrServerId;
  if (!tracearrServerId) {
    logger.warn(
      "WatchHistory",
      `Tracearr history sync skipped for "${server.name}" — no Tracearr server mapped`,
    );
    return { count: 0, backfillPending: false };
  }

  const instance = await resolveInstanceForServer(
    server.userId,
    tracearrServerId,
    server.name,
  );

  if (!instance) return { count: 0, backfillPending: false };

  // Report before anything slow starts. This import is run in the foreground by
  // the History page's Refresh button, and two things happen before the first
  // page is even requested: the watermark aggregate, and the join index — which
  // loads every candidate item on the server and is itself slow on a large
  // library. Without this the bar sits blank through both.
  onProgress?.({ imported: 0, pages: 0, detail: "Connecting to Tracearr…" });

  // Tracearr serves history NEWEST FIRST (the spec says so, and the cursor is a
  // keyset on `started_at` descending). That single fact dictates this whole
  // design, because it means the forward watermark cannot express resume:
  //
  //   A first import walks new → old. Interrupt it after one page and
  //   `MAX(watchedAt)` is the newest play in the library. Resuming from
  //   `MAX - overlap` then asks for the last hour, gets `nextCursor: null`
  //   immediately, and declares success — silently abandoning every older play.
  //
  // So the import runs up to two passes over two independent boundaries:
  //
  //   FORWARD   `since = MAX(watchedAt) - overlap`  — new plays since last run.
  //   BACKFILL  `until = MIN(watchedAt)`            — keeps walking older until
  //                                                   the history is exhausted.
  //
  // `tracearrBackfillComplete` is the only thing rows cannot tell us: whether a
  // previous walk ever reached the end. Everything else is derived from the
  // rows themselves.
  const serverName = server.name;
  // Captured for the same reason as `serverName`: read inside the `walk`
  // closure, which TypeScript's control-flow analysis cannot see through.
  const ownerUserId = server.userId;
  // From here the run is a real import, so Settings shows it as running. Forced
  // so the card appears now, not a page and a throttle window later.
  // A backfill-only run is one slice of a walk; it continues the readout of the
  // slices before it rather than counting from zero.
  const importRun = beginTracearrImport(serverId, ownerUserId, {
    continuesBackfill: passes === "backfill",
  });
  activity.handle = importRun;
  emitImportProgress(ownerUserId, serverId, true);
  // Bound once so the paging closure keeps the narrowed, non-null value.
  const mappedServerId = tracearrServerId;
  const window = await resolveImportWindow(
    serverId,
    server.tracearrBackfillComplete,
    server.tracearrBackfillCursorAt,
    server.tracearrForwardResumeAt,
    server.watchHistorySyncedAt,
  );
  const client = new TracearrClient(instance.url, instance.apiKey);

  // The resume cursor as this run found it — compared against when the run
  // records how far it reached, and required to still be there when it writes
  // (see the backfill write below).
  let cursorAtStart = server.tracearrBackfillCursorAt;

  // Stored backfill state whose rows were removed out from under it — a
  // restore that brought the server row back verbatim without the history
  // (see `resolveImportWindow` for exactly when). Reset it
  // here, in the database and not only for this run. Clearing it only locally
  // would restart the walk for ONE slice: that slice's rows make the next slice
  // read the stale "complete" flag as true again, so the archive walk would
  // stop after five minutes, report itself finished, and re-establish the
  // evidence marker over a history that is mostly missing.
  if (window.staleBackfillState) {
    logger.warn(
      "WatchHistory",
      `"${serverName}" is marked fully backfilled but holds no Tracearr plays and its ` +
        `history is no longer established — restarting the archive walk from the newest play`,
    );
    await persistMappedState(serverId, mappedServerId, serverName, {
      tracearrBackfillComplete: false,
      tracearrBackfillCursorAt: null,
      // An unfinished forward window describes rows that are gone too; the
      // walk from the newest play covers it.
      tracearrForwardResumeAt: null,
    });
    restartTracearrImportReadout(serverId);
    cursorAtStart = null;
  }

  // The forward resume point as this run found it. A stale reset just cleared
  // it, and the window below already ignores it on a server with no rows.
  const forwardResumeAtStart = window.staleBackfillState
    ? null
    : (server.tracearrForwardResumeAt ?? null);

  // Which passes can run at all, decided before anything expensive. The
  // backfill task is queued after every forward sync and, once the archive is
  // walked, has nothing to walk — and must then not pay for the join index
  // (every item on the server, with its provider ids).
  const wantsForward = passes === "forward" || passes === "both";
  const wantsBackfill = passes === "backfill" || passes === "both";
  // A stale "complete" is treated as never-backfilled, so the pass below
  // rebuilds from scratch rather than importing nothing forever. "Complete"
  // with no rows is NOT stale by itself: an archive whose every play is
  // unjoinable is walked to its end having stored nothing — see
  // `resolveImportWindow`.
  const backfillCompleteAtStart =
    server.tracearrBackfillComplete && !window.staleBackfillState;
  const forwardPlanned = wantsForward && window.since !== undefined;
  const backfillPlanned = wantsBackfill && !backfillCompleteAtStart;

  // One index for the whole run: a first import is tens of thousands of
  // records, so resolution must not cost a query per record. Built on the
  // first page that holds one of this server's records, so a run that walks
  // nothing — or finds nothing — never pays for it.
  // On an object for the same reason as `walked` below: written inside a
  // closure that TypeScript's control-flow analysis cannot see.
  const built: { joinIndex?: TracearrJoinIndex } = {};
  const ensureJoinIndex = async (): Promise<TracearrJoinIndex> => {
    if (!built.joinIndex) {
      const joinIndex = await buildTracearrJoinIndex(serverId);
      built.joinIndex = joinIndex;
      logger.info(
        "WatchHistory",
        `Tracearr join index for "${serverName}": ${joinIndex.itemCount} candidate items, ` +
          `${joinIndex.externalIdCount} provider id(s)`,
      );
    }
    return built.joinIndex;
  };

  // One map per run, for the same reason as the join index: it is small (users,
  // not plays) and the alternative is guessing at a username per record.
  //
  // A failure here is recorded rather than shrugged off: neither pass writes
  // without the map (see `accountMapUsable` below). Loaded whenever a pass may
  // write, and on a walked archive even when none will, because the healthy
  // run's release of the evidence marker (below) is conditioned on it.
  let accountNames: Map<string, string> | undefined;
  if (forwardPlanned || backfillPlanned || backfillCompleteAtStart) {
    try {
      accountNames = await client.getServerAccountNames(mappedServerId, { signal });
    } catch (error) {
      logger.warn(
        "WatchHistory",
        `Could not load Tracearr account names for "${serverName}"`,
        { error: String(error) },
      );
    }
  }

  // NOTHING IS WRITTEN WITHOUT A USABLE MAP — by either pass.
  //
  // Without it a row carries Tracearr's identity label ("User A") where every
  // other row on this server carries the media server's account name
  // ("usernamea"), and `watchedByUser` matches on exactly that string. A
  // MISSING name arms a negative rule rather than disarming it: "delete unless
  // watched by usernamea" matches an item usernamea did watch, the play filed
  // under a name the rule does not recognise.
  //
  // The forward pass refuses too, although its rows are re-delivered by the
  // next healthy run and re-labelled there. That holds only inside the next
  // run's window, `MAX(watchedAt) - OVERLAP_MS`, and the forward window itself
  // has no upper bound: after downtime it walks days of plays, and every one
  // of them older than an hour before the newest would stay mislabelled for
  // good — while the next healthy run re-establishes the evidence marker over
  // them, so play-activity rules would resume against the wrong names. Not
  // writing costs only freshness: the watermark does not move, so the next run
  // with a usable map imports exactly these plays, correctly.
  //
  // An EMPTY map counts as unusable (see the archive-walk gate below for why),
  // and the condition is the MAP, not any single fallback name: a user Tracearr
  // has since removed is legitimately absent from a healthy map, and that
  // fallback is permanent and correct.
  const accountMapUsable = accountNames !== undefined && accountNames.size > 0;
  if (!accountMapUsable && (forwardPlanned || backfillPlanned)) {
    logger.warn(
      "WatchHistory",
      `Not importing Tracearr plays for "${serverName}" this run — the account-name ` +
        `map is unavailable, and plays stored without it would carry Tracearr's ` +
        `identity names instead of the server's account names. The next run with ` +
        `a usable map imports them.`,
    );
  }

  logger.info(
    "WatchHistory",
    forwardPlanned || backfillPlanned
      ? `Importing Tracearr history for "${server.name}" from "${instance.name}" (${describeWindow(window)})`
      : `Nothing to walk in the Tracearr history for "${server.name}" this run (${passes} pass requested)`,
  );

  const counters: ImportCounters = {
    inserted: 0,
    updated: 0,
    skipped: { unresolved: 0, ambiguous: 0, "unsupported-type": 0 },
    foreignServer: 0,
    invalidTimestamp: 0,
    duplicate: 0,
    vanished: 0,
    viaCanonicalMedia: 0,
    droppedOutOfRange: 0,
  };
  const canonicalMedia = createCanonicalMediaLookup(client, instance.id, server.name);
  /** Items this run wrote a play for — the only ones the reconcile must visit. */
  const writtenItemIds = new Set<string>();

  // `pages` is shared across both passes on purpose: it is the run's page
  // counter, and the progress bar should keep climbing rather than restarting
  // when the forward pass hands over to the backfill.
  let pages = 0;
  /**
   * Oldest `started_at` this run walked past, stored or not. Held on an object
   * because it is written inside the `walk` closure, which TypeScript's
   * control-flow analysis cannot see — a bare `let` narrows to `null` at the
   * read below.
   */
  const walked: { oldestSeenAt: Date | null; sawAnyRecord: boolean } = {
    oldestSeenAt: null,
    // Whether Tracearr returned a single history record for this mapping, as
    // opposed to whether we managed to STORE one. The two differ constantly and
    // only the first answers "is this mapping pointing at a server that has
    // history": a large share of old plays reference media that has since left
    // the library and are deliberately skipped, so a walk can legitimately
    // exhaust having stored nothing at all.
    sawAnyRecord: false,
  };
  /**
   * Whether a write found the server no longer mapped to `mappedServerId`.
   * Nothing of this source may touch the server's history after that — see the
   * NATIVE purge below. On an object for the same reason as `walked`.
   */
  const mapping: { changed: boolean } = { changed: false };

  /**
   * Walk one window to its end, or until something stops us.
   *
   * Returns `"exhausted"` only when the keyset genuinely ran out
   * (`nextCursor === null`). Cancelled, page cap, a stalled cursor, the
   * deadline, a yield and a mid-run mapping change return `"stopped"`; a
   * fetch/write error returns `"errored"`. The distinction is load-bearing: it
   * is what decides whether a backfill may be marked complete. Treating a
   * cancelled walk as exhausted would permanently strand the unread older
   * history.
   */
  async function walk(
    pass: ImportPass,
    options: {
      since?: Date;
      until?: Date;
      /**
       * Run before committing a page that stores rows while more pages follow
       * it — the first point at which stopping would leave a gap below what is
       * stored. See `recordForwardResume`.
       */
      beforeUnfinishedCommit?: () => Promise<void>;
    },
  ): Promise<WalkOutcome> {
    let cursor: string | undefined;
    /** Pages fetched by THIS walk — see the deadline guard below. */
    let pagesThisWalk = 0;
    // Per WALK, like `seenCursors`: the passes travel in opposite directions,
    // and a backfill whose first fetch fails would otherwise inherit the FORWARD
    // pass's oldest record (~`MAX - 1h`) as its resume cursor, so the next slice
    // would re-walk the whole already-imported archive. `sawAnyRecord` stays
    // run-scoped — a forward page answers "does this mapping have history" too.
    walked.oldestSeenAt = null;
    // Per-walk, NOT per-run. The two passes are independent walks whose windows
    // can overlap — `until = MIN(watchedAt)` sits inside `since = MAX - 1h`
    // whenever the stored history spans less than an hour, which is exactly the
    // state an import interrupted after a page or two leaves behind. A shared
    // set then lets the backfill collide with a cursor the forward pass already
    // recorded and bail as "the cursor stopped advancing" — failing safe (it is
    // never marked complete) but advancing only one page per run, which for a
    // large library is indistinguishable from being stuck.
    const seenCursors = new Set<string>();

    // The NEXT page, requested while this one is written. `nextCursor` is known
    // the moment a page arrives, so the walk need not leave Tracearr idle for
    // the length of every write. It changes nothing about what is committed or
    // when: the cursor still advances only after the current page's rows are
    // written, "exhausted" is still only `nextCursor === null`, and a prefetch
    // the walk does not go on to use (a Stop, a spent slice, a yield, a failed
    // write) is aborted and dropped. Its own signal, so dropping it cancels
    // only it; an abort of the run's signal reaches it too.
    type Prefetch = { cursor: string; page: ReturnType<typeof client.getHistoryPage>; abort: () => void };
    // On an object: written inside closures TypeScript's control-flow
    // analysis cannot see (see `walked`).
    const ahead: { page: Prefetch | null } = { page: null };
    const requestPage = (pageCursor: string | undefined, pageSignal: AbortSignal | undefined) =>
      client.getHistoryPage(mappedServerId, {
        cursor: pageCursor,
        since: options.since,
        until: options.until,
        pageSize: MAX_PAGE_SIZE,
        // A bulk walk needs a larger 429 budget than a one-off call: the
        // limiter is a rolling 1-minute window and a first import is thousands
        // of sequential requests, so it WILL be throttled and should wait the
        // window out rather than abandon the run.
        bulk: true,
        signal: pageSignal,
      });
    const prefetch = (pageCursor: string) => {
      const controller = new AbortController();
      const forward = () => controller.abort();
      signal?.addEventListener("abort", forward, { once: true });
      const page = requestPage(pageCursor, controller.signal);
      page.then(
        () => signal?.removeEventListener("abort", forward),
        () => signal?.removeEventListener("abort", forward),
      );
      return {
        cursor: pageCursor,
        page,
        abort: () => {
          signal?.removeEventListener("abort", forward);
          controller.abort();
        },
      };
    };
    const dropPrefetch = () => {
      ahead.page?.abort();
      ahead.page = null;
    };
    /** Whether the walk will go on to fetch another page right now. */
    const wouldContinue = () =>
      !(deadlineMs !== undefined && Date.now() >= deadlineMs) &&
      !(yieldTo !== undefined && yieldTo()) &&
      !signal?.aborted &&
      pages < MAX_PAGES;

    try {
      for (;;) {
        // Cancelled (client disconnected, user hit Stop, or the stream's lifetime
        // cap fired). Break rather than throw: everything written so far is
        // committed and correct, and the backfill cursor or the recorded
        // forward resume point is what makes the next run resume from here.
        // Slice exhausted. Like a cancel this is a clean stop on a committed
        // page boundary, and like a cancel it must NOT count as "exhausted" —
        // the backfill is unfinished and another run is owed.
        if (
          deadlineMs !== undefined &&
          Date.now() >= deadlineMs &&
          // ...but never before this walk has fetched anything. The slice's
          // budget is also spent on the join index and the one-time oldest-play
          // measurement, so a deadline checked blindly could let a run finish
          // having fetched zero pages — and then re-enqueue, having made no
          // progress at all. Guaranteeing one page per walk makes termination
          // an argument rather than a hope. Per-WALK, because `pages` is shared
          // across the two passes.
          pagesThisWalk > 0
        ) {
          logger.info(
            "WatchHistory",
            `Tracearr ${pass} pass for "${serverName}" reached its time slice ` +
              `after ${pages} page(s) — ${counters.inserted + counters.updated} ` +
              `row(s) kept; the next run continues from here`,
          );
          return "stopped";
        }

        if (yieldTo !== undefined && pagesThisWalk > 0 && yieldTo()) {
          logger.info(
            "WatchHistory",
            `Tracearr ${pass} pass for "${serverName}" paused after ${pages} page(s) so a ` +
              `requested sync can run — ${counters.inserted + counters.updated} row(s) kept; ` +
              `the next run continues from here`,
          );
          return "stopped";
        }

        if (signal?.aborted) {
          logger.info(
            "WatchHistory",
            `Tracearr history import for "${serverName}" cancelled after ${pages} page(s) — ` +
              `${counters.inserted + counters.updated} row(s) kept; the next run resumes from where it stopped`,
          );
          // "stopped", never "exhausted": a cancelled backfill has NOT seen the
          // whole history, and marking it complete here is exactly the bug this
          // two-pass design exists to prevent.
          return "stopped";
        }

        if (pages >= MAX_PAGES) {
          logger.warn(
            "WatchHistory",
            `Tracearr history import for "${serverName}" stopped at the ${MAX_PAGES}-page ` +
              `cap — the cursor is not terminating; the next run resumes from where it stopped`,
          );
          return "stopped";
        }

        const pending = ahead.page;
        ahead.page = null;
        let pageRequest: ReturnType<typeof requestPage>;
        if (pending && pending.cursor === cursor) {
          pageRequest = pending.page;
        } else {
          pending?.abort();
          pageRequest = requestPage(cursor, signal);
        }
        const page = await pageRequest;
        pages++;
        pagesThisWalk++;
        // Recorded before any filtering: this only answers "did the mapping
        // return history at all", which is what separates a genuinely exhausted
        // archive from a mapping pointing at the wrong Tracearr server.
        if (page.records.length > 0) walked.sawAnyRecord = true;

        // Ask for the next page now, so it travels while this one is resolved
        // and written — but only when the walk would fetch it anyway.
        const upcoming = page.nextCursor;
        if (upcoming && !seenCursors.has(upcoming) && wouldContinue()) {
          ahead.page = prefetch(upcoming);
        }

        const index = page.records.some((record) => record.server_id === tracearrServerId)
          ? await ensureJoinIndex()
          : null;

        const rows: PendingRow[] = [];
        const now = new Date();
        /** Oldest instant on THIS page; folded in only once the page is written. */
        let pageOldest: Date | null = null;

        // Chain ids seen in THIS page. One INSERT statement may not touch the
        // same conflicting row twice ("ON CONFLICT DO UPDATE command cannot
        // affect row a second time" aborts the whole statement), and a page's
        // rows go out in one statement — so statement scope is all this needs.
        //
        // Not run-scoped: that would make memory grow with the size of the
        // history, one uuid string per play held for the whole walk. A chain
        // re-delivered on a LATER page lands in a different statement, where
        // ON CONFLICT DO UPDATE handles it correctly anyway — that is the merge
        // path, not a duplicate.
        const seenEventIds = new Set<string>();
        /** Unresolved records to retry through their canonical `media_id`. */
        const deferred: Array<{ record: TracearrHistoryRecord; watchedAt: Date }> = [];

        for (const record of page.records) {
          // One Tracearr instance aggregates many media servers; a record for
          // another one would attach a stranger's play to this server's items.
          if (record.server_id !== tracearrServerId) {
            counters.foreignServer++;
            continue;
          }

          if (seenEventIds.has(record.id)) {
            counters.duplicate++;
            continue;
          }

          const watchedAt = parseDate(record.started_at);
          // Collected per page, not applied yet — see the commit below. Every
          // record's instant counts, storable or not (`tracearrBackfillCursorAt`
          // explains why advancing only on stored rows live-locks), but a page
          // whose write THROWS must not advance anything: those records were
          // never persisted, and moving the cursor past them would skip them
          // permanently on the next run.
          if (watchedAt && (!pageOldest || watchedAt < pageOldest)) {
            pageOldest = watchedAt;
          }
          if (!watchedAt) {
            counters.invalidTimestamp++;
            continue;
          }

          // Non-null: built above because this page holds a record of this server.
          const resolved = resolveMediaItemId(index!, record);
          if ("skipped" in resolved) {
            if (resolved.skipped === "unresolved" && canResolveByCanonicalMedia(record)) {
              deferred.push({ record, watchedAt });
              continue;
            }
            counters.skipped[resolved.skipped]++;
            continue;
          }

          seenEventIds.add(record.id);
          counters.droppedOutOfRange += outOfRangeIntCount(record);
          rows.push(
            buildRow(
              record,
              resolved.mediaItemId,
              serverId,
              watchedAt,
              now,
              accountNames,
            ),
          );
        }

        // Second chance for plays recorded under a rating key the server has
        // since replaced: ask Tracearr where the canonical item lives now.
        if (deferred.length > 0) {
          const second = await resolveDeferredByCanonicalMedia(
            deferred,
            canonicalMedia,
            index!,
            { signal, deadlineMs },
          );
          // Cancelled, or out of slice time, mid-lookup: commit nothing, so
          // these plays are walked again (the answers fetched stay cached).
          if (!second.complete) {
            logger.info(
              "WatchHistory",
              `Tracearr ${pass} pass for "${serverName}" stopped during media lookups after ` +
                `${pages} page(s) — ${counters.inserted + counters.updated} row(s) kept; ` +
                `the next run continues from here`,
            );
            return "stopped";
          }
          for (const outcome of second.outcomes) {
            const { record, watchedAt } = outcome;
            if ("skipped" in outcome) {
              counters.skipped[outcome.skipped]++;
              continue;
            }
            if (seenEventIds.has(record.id)) {
              counters.duplicate++;
              continue;
            }
            seenEventIds.add(record.id);
            counters.viaCanonicalMedia++;
            counters.droppedOutOfRange += outOfRangeIntCount(record);
            rows.push(buildRow(record, outcome.mediaItemId, serverId, watchedAt, now, accountNames));
          }
        }

        // Committing rows while older pages remain unread is what opens a gap
        // if the walk stops here, so the caller records that first — before the
        // commit, so a crash between the two cannot lose it either.
        if (options.beforeUnfinishedCommit && rows.length > 0 && page.nextCursor) {
          await options.beforeUnfinishedCommit();
        }

        // Write this page's rows before going on to the next one (which may
        // already be on its way — see `prefetch`). The model is
        // append/upsert-only, so a failure on a later page leaves these durably
        // imported rather than rolling back the run.
        for (let i = 0; i < rows.length; i += BATCH_SIZE) {
          const written = await writeBatch(
            serverId,
            mappedServerId,
            rows.slice(i, i + BATCH_SIZE),
          );
          counters.inserted += written.inserted;
          counters.updated += written.updated;
          counters.vanished += written.vanished;
          for (const id of written.mediaItemIds) writtenItemIds.add(id);
        }

        // The page is committed, so its position is now safe to keep. Doing this
        // after the writes is what makes a mid-page failure re-walked rather
        // than silently skipped.
        if (
          pageOldest &&
          (!walked.oldestSeenAt || pageOldest < walked.oldestSeenAt)
        ) {
          walked.oldestSeenAt = pageOldest;
        }

        // Tell any watching client the readout moved. Emitted AFTER the page
        // commits, so a listener that refetches can never read a figure this
        // run has not durably written — and after the live counters are
        // updated, for the same reason.
        recordTracearrImportPage(importRun, {
          pass,
          pages,
          imported: counters.inserted + counters.updated,
          oldestReached: walked.oldestSeenAt,
        });
        emitImportProgress(ownerUserId, serverId);

        // Report per page, as the rows land — this is the slow path the whole
        // progress feature exists for, and a first import runs for minutes.
        //
        // Deliberately NO `fraction`: `/api/v2/public/history` is keyset-
        // paginated and its `CursorMeta` carries only `nextCursor` and
        // `pageSize`, so there is no total to divide by and no count endpoint to
        // ask. Any percentage here would be invented, so the UI renders an honest
        // indeterminate bar plus this live count instead — see the determinacy
        // note on `WatchHistoryProgress`.
        onProgress?.({
          imported: counters.inserted + counters.updated,
          pages,
          detail: progressDetail(counters, pages, pass),
        });

        const next = page.nextCursor;
        // The keyset is exhausted: this pass has seen the whole window.
        // For a backfill that is precisely the signal that the history has
        // been walked to its oldest play.
        if (!next) return "exhausted";
        if (seenCursors.has(next)) {
          // A cursor we have already followed means the keyset is not advancing;
          // continuing would page forever over the same records.
          logger.warn(
            "WatchHistory",
            `Tracearr history import for "${serverName}" stopped after ${pages} page(s) — ` +
              `the cursor stopped advancing`,
          );
          return "stopped";
        }
        seenCursors.add(next);
        cursor = next;
      }
    } catch (error) {
      // The mapping moved under this run (the server PUT re-pointed or unlinked
      // it and wiped the rows). Nothing of this source may be written any more;
      // the next run reads the new mapping. A clean stop, not a failure to reach
      // Tracearr, so the backfill task re-queues instead of backing off.
      if (error instanceof TracearrMappingChangedError) {
        logger.info(
          "WatchHistory",
          `Tracearr history import for "${serverName}" stopped after ${pages} page(s) — ` +
            `the server's watch-history source changed while it ran`,
        );
        mapping.changed = true;
        return "stopped";
      }
      // A fetch or write failure must never reach the job runner as a failed
      // sync: everything already written is committed and correct, and the next
      // run resumes from the boundary those rows establish.
      logger.warn(
        "WatchHistory",
        `Tracearr history import for "${serverName}" stopped early after ${pages} page(s) — ` +
          `keeping the ${counters.inserted + counters.updated} row(s) already imported`,
        { error: String(error) },
      );
      return "errored";
    } finally {
      // Every exit but "exhausted" can leave the next page in flight; nothing
      // will read it.
      dropPrefetch();
    }
  }

  // FORWARD pass: new plays since the last run. Skipped on a first import,
  // where there is no watermark and the backfill below covers everything.
  //
  // Newest first, like everything else this API serves, so a forward walk
  // that stops after a page (a timeout, a 429 past its retries, a write that
  // errored, Stop, the stream's lifetime cap) has stored the NEWEST plays of
  // its window and not the older ones. The next `since` is derived from
  // `MAX(watchedAt)`, which those plays just moved, so the stretch between this
  // window's start and the oldest play it reached would never be asked for
  // again. Its start is recorded before the first commit that can open such a
  // gap, the next run's window reaches back to it, and only a forward walk that
  // runs to its end clears it.
  let forwardOutcome: WalkOutcome | undefined;
  let forwardResumeRecorded = false;
  if (forwardPlanned && accountMapUsable) {
    const forwardSince = window.since!;
    const forwardStartedAt = Date.now();
    forwardOutcome = await walk("forward", {
      since: forwardSince,
      beforeUnfinishedCommit: async () => {
        if (forwardResumeRecorded) return;
        await recordForwardResume(serverId, mappedServerId, forwardSince);
        forwardResumeRecorded = true;
      },
    });
    if (
      forwardOutcome === "exhausted" &&
      (forwardResumeAtStart !== null || forwardResumeRecorded)
    ) {
      // On a server that still holds no Tracearr rows the point is the only
      // forward watermark there is (see `resolveImportWindow`), so a finished
      // walk moves it up to where this one started instead of dropping it.
      const stillRowless = !window.hasRows && counters.inserted + counters.updated === 0;
      await clearForwardResume(
        serverId,
        mappedServerId,
        forwardSince,
        stillRowless ? new Date(forwardStartedAt - OVERLAP_MS) : null,
      );
    }
  }

  // Whether a forward window is still unfinished after this run: one this run
  // left, or one an earlier run left that this run did not walk to its end. An
  // earlier one only counts while it reaches further back than the rows' own
  // watermark — otherwise the window derived from the rows already covers it.
  const forwardGapOpen =
    forwardOutcome !== "exhausted" &&
    (forwardResumeRecorded ||
      (forwardResumeAtStart !== null &&
        window.rowSince !== undefined &&
        forwardResumeAtStart < window.rowSince));

  // BACKFILL pass: keep walking older until the history is exhausted. This is
  // the one that survives an interruption — `until` is derived from the OLDEST
  // row we hold, so a run that died halfway through 2021 picks up there instead
  // of resuming at "now" and calling it done.
  let backfillComplete = backfillCompleteAtStart;
  let backfillOutcome: WalkOutcome | undefined;
  /**
   * Whether the completion write below already re-established the evidence
   * marker, so the release at the end of the run doesn't repeat it. That write
   * carries `watchHistorySyncedAt` in the SAME guarded statement as
   * `tracearrBackfillComplete` on purpose — one must never land without the
   * other — so it stays the writer on the run that finishes the archive.
   */
  let markerWritten = false;
  const backfillDue = !backfillComplete && wantsBackfill;

  // The account map is a PRECONDITION of the archive walk, not a nicety.
  //
  // Rows this pass writes are effectively permanent: the upsert only revisits a
  // chain that is re-delivered, and the walk never returns to a page it has
  // passed — nothing brings a 2021 play back into a later window. So a single
  // transient failure of `/users` would attribute a whole slice of the archive
  // to Tracearr's identity labels ("User A") while the rest of the server's
  // history uses the media server's own account names ("usernamea"), and a
  // `watchedByUser` rule would then see one person as two. Skipping costs a
  // slice and nothing else — the pass is resumable by design and every boundary
  // it needs is derived from stored rows.
  //
  // The forward pass refuses too, for the reason given where the map is
  // loaded; only this pass reports the refusal as an outcome, because only the
  // queued backfill task decides from it whether to re-enqueue.
  //
  // An EMPTY map counts as "could not load", not as "this server has no users".
  // `getServerAccountNames` returns `new Map()` rather than throwing when the
  // response shape doesn't match what it expects, and when its own page cap or
  // a repeated cursor cuts the user walk short — and every history record
  // carries a `server_user_id` belonging to *some* account, so a server with
  // plays can never legitimately have zero of them. Testing truthiness alone
  // is not enough: an empty map is truthy, so the whole archive would land
  // under identity labels.
  if (backfillDue && (!accountNames || accountNames.size === 0)) {
    logger.warn(
      "WatchHistory",
      `Skipping the Tracearr archive walk for "${serverName}" — the account-name ` +
        `map could not be loaded, and importing older plays without it would ` +
        `permanently store them under Tracearr's identity names. The next run ` +
        `resumes the backfill from where it stands.`,
    );
    // Reported as a reach-Tracearr failure on purpose: the queued backfill task
    // re-enqueues itself immediately for any other outcome, and a run that
    // cannot load the map has made no progress — it would spin against an
    // instance that is already failing. `"errored"` is what makes the worker
    // back off instead.
    backfillOutcome = "errored";
  }

  if (backfillDue && accountNames && accountNames.size > 0) {
    // Measure the far end of the history once, so the UI can show how far
    // through the walk we are instead of an indeterminate spinner. Bisecting
    // `until` costs ~16 calls, a small fraction of the walk itself, and the
    // answer only moves if Tracearr prunes, so it is measured once and stored.
    // Best-effort: a failure here must not stop the import that actually
    // matters — the bar just stays indeterminate for this run.
    if (server.tracearrOldestPlayAt === null) {
      try {
        const oldest = await client.findOldestPlayAt(mappedServerId, { signal });
        if (oldest) {
          const stored = await persistMappedState(
            serverId,
            mappedServerId,
            serverName,
            { tracearrOldestPlayAt: oldest },
          );
          if (stored) {
            logger.info(
              "WatchHistory",
              `Tracearr history for "${serverName}" starts at ${oldest.toISOString()}`,
            );
          }
        }
      } catch (error) {
        logger.warn(
          "WatchHistory",
          `Could not determine where "${serverName}"'s Tracearr history starts — ` +
            `backfill progress will be indeterminate this run`,
          { error: String(error) },
        );
      }
    }

    const backfillStartedAt = Date.now();
    const outcome = await walk("backfill", { until: window.until });
    backfillOutcome = outcome;

    // A forward watermark for a server this walk leaves holding no Tracearr
    // rows. The forward `since` is read off the newest stored play, so with
    // none the forward pass never runs — and the backfill only walks OLDER
    // than its upper boundary, so a play newer than that would never be
    // fetched, by either pass. That is the steady state of an archive whose
    // every play is unjoinable (and it stays one after its walk completes, see
    // `resolveImportWindow`), so record the boundary — where this walk started
    // reading, less the overlap — as the forward pass's starting point. Only
    // when none is recorded: a later slice's boundary is older, and the forward
    // pass keeps a recorded one current itself (`clearForwardResume`).
    const rowlessForwardStart =
      !window.hasRows && counters.inserted + counters.updated === 0 && forwardResumeAtStart === null
        ? new Date((window.until?.getTime() ?? backfillStartedAt) - OVERLAP_MS)
        : undefined;

    // Persist how far the walk actually reached, and whether it finished, in ONE
    // write. The cursor matters because the next slice would otherwise resume
    // from the oldest STORED row, which a stretch of unstorable history leaves
    // untouched — re-walking the same pages indefinitely. Monotonic: the cursor
    // only ever moves backwards in time.
    const reached = walked.oldestSeenAt;
    // Null-ish rather than `=== null`: an unmeasured cursor is the common case
    // and must count as "anything is further back than nothing".
    const cursorAdvanced =
      reached !== null && (!cursorAtStart || reached < cursorAtStart);

    // "Exhausted" alone is not enough to declare the archive imported: a walk
    // whose very first page comes back `{ records: [], nextCursor: null }` is
    // exhausted too, and that is exactly what a MISMATCHED mapping looks like —
    // a `tracearrServerId` this instance doesn't monitor (`resolveInstanceForServer`
    // short-circuits on a single enabled instance without probing), or a
    // freshly-installed Tracearr with no retained history. Writing completion
    // there would mark history established on a server whose native history
    // the mapping change had already wiped, handing the evaluability guard a
    // clean bill of health for an empty relation — `watchedByUser` negatives
    // then match the entire library, which is the precise failure both flags
    // exist to prevent, reached by declaring victory instead of by omission.
    //
    // Rows from ANY run count, not just this one: a resumed slice legitimately
    // imports nothing new when the remaining stretch is all unstorable.
    const hasAnyRows = window.hasRows || walked.sawAnyRecord;
    const finished = outcome === "exhausted" && hasAnyRows;

    if (outcome === "exhausted" && !hasAnyRows) {
      logger.warn(
        "WatchHistory",
        `Tracearr reported no history at all for "${serverName}" — not marking the ` +
          `backfill complete, because "complete with zero plays" is indistinguishable ` +
          `from a mapping that points at the wrong server. Check that the mapped ` +
          `Tracearr server is the right one.`,
      );
    }

    if (finished) backfillComplete = true;

    if (cursorAdvanced || finished) {
      // Only if nothing restarted the walk while this slice ran. A purge
      // restarts it by moving the cursor (`restartTracearrBackfill`), and this
      // slice's progress — or its "finished" — describes rows the purge has
      // since removed; written over the restart, the walk would resume deep in
      // the archive and never re-import the newer stretch.
      const stored = await persistMappedState(
        serverId,
        mappedServerId,
        serverName,
        {
          ...(cursorAdvanced ? { tracearrBackfillCursorAt: reached } : {}),
          ...(rowlessForwardStart ? { tracearrForwardResumeAt: rowlessForwardStart } : {}),
          ...(finished
            ? {
                tracearrBackfillComplete: true,
                // Established: the archive has been walked to its oldest play,
                // so play-activity criteria can be answered faithfully again.
                // Written with the completion flag in the SAME guarded
                // statement, so it can never land without it — unless a
                // forward window is still unfinished, in which case plays
                // newer than the archive are still missing and the release
                // below writes it on the run that closes the window.
                ...(forwardGapOpen ? {} : { watchHistorySyncedAt: new Date() }),
              }
            : {}),
        },
        { tracearrBackfillCursorAt: cursorAtStart, tracearrBackfillComplete: false },
      );
      markerWritten = finished && stored && !forwardGapOpen;
      if (!stored) backfillComplete = false;
    }

    if (markerWritten) {
      logger.info(
        "WatchHistory",
        `Tracearr history for "${serverName}" is fully backfilled — later runs ` +
          `only fetch new plays`,
      );
    }
  }

  // RELEASE the evidence marker on a healthy run of an archive already walked.
  //
  // The only other writer of `watchHistorySyncedAt` on the Tracearr path is the
  // `finished` branch above, which fires exactly once in a server's life: the
  // run that walks the archive to its far end. Every run after that is
  // forward-only (`backfillDue` is false once the flag is set), so without
  // this nothing could put back a marker withdrawn afterwards.
  // `checkWatchHistoryCompleteness` would refuse every play-activity rule set,
  // preview, test-item and query action scoped to that server — permanently —
  // while Settings → Servers went on reporting the import as complete, because
  // it reads `tracearrBackfillComplete`, which is still true.
  //
  // Conditioned on a USABLE account map — a run that could not load one
  // imported nothing and has verified nothing about the vocabulary the rows
  // carry, which is what `watchedByUser` matches against — plus the archive
  // having been walked, which is the other half of what "established" means
  // for a Tracearr-sourced server — plus no unfinished forward window. A
  // forward pass that stops early reads newest first, so it has stored the
  // newest plays of its window and left a stretch of older ones unread below
  // them (`forwardGapOpen`). Those plays are still owed, so the marker waits
  // for the run that walks that window to its end.
  //
  // Written on every healthy run rather than only when currently withdrawn, so
  // the timestamp keeps meaning what the column says: when a sync last
  // established what was played here.
  if (
    !markerWritten &&
    backfillComplete &&
    !forwardGapOpen &&
    accountNames &&
    accountNames.size > 0
  ) {
    await persistMappedState(serverId, mappedServerId, serverName, {
      watchHistorySyncedAt: new Date(),
    });
  }

  const total = counters.inserted + counters.updated;

  if (total > 0) {
    // A server's history is single-source by construction, and this is where
    // that invariant is enforced rather than merely assumed.
    //
    // The server PUT already wipes a server's rows when the mapping changes, so
    // in the normal flow there is nothing here to delete. This exists for the
    // paths that bypass it — a mapping written directly, a restored backup, or
    // rows a native fallback left on a mapped server — because a leftover
    // NATIVE stratum describes the SAME plays as the rows we just imported, and
    // `reconcileWatchStateFromHistory` counts both. `MediaItem.playCount` is
    // monotonic and arms destructive lifecycle rules, so a double count is not
    // self-correcting: once inflated it never comes back down.
    //
    // Runs after rows landed, so a failed run can never leave the server with
    // neither source. On every run rather than the first only: a mixed stratum
    // can also arrive with a non-null watermark (a restored backup), and the
    // DELETE is an indexed no-op on every healthy sync.
    //
    // But only while the server is still mapped to the Tracearr server this run
    // read. After an unlink the NATIVE rows are no longer a leftover: the PUT
    // wiped this run's rows, and a History Refresh may already have written the
    // server's fresh native history — which this DELETE would destroy while
    // `watchHistorySyncedAt` stays set, so `watchedByUser is not X` would match
    // the whole library. Skipped outright when a write already found the
    // mapping moved; otherwise checked atomically with the delete.
    if (!mapping.changed) {
      const purged = await purgeNativeStratum(serverId, mappedServerId);
      if (purged === null) {
        logger.info(
          "WatchHistory",
          `Kept the native watch history of "${server.name}" — its watch-history ` +
            `source changed while the Tracearr import ran`,
        );
      } else if (purged > 0) {
        logger.info(
          "WatchHistory",
          `Removed ${purged} native watch-history row(s) for "${server.name}" — ` +
            `superseded by the Tracearr import`,
        );
      }
    }

    // Same non-fatal contract as the native path: the history rows are already
    // committed, so a reconcile failure is corrected by the next run rather
    // than worth failing this one over. Scoped to the items this run wrote:
    // every other item's rows are as the last reconcile left them (the purge
    // above only removes rows, and the reconcile never lowers anything), and a
    // whole-server aggregate per forward pass or backfill slice would be the
    // dominant cost of a small import.
    try {
      await reconcileWatchStateFromHistory(serverId, { mediaItemIds: [...writtenItemIds] });
    } catch (error) {
      logger.warn(
        "WatchHistory",
        `Failed to reconcile play state from Tracearr history for "${server.name}"`,
        { error: String(error) },
      );
    }

    invalidateMediaCaches();
  }

  // Unthrottled: the last page's emit may have been swallowed by the throttle,
  // and this is the one that carries the terminal state — the final count, and
  // whether the backfill just finished. Throttled, the readout could stay one
  // page short of done. The activity entry is cleared first, so the refetch
  // this triggers no longer reports the run as live.
  endTracearrImport(importRun, { backfillContinues: !backfillComplete });
  emitImportProgress(ownerUserId, serverId, true);

  logger.info(
    "WatchHistory",
    `Tracearr history for "${server.name}": ${counters.inserted} new, ` +
      `${counters.updated} updated over ${pages} page(s) ` +
      `(${counters.viaCanonicalMedia} matched through Tracearr's media id) — skipped ` +
      `${counters.skipped.unresolved} unresolved, ${counters.skipped.ambiguous} ambiguous, ` +
      `${counters.skipped["unsupported-type"]} unsupported type, ` +
      `${counters.foreignServer} other-server, ${counters.invalidTimestamp} bad timestamp, ` +
      `${counters.duplicate} repeated chain(s), ` +
      // Distinct from every other skip reason above: those describe a record we
      // could not use, this describes an item that disappeared underneath one we
      // could. It is logged even at zero so its absence is an observation rather
      // than an omission — a non-zero value here is the only way to tell a
      // delete raced this run.
      `${counters.vanished} deleted mid-run` +
      // Upstream data, not ours: say so, or the missing figures look like a
      // Librariarr bug. Omitted at zero.
      (counters.droppedOutOfRange > 0
        ? ` — ${counters.droppedOutOfRange} out-of-range value(s) stored as empty`
        : ""),
  );

  // Derived from the flag, not from this run's outcome: a forward-only run
  // never touches the backfill and must still report that one is owed, so the
  // caller can queue it.
  return {
    count: total,
    backfillPending: !backfillComplete,
    backfillOutcome,
    ...(built.joinIndex ? { joinIndex: built.joinIndex } : {}),
  };
}

/**
 * The per-page sub-status shown under the server's phase label.
 *
 * A first run pulls the server's ENTIRE history, and that is the case a user
 * most needs told apart from an ordinary incremental sync — it is the one that
 * runs for minutes rather than seconds, and without saying so a bar that has
 * been counting for two minutes looks stuck rather than busy. `since` being
 * undefined is exactly that condition (see `resolveSince`), so the run already
 * knows it without any extra bookkeeping.
 *
 * Dropped records are folded in live rather than left to the summary log line:
 * an import that silently discards a chunk of its plays (a join index that
 * cannot resolve them, say) should be visible to the person watching it happen,
 * not something discovered afterwards in System Logs.
 */
function progressDetail(
  counters: ImportCounters,
  pages: number,
  pass: ImportPass,
): string {
  const imported = counters.inserted + counters.updated;
  const skipped = droppedRecordCount(counters);

  return (
    `Imported ${formatPlayCount(imported)} · page ${pages}` +
    // Naming the pass matters on a large library: a backfill legitimately runs
    // for a very long time, and "importing older history" tells the user the
    // run is making progress through the archive rather than stuck on recent
    // plays.
    (pass === "backfill" ? " · importing older history" : "") +
    (skipped > 0 ? ` · ${skipped.toLocaleString()} skipped` : "")
  );
}

/**
 * Records this server genuinely lost: the three join-resolution failures plus an
 * unparseable `started_at`.
 *
 * Deliberately excludes `foreignServer` (another media server's plays, which
 * were never ours to import — one Tracearr instance aggregates many servers)
 * and `duplicate` (the overlap window re-delivering a chain we already wrote,
 * which is the design working, not data being lost).
 */
function droppedRecordCount(counters: ImportCounters): number {
  return (
    counters.skipped.unresolved +
    counters.skipped.ambiguous +
    counters.skipped["unsupported-type"] +
    counters.invalidTimestamp
  );
}

/**
 * Find the enabled Tracearr instance that actually monitors `tracearrServerId`.
 *
 * The mapping stored on `MediaServer` is a Tracearr-side server UUID, not a
 * reference to a Librariarr instance row — one instance aggregates many media
 * servers, and an install may configure more than one instance. Picking "the
 * oldest enabled instance" would therefore point a correctly-mapped server at
 * the wrong Tracearr whenever two exist, and the import would quietly return
 * nothing (the `server_id` filter matches no rows there) while the settings UI
 * still showed the mapping as valid.
 *
 * With a single enabled instance — the overwhelmingly common case — the answer
 * is settled without any network call. Only a genuine multi-instance setup pays
 * for a `listServers()` probe, and an instance that cannot be reached is
 * skipped rather than treated as "does not own it", so a transient outage on
 * instance A cannot silently hand the mapping to instance B.
 */
// Exported for the recovery pass in `tracearr-backfill-additions.ts`, which
// needs a client for the same instance and must not re-derive "which Tracearr
// owns this server" with its own, subtly different rule.
export async function resolveInstanceForServer(
  userId: string,
  tracearrServerId: string,
  serverName: string,
): Promise<{ id: string; name: string; url: string; apiKey: string } | null> {
  const instances = await prisma.tracearrInstance.findMany({
    where: { userId, enabled: true },
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true, url: true, apiKey: true },
  });

  if (instances.length === 0) {
    logger.warn(
      "WatchHistory",
      `Tracearr history sync skipped for "${serverName}" — no enabled Tracearr instance configured`,
    );
    return null;
  }

  if (instances.length === 1) return instances[0];

  // Every instance is asked at once, so a slow or dead one does not delay the
  // probe of the others. The pick is the oldest instance that answers and
  // monitors the server.
  const probes = await Promise.allSettled(
    instances.map((candidate) =>
      new TracearrClient(candidate.url, candidate.apiKey).listServers(),
    ),
  );
  for (let i = 0; i < instances.length; i++) {
    const candidate = instances[i];
    const probe = probes[i];
    if (probe.status === "fulfilled") {
      if (probe.value.some((s) => s.id === tracearrServerId)) return candidate;
    } else {
      logger.warn(
        "WatchHistory",
        `Could not list servers on Tracearr instance "${candidate.name}" while ` +
          `resolving the mapping for "${serverName}" — skipping this instance`,
        { error: String(probe.reason) },
      );
    }
  }

  logger.warn(
    "WatchHistory",
    `Tracearr history sync skipped for "${serverName}" — none of the ` +
      `${instances.length} enabled Tracearr instances monitor server ` +
      `${tracearrServerId}. Re-pick the watch-history source in settings.`,
  );
  return null;
}

/** Which boundary a walk is following. Only affects logging and progress copy. */
type ImportPass = "forward" | "backfill";

/**
 * How a walk ended. Only `"exhausted"` may mark a backfill complete, and only
 * `"errored"` should stop the job re-enqueueing — a slice that merely ran out of
 * time has made progress and should continue immediately, whereas one that
 * could not reach Tracearr would otherwise hot-loop.
 */
type WalkOutcome = "exhausted" | "stopped" | "errored";

/**
 * The two independent boundaries a run may walk, derived from the rows we hold.
 *
 * `since` (forward) is absent on a first import — there is nothing to catch up
 * to. `until` (backfill) is absent on a first import too, meaning "start at the
 * newest play and walk back until the history runs out".
 */
interface ImportWindow {
  /**
   * The forward pass's `since`: `rowSince`, reaching back to an unfinished
   * window — or, on a server holding no rows, the recorded forward watermark.
   */
  since?: Date;
  /** The forward `since` the stored rows alone imply (`resolveSince`). */
  rowSince?: Date;
  until?: Date;
  /** Whether this server has any stored Tracearr rows at all. */
  hasRows: boolean;
  /**
   * The stored backfill state says "complete" (and carries a resume cursor)
   * while the server holds no Tracearr rows, and nothing says that is how the
   * walk left it — the rows were removed out from under it (a restore that
   * brought the server row back without its history). The caller resets that
   * state, and this window already ignores it.
   */
  staleBackfillState: boolean;
}

/**
 * Derive both boundaries for this server.
 *
 * The backfill boundary is `MIN(watchedAt)` over the server's TRACEARR rows —
 * the oldest play we have stored — and `until` is inclusive, so the boundary
 * play is re-delivered and merged by the upsert rather than skipped.
 *
 * Deriving it from the rows rather than persisting a cursor is deliberate: the
 * rows ARE the record of what was imported, so the two can never disagree. It
 * is conservative in the safe direction — a page whose records were all skipped
 * (unjoinable, wrong server, under Tracearr's 2-minute floor) leaves `MIN`
 * where it was, so the next run re-walks that stretch instead of stepping over
 * unimported history.
 */
async function resolveImportWindow(
  serverId: string,
  backfillComplete: boolean,
  cursorAt: Date | null,
  /** `MediaServer.tracearrForwardResumeAt` — see `recordForwardResume`. */
  forwardResumeAt: Date | null,
  /** `MediaServer.watchHistorySyncedAt` — withdrawn by every bulk wipe. */
  watchHistorySyncedAt: Date | null,
): Promise<ImportWindow> {
  const rows = await prisma.$queryRawUnsafe<
    {
      maxWatchedAt: Date | null;
      minWatchedAt: Date | null;
      oldestOpenChain: Date | null;
    }[]
  >(
    // Three subqueries rather than one aggregate with a FILTER: a FILTER clause
    // keeps Postgres from answering MIN/MAX off the end of an index, so the one
    // statement would read every one of the server's imported plays. Split,
    // each is a walk of `(mediaServerId, source, watchedAt)` that stops at its
    // first row. Same answers: MIN/MAX ignore NULLs either way, and a FILTER is
    // exactly a WHERE on that one aggregate's input.
    `SELECT (SELECT MAX("watchedAt") FROM "WatchHistory"
              WHERE "mediaServerId"=$1 AND "source"='TRACEARR') AS "maxWatchedAt",
            (SELECT MIN("watchedAt") FROM "WatchHistory"
              WHERE "mediaServerId"=$1 AND "source"='TRACEARR') AS "minWatchedAt",
            (SELECT MIN("watchedAt") FROM "WatchHistory"
              WHERE "mediaServerId"=$1 AND "source"='TRACEARR'
                AND ("watched" IS NOT TRUE OR "state" <> 'stopped')) AS "oldestOpenChain"`,
    serverId,
  );

  const agg = rows[0] ?? {
    maxWatchedAt: null,
    minWatchedAt: null,
    oldestOpenChain: null,
  };

  const hasRows = agg.maxWatchedAt !== null;
  // "Complete" with no rows has two causes that demand opposite answers.
  //
  //  - The walk legitimately stored nothing: every play Tracearr holds for the
  //    server is unjoinable (media long gone, a rebuilt library). That walk
  //    marked the history established and recorded a forward watermark, and
  //    walking the archive again would store nothing again. Resetting it here
  //    would do exactly that on every forward sync: a full archive walk in
  //    five-minute MAIN_QUEUE slices, complete, reset, repeat — with
  //    play-activity rules refused for the server the whole time.
  //  - The rows were removed out from under the flag. The bulk paths that do
  //    that (purge, disable with delete data, a source change, a restore —
  //    `restartTracearrBackfillWithoutPlays`) reset the flag themselves; this
  //    is the backstop for a restore that brought the server row back verbatim
  //    without its history and withdrew `watchHistorySyncedAt` from every
  //    server left without plays. Neither the flag nor the cursor (the
  //    archive's far end) may steer this run then, so the walk starts again
  //    from the newest play.
  //
  // So it is stale when the evidence marker has been withdrawn, or when no
  // forward watermark exists to catch up from (a completed walk that recorded
  // none) — either way the walk starts again once, and ends recording both.
  const staleBackfillState =
    backfillComplete && !hasRows && (!watchHistorySyncedAt || !forwardResumeAt);
  const complete = backfillComplete && !staleBackfillState;
  const cursor = staleBackfillState ? null : cursorAt;
  const rowSince = resolveSince(agg.maxWatchedAt, agg.oldestOpenChain);
  const resumeAt = staleBackfillState ? null : forwardResumeAt;

  return {
    // An unfinished forward window reaches the next one back to where it
    // started — exactly there, and past the open-chain lookback clamp, since
    // what it marks is unread history rather than a chain that may never
    // settle. With no rows the recorded point is the forward watermark itself
    // (see `rowlessForwardStart` in the run), and without one there is nothing
    // to catch up from: the backfill walks from the newest play.
    since: rowSince
      ? resumeAt && resumeAt < rowSince
        ? resumeAt
        : rowSince
      : (resumeAt ?? undefined),
    rowSince,
    // Only meaningful while the backfill is unfinished; when it is finished the
    // caller never runs that pass.
    // Prefer where the walk actually REACHED over where it last managed to
    // store something. They diverge exactly when a stretch of history is
    // unstorable (media since deleted), which is the live-lock case.
    until: complete ? undefined : (cursor ?? agg.minWatchedAt ?? undefined),
    hasRows,
    staleBackfillState,
  };
}

/** One-line description of the run's plan, for the log. */
function describeWindow(window: ImportWindow): string {
  const parts: string[] = [];
  if (window.since) parts.push(`new plays since ${window.since.toISOString()}`);
  if (window.until) {
    parts.push(`backfilling older than ${window.until.toISOString()}`);
  } else if (!window.since) {
    parts.push("full history — first run");
  }
  return parts.join(", ") || "nothing to do";
}

/**
 * Write state that only means anything relative to the Tracearr server this run
 * walked — but only while that is still the server's mapping.
 *
 * Every column here describes ONE Tracearr archive: where its history starts,
 * how far back this walk reached, and whether the walk ever hit the far end. A
 * slice reads `tracearrServerId` at the top and finishes minutes later, and in
 * between the admin can re-point the server at a different Tracearr (or unlink
 * it). The server PUT handles that correctly — it wipes the rows and resets
 * these three columns — so an unguarded write here lands AFTER the reset and
 * re-describes the NEW mapping with the OLD one's progress. The next import
 * then reads `tracearrBackfillComplete: true`, fetches only new plays, and the
 * new source's entire archive is never imported: a permanent, silent data loss
 * that no later run corrects, because the flag is the only thing rows cannot
 * re-derive.
 *
 * `updateMany` rather than `update` so the mapping can sit in the WHERE clause:
 * the check and the write are then one statement and there is no window between
 * them, and a mapping that moved simply matches no row.
 */
async function persistMappedState(
  serverId: string,
  tracearrServerId: string,
  serverName: string,
  data: {
    tracearrOldestPlayAt?: Date;
    watchHistorySyncedAt?: Date | null;
    tracearrBackfillCursorAt?: Date | null;
    tracearrBackfillComplete?: boolean;
    tracearrForwardResumeAt?: Date | null;
  },
  /** Further column values the row must still hold for the write to apply. */
  expect: {
    tracearrBackfillCursorAt?: Date | null;
    tracearrBackfillComplete?: boolean;
  } = {},
): Promise<boolean> {
  const { count } = await prisma.mediaServer.updateMany({
    where: { id: serverId, tracearrServerId, ...expect },
    data,
  });

  if (count === 0) {
    logger.info(
      "WatchHistory",
      `Discarded Tracearr backfill state for "${serverName}" — its watch-history ` +
        `source changed, or its archive walk was restarted, while this run was ` +
        `walking, so the progress no longer describes the server's history`,
    );
    return false;
  }
  return true;
}

/**
 * Delete the server's NATIVE rows, but only while it is still mapped to
 * `tracearrServerId`; null when it no longer is.
 *
 * The same unit as `writeBatch`'s check: the `FOR SHARE` lock makes the server
 * PUT's mapping change wait for this transaction, so either the stratum goes
 * while this source still owns the history (and the PUT then wipes what is
 * left), or the check sees the new mapping and nothing is deleted.
 */
async function purgeNativeStratum(
  serverId: string,
  tracearrServerId: string,
): Promise<number | null> {
  return prisma.$transaction(async (tx) => {
    const mapped = await tx.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT "id" FROM "MediaServer"
        WHERE "id" = $1 AND "tracearrServerId" = $2
        FOR SHARE`,
      serverId,
      tracearrServerId,
    );
    if (mapped.length === 0) return null;
    return tx.$executeRawUnsafe(
      `DELETE FROM "WatchHistory" WHERE "mediaServerId"=$1 AND "source"='NATIVE'`,
      serverId,
    );
  });
}

/**
 * Record `since` as the start of a forward window this run has not finished.
 *
 * Kept at the OLDEST unfinished start (written only over nothing or a later
 * one): two runs can overlap — the History page's Refresh runs outside the job
 * queue — and the older start covers both of their gaps. Guarded on the
 * mapping like every other piece of Tracearr state; a write the guard refuses
 * needs no handling here, because the row write that follows refuses too.
 */
async function recordForwardResume(
  serverId: string,
  tracearrServerId: string,
  since: Date,
): Promise<boolean> {
  const { count } = await prisma.mediaServer.updateMany({
    where: {
      id: serverId,
      tracearrServerId,
      OR: [{ tracearrForwardResumeAt: null }, { tracearrForwardResumeAt: { gt: since } }],
    },
    data: { tracearrForwardResumeAt: since },
  });
  return count > 0;
}

/**
 * Keep the forward pass's starting point where it is before a targeted write
 * stores a play newer than every stored one.
 *
 * The forward `since` is read off the newest stored play (`resolveSince`), and
 * only a forward walk reads the plays above it. A targeted write — the
 * re-added-item recovery — stores a few items' plays wherever they fall, so
 * one newer than the newest stored play moves that `since` past the plays in
 * between, which nothing has read: the next forward pass would start above
 * them, and the backfill only walks older than the oldest row. So before such
 * a write the current row-derived `since` is recorded as an unfinished forward
 * window (`recordForwardResume`: kept at the oldest, cleared only by a forward
 * walk that runs to its end from at or before it), and the next forward pass
 * starts there. Recorded BEFORE the write, as the walk records before a page
 * commit: a crash in between leaves a point the next forward pass merely reads
 * from again, never a gap.
 *
 * A play no newer than the newest stored one moves nothing, so the steady
 * state writes nothing. A server holding no Tracearr rows needs nothing
 * either: its forward watermark is the recorded point itself
 * (`rowlessForwardStart`), which the next window keeps as the earlier bound.
 */
async function holdForwardWatermark(
  serverId: string,
  tracearrServerId: string,
  rows: PendingRow[],
): Promise<void> {
  let newest: Date | null = null;
  for (const { row } of rows) {
    const watchedAt = row.watchedAt as Date;
    if (!newest || watchedAt > newest) newest = watchedAt;
  }
  if (!newest) return;

  const [agg] = await prisma.$queryRawUnsafe<
    { maxWatchedAt: Date | null; oldestOpenChain: Date | null }[]
  >(
    // Two of `resolveImportWindow`'s subqueries, split for the same reason.
    `SELECT (SELECT MAX("watchedAt") FROM "WatchHistory"
              WHERE "mediaServerId"=$1 AND "source"='TRACEARR') AS "maxWatchedAt",
            (SELECT MIN("watchedAt") FROM "WatchHistory"
              WHERE "mediaServerId"=$1 AND "source"='TRACEARR'
                AND ("watched" IS NOT TRUE OR "state" <> 'stopped')) AS "oldestOpenChain"`,
    serverId,
  );
  if (!agg?.maxWatchedAt || newest <= agg.maxWatchedAt) return;

  const since = resolveSince(agg.maxWatchedAt, agg.oldestOpenChain);
  if (since && (await recordForwardResume(serverId, tracearrServerId, since))) {
    logger.info(
      "WatchHistory",
      `Holding the Tracearr forward watermark of server ${serverId} at ` +
        `${since.toISOString()} — a targeted import is storing a play newer than every ` +
        `stored one, and the plays in between are still to be read by the forward pass`,
    );
  }
}

/**
 * Clear the unfinished-window marker after a forward walk from `since` ran to
 * its end — or, on a server that still holds no Tracearr rows, move it up to
 * `next`, because there it is the forward watermark itself.
 *
 * Only a marker at or after `since`: that walk read everything from there to
 * now, so it covered the unfinished window. An older one — recorded by an
 * overlapping run after this one started — is still owed and stays.
 */
async function clearForwardResume(
  serverId: string,
  tracearrServerId: string,
  since: Date,
  next: Date | null = null,
): Promise<void> {
  await prisma.mediaServer.updateMany({
    where: { id: serverId, tracearrServerId, tracearrForwardResumeAt: { gte: since } },
    data: { tracearrForwardResumeAt: next },
  });
}

/**
 * Map and upsert an already-fetched set of this server's records.
 *
 * Exported for `tracearr-backfill-additions.ts` — the targeted recovery pass
 * that re-imports a re-added item's plays — and it is deliberately the ONLY
 * writing helper this module exposes. The two things a second writer must never
 * re-implement are the row mapping (`buildRow`) and `WATCH_HISTORY_UPSERT_SUFFIX`:
 * the merge rules encoded there (monotonic progress columns, the `watched` and
 * `isTranscode` latches) are the difference between a re-delivered chain merging
 * correctly and a fully-watched play being overwritten as 12% watched, which
 * `watch-reconcile.ts` would then stop counting. A copy of them would drift, and
 * the drift would be silent. Nor may it skip `holdForwardWatermark`: a play it
 * stores newer than every stored one would otherwise move the forward pass's
 * starting point past plays nothing has read.
 *
 * The caller has already scoped the records to this server (`server_id`), so
 * that filter is not repeated here; everything else — the per-statement chain-id
 * de-dup, the timestamp guard, the join resolution and the batching — is shared.
 */
export async function importTracearrRecords(
  serverId: string,
  records: TracearrHistoryRecord[],
  joinIndex: TracearrJoinIndex,
  /** See `resolveUsername` — without this the pass stores the wrong vocabulary. */
  accountNames: Map<string, string> | undefined,
  /**
   * The Tracearr server the records were fetched from. Every write checks the
   * media server is still mapped to it — see `writeBatch`.
   */
  tracearrServerId: string,
  /**
   * The canonical-media fallback, as the walk uses it: records left
   * unresolved that carry a `media_id` are resolved through their canonical
   * item. Throws if the lookups are cancelled, so nothing half-resolved is
   * written.
   */
  canonical?: { lookup: CanonicalMediaLookup; signal?: AbortSignal },
): Promise<{
  inserted: number;
  updated: number;
  skipped: number;
  mediaItemIds: string[];
  viaCanonicalMedia: number;
}> {
  const now = new Date();
  const rows: PendingRow[] = [];
  const deferred: DeferredRecord[] = [];
  let viaCanonicalMedia = 0;
  // Statement scope, exactly as in the walk: one INSERT may not touch the same
  // conflicting row twice ("ON CONFLICT DO UPDATE command cannot affect row a
  // second time" aborts the whole statement).
  const seenEventIds = new Set<string>();
  let skipped = 0;

  for (const record of records) {
    if (seenEventIds.has(record.id)) continue;

    const watchedAt = parseDate(record.started_at);
    if (!watchedAt) {
      skipped++;
      continue;
    }

    const resolved = resolveMediaItemId(joinIndex, record);
    if ("skipped" in resolved) {
      if (canonical && resolved.skipped === "unresolved" && canResolveByCanonicalMedia(record)) {
        deferred.push({ record, watchedAt });
      } else {
        skipped++;
      }
      continue;
    }

    seenEventIds.add(record.id);
    rows.push(
      buildRow(record, resolved.mediaItemId, serverId, watchedAt, now, accountNames),
    );
  }

  if (canonical && deferred.length > 0) {
    const second = await resolveDeferredByCanonicalMedia(deferred, canonical.lookup, joinIndex, {
      signal: canonical.signal,
    });
    if (!second.complete) throw new Error("Tracearr media lookups were cancelled");
    for (const outcome of second.outcomes) {
      if ("skipped" in outcome || seenEventIds.has(outcome.record.id)) {
        skipped++;
        continue;
      }
      seenEventIds.add(outcome.record.id);
      viaCanonicalMedia++;
      rows.push(
        buildRow(outcome.record, outcome.mediaItemId, serverId, outcome.watchedAt, now, accountNames),
      );
    }
  }

  // Before the first write, never after it: see `holdForwardWatermark`.
  await holdForwardWatermark(serverId, tracearrServerId, rows);

  let inserted = 0;
  let updated = 0;
  const mediaItemIds = new Set<string>();
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const written = await writeBatch(
      serverId,
      tracearrServerId,
      rows.slice(i, i + BATCH_SIZE),
    );
    inserted += written.inserted;
    updated += written.updated;
    for (const id of written.mediaItemIds) mediaItemIds.add(id);
  }

  return { inserted, updated, skipped, mediaItemIds: [...mediaItemIds], viaCanonicalMedia };
}

/**
 * Upsert one batch, reporting how many rows were new and how many were dropped
 * because their `MediaItem` had gone.
 *
 * The chain-id pre-check is what makes "N new, M updated" honest: an
 * `ON CONFLICT DO UPDATE` rowcount counts inserts and updates alike, and the
 * split is worth knowing — a run that is all updates means resume chains are
 * settling, not that nothing happened. `(mediaServerId, sourceEventId)` is
 * unique, so the lookup is a single index probe per batch.
 */
async function writeBatch(
  serverId: string,
  tracearrServerId: string,
  pending: PendingRow[],
): Promise<{ inserted: number; updated: number; vanished: number; mediaItemIds: string[] }> {
  if (pending.length === 0) return { inserted: 0, updated: 0, vanished: 0, mediaItemIds: [] };

  return prisma.$transaction(async (tx) => {
    // Still mapped to the Tracearr server these rows came from? A run reads
    // the mapping once and writes for minutes; the server PUT re-points or
    // unlinks it and then wipes the server's rows. `FOR SHARE` makes the check
    // and the insert one unit against that PUT: its UPDATE of this row waits
    // for this transaction, so either these rows land before the mapping moves
    // (and the PUT's wipe removes them), or the check sees the new mapping and
    // nothing is written. Checked any later and a stale source's plays outlive
    // the wipe.
    const mapped = await tx.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT "id" FROM "MediaServer"
        WHERE "id" = $1 AND "tracearrServerId" = $2
        FOR SHARE`,
      serverId,
      tracearrServerId,
    );
    if (mapped.length === 0) throw new TracearrMappingChangedError(serverId);

    const batch = await rowsWithLiveMediaItems(tx, pending);
    const vanished = pending.length - batch.length;
    // Nothing survived the check. `INSERT … VALUES` with no tuples is a syntax
    // error, not a no-op, so there is no statement to send at all.
    if (batch.length === 0) return { inserted: 0, updated: 0, vanished, mediaItemIds: [] };

    const eventIds = batch.map((entry) => entry.row.sourceEventId as string);
    const existing = await tx.$queryRawUnsafe<
      Array<{ sourceEventId: string }>
    >(
      `SELECT "sourceEventId" FROM "WatchHistory"
        WHERE "mediaServerId" = $1 AND "sourceEventId" = ANY($2)`,
      serverId,
      eventIds,
    );
    const updated = existing.length;

    // Split by username confidence: the merge rule for that one column differs
    // between the two classes and a statement carries a single `ON CONFLICT`
    // clause. One of the groups is normally empty — a run that loaded the map
    // bridges every account the server still has — so this stays one statement
    // in the ordinary case and becomes two only on a page that mixes a bridged
    // account with a departed one.
    const bridged = batch.filter((entry) => entry.usernameFromAccountMap);
    const fallback = batch.filter((entry) => !entry.usernameFromAccountMap);

    if (bridged.length > 0) {
      await insertRows(tx, bridged, WATCH_HISTORY_UPSERT_SUFFIX);
    }
    if (fallback.length > 0) {
      await insertRows(tx, fallback, WATCH_HISTORY_UPSERT_SUFFIX_FALLBACK_USERNAME);
    }

    return {
      inserted: batch.length - updated,
      updated,
      vanished,
      mediaItemIds: [...new Set(batch.map((entry) => entry.row.mediaItemId as string))],
    };
  });
}

/** The two raw-query methods the write path uses — the global client or a transaction's. */
type RawDb = Pick<typeof prisma, "$queryRawUnsafe" | "$executeRawUnsafe">;

/** One `INSERT … VALUES … ON CONFLICT` statement for a set of mapped rows. */
async function insertRows(
  db: RawDb,
  entries: PendingRow[],
  upsertSuffix: string,
): Promise<void> {
  const params: unknown[] = [];
  const tuples: string[] = [];
  let paramIndex = 1;

  for (const { row } of entries) {
    const placeholders = INSERT_COLUMNS.map((column) => {
      const placeholder = `$${paramIndex++}`;
      params.push(row[column]);
      // A `Json?` column is fed JSON text (or null); Postgres needs the cast to
      // accept it, and being explicit documents the column's type at the call.
      return JSON_COLUMNS.has(column) ? `${placeholder}::jsonb` : placeholder;
    });
    tuples.push(`(${placeholders.join(",")})`);
  }

  await db.$executeRawUnsafe(
    `INSERT INTO "WatchHistory" (${INSERT_COLUMN_LIST})
     VALUES ${tuples.join(",")}
     ${upsertSuffix}`,
    ...params,
  );
}

/**
 * Drop the rows whose `MediaItem` has been deleted since this run's join index
 * was built.
 *
 * `WatchHistory.mediaItem` is a REQUIRED FK, and the index that resolved these
 * ids is built ONCE per run — on a backfill slice that is minutes before the
 * last page is written. Anything that deletes an item in between (a full sync's
 * stale purge, the incremental sync's removal path, the manual purge route)
 * leaves a batch pointing at a row that no longer exists, and a single such row
 * aborts the whole INSERT on a foreign-key violation. The History page's
 * Refresh makes that reachable: it runs inside a request, outside the serial
 * `MAIN_QUEUE` that otherwise keeps the heavy jobs from overlapping a sync.
 *
 * **This narrows the race; it does not close it.** An item deleted between
 * this SELECT and the INSERT still violates the FK; the window shrinks from
 * "any moment in the whole run" to "one query". The residual case heals
 * itself: `walk()`'s catch keeps every page already committed and returns
 * `"errored"` (a write error, not a `TracearrMappingChangedError`, which is
 * the only catch that returns `"stopped"`), the backfill task throws so
 * graphile-worker retries the slice with backoff, and the next run rebuilds
 * the index and skips the now-absent item as `unresolved`. The pre-check
 * keeps that recovery from burning the rest of a five-minute backfill slice.
 *
 * Cheap enough to run per batch: the distinct ids of ~180 rows probed against
 * the primary key in one round-trip. The common answer is "all of them still
 * exist", which hands back the caller's own array untouched.
 */
async function rowsWithLiveMediaItems(
  db: RawDb,
  pending: PendingRow[],
): Promise<PendingRow[]> {
  const ids = [
    ...new Set(pending.map((entry) => entry.row.mediaItemId as string)),
  ];

  const live = await db.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT "id" FROM "MediaItem" WHERE "id" = ANY($1)`,
    ids,
  );

  if (live.length === ids.length) return pending;

  const alive = new Set(live.map((row) => row.id));
  return pending.filter((entry) => alive.has(entry.row.mediaItemId as string));
}

/** One record → one row, in the shape `writeBatch` serializes. */
function buildRow(
  record: TracearrHistoryRecord,
  mediaItemId: string,
  serverId: string,
  watchedAt: Date,
  now: Date,
  /** `server_user_id` → the media server's own account name. See `resolveUsername`. */
  accountNames?: Map<string, string>,
): PendingRow {
  const username = resolveUsername(record, accountNames);
  return {
    usernameFromAccountMap: username.fromAccountMap,
    row: {
      id: randomUUID(),
      mediaItemId,
      mediaServerId: serverId,
      serverUsername: username.name,
      watchedAt,
      deviceName: record.device,
      platform: record.platform,
      createdAt: now,
      source: "TRACEARR",
      sourceEventId: record.id,
      referenceId: record.reference_id,
      watched: record.watched,
      percentComplete: asFloat(record.percent_complete),
      state: record.state,
      progressMs: asInt(record.progress_ms),
      durationMs: asInt(record.duration_ms),
      totalDurationMs: asInt(record.total_duration_ms),
      segmentCount: asInt(record.segment_count),
      stoppedAt: parseDate(record.stopped_at),
      player: record.player,
      product: record.product,
      isTranscode: record.is_transcode,
      videoDecision: record.video_decision,
      audioDecision: record.audio_decision,
      bitrate: asInt(record.bitrate),
      resolution: record.resolution,
      sourceVideoCodec: record.source_video_codec,
      sourceAudioCodec: record.source_audio_codec,
      streamVideoCodec: record.stream_video_codec,
      streamAudioCodec: record.stream_audio_codec,
      transcodeInfo: toJsonParam(record.transcode_info),
      subtitleInfo: toJsonParam(record.subtitle_info),
      streamQuality: toJsonParam(buildStreamQuality(record)),
    },
  };
}

/**
 * The stream-quality bundle: the four source_/stream_ detail objects, the raw
 * source dimensions/channel count, and the five pre-formatted `*_display`
 * strings. Twenty-odd scalar columns would buy nothing — nothing filters on
 * them, they are read back whole for the stream detail view.
 *
 * Keys are camelCase to match Tracearr's own nested objects (its top-level
 * fields are snake_case, its nested ones are not).
 */
function buildStreamQuality(
  record: TracearrHistoryRecord,
): Record<string, unknown> | null {
  return compact({
    sourceVideoDetails: record.source_video_details,
    sourceAudioDetails: record.source_audio_details,
    streamVideoDetails: record.stream_video_details,
    streamAudioDetails: record.stream_audio_details,
    sourceAudioChannels: record.source_audio_channels,
    sourceVideoWidth: record.source_video_width,
    sourceVideoHeight: record.source_video_height,
    sourceVideoCodecDisplay: record.source_video_codec_display,
    sourceAudioCodecDisplay: record.source_audio_codec_display,
    audioChannelsDisplay: record.audio_channels_display,
    streamVideoCodecDisplay: record.stream_video_codec_display,
    streamAudioCodecDisplay: record.stream_audio_codec_display,
  });
}

/**
 * Drop null/undefined keys so the stored JSON stays small, and collapse an
 * all-empty object to null — a row with no stream detail should read as "we
 * have none", not as an empty object the UI has to special-case.
 */
function compact(
  input: Record<string, unknown>,
): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value == null) continue;
    out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** JSON text for a `jsonb` bind param, or null. */
function toJsonParam(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "object" && Object.keys(value).length === 0) return null;
  return JSON.stringify(value);
}

/**
 * Coerce one of Tracearr's numeric fields, which arrive in TWO JSON shapes.
 *
 * Most are JSON numbers, but the int64 ones — `progress_ms` and
 * `total_duration_ms` — are serialized as JSON **strings** (`"110500"`), the
 * usual way to keep a 64-bit integer safe from a float64 parser. Accepting only
 * numbers would store `progressMs` and `totalDurationMs` as NULL on nearly
 * every row, and the History page's "3m 40s of 42m" line could never render.
 * The loss is silent: `Number.isFinite("110500")` is false, so the value is
 * dropped rather than erroring.
 */
function toNumber(value: number | string | null | undefined): number | null {
  if (value == null) return null;
  // A string is the int64 encoding, not a mistake. `Number("")` is 0, so an
  // empty string has to be refused explicitly or it would read as a real zero.
  const n = typeof value === "string" ? (value.trim() === "" ? NaN : Number(value)) : value;
  return Number.isFinite(n) ? n : null;
}

/** The lookup `createCanonicalMediaLookup` makes: shared by the walk and recovery. */
export type CanonicalMediaLookup = ReturnType<typeof createCanonicalMediaLookup>;

type DeferredRecord = { record: TracearrHistoryRecord; watchedAt: Date };
type CanonicalOutcome =
  | (DeferredRecord & { mediaItemId: string })
  | (DeferredRecord & { skipped: TracearrJoinSkipReason });

/**
 * The second pass over records `resolveMediaItemId` left unresolved: look up
 * each one's canonical item (and, for an episode, its show) and resolve it
 * through `resolveByCanonicalMedia`. `complete` is false when a cancel or the
 * deadline cut the lookups short — the caller must then write none of them.
 */
async function resolveDeferredByCanonicalMedia(
  deferred: DeferredRecord[],
  lookup: CanonicalMediaLookup,
  index: TracearrJoinIndex,
  options: { signal?: AbortSignal; deadlineMs?: number },
): Promise<{ outcomes: CanonicalOutcome[]; complete: boolean }> {
  const first = await lookup.lookup(
    deferred.map(({ record }) => record.media_id!.trim()),
    options,
  );
  const resources = first.found;
  // An episode is corroborated on its show's current key, so its show is
  // looked up too.
  const showIds = deferred.flatMap(({ record }) => {
    if (record.media_type !== "episode") return [];
    const show = (resources.get(record.media_id!.trim())?.show_media_id ?? record.show_media_id)?.trim();
    return show ? [show] : [];
  });
  const second = first.complete && showIds.length > 0
    ? await lookup.lookup(showIds, options)
    : { found: new Map<string, TracearrMediaResource | null>(), complete: first.complete };
  if (!second.complete) return { outcomes: [], complete: false };

  const outcomes = deferred.map(({ record, watchedAt }): CanonicalOutcome => {
    const resource = resources.get(record.media_id!.trim());
    if (!resource) return { record, watchedAt, skipped: "unresolved" };
    const showId = (resource.show_media_id ?? record.show_media_id)?.trim();
    const resolved = resolveByCanonicalMedia(index, record, resource, record.server_id, {
      show: showId ? (second.found.get(showId) ?? null) : null,
    });
    return { record, watchedAt, ...resolved };
  });
  return { outcomes, complete: true };
}

/** Postgres `INTEGER` bounds — what every `Int` column of `WatchHistory` holds. */
const PG_INT_MIN = -2_147_483_648;
const PG_INT_MAX = 2_147_483_647;

/**
 * Guard the `Int` columns. The spec types these as integers, but a fractional
 * or out-of-range value aborts the whole INSERT — and with it the rest of the
 * page, on every retry, so the walk never gets past it. Round a fraction; drop
 * a value the column cannot hold (a runtime of weeks is a bad record, not a
 * play worth losing).
 */
export function asInt(value: number | string | null | undefined): number | null {
  const n = toNumber(value);
  if (n === null) return null;
  const rounded = Math.round(n);
  return rounded < PG_INT_MIN || rounded > PG_INT_MAX ? null : rounded;
}

/** How many of a record's `Int`-column values `asInt` drops as out of range. */
export function outOfRangeIntCount(record: TracearrHistoryRecord): number {
  return [
    record.progress_ms,
    record.duration_ms,
    record.total_duration_ms,
    record.segment_count,
    record.bitrate,
  ].filter((value) => toNumber(value) !== null && asInt(value) === null).length;
}

function asFloat(value: number | string | null | undefined): number | null {
  return toNumber(value);
}

/** A parsed timestamp, or null for a missing or unparseable one. */
function parseDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * The username to store for a play — the media server's OWN account name, not
 * Tracearr's friendly label.
 *
 * A history record's `user.username` is Tracearr's cross-server identity name,
 * which disagrees with the server's account name for most users: the same
 * person is "User A" in a record and "usernamea" in Plex's `/accounts`, and
 * `/accounts` is exactly what the NATIVE watch-history path stores. Keeping
 * the identity name would make one human two different people depending on
 * which source a server uses:
 *
 *  - `watchedByUser` lifecycle rules match on this string. Switch a server's
 *    source and every rule naming a user silently stops matching, including a
 *    rule that was PROTECTING content from a DELETE.
 *  - On a mixed setup (one server native, one Tracearr) the same person appears
 *    twice in the History page's user filter and splits the watch leaderboards.
 *
 * `UserAccount.username` is the server's own name for the account, bridged by
 * the `server_user_id` every record carries. Falls back to the identity name
 * when the account is unknown (a user removed from the server since the play),
 * and finally to "Unknown" — which is what the native Plex path stores for a
 * nameless account, so the two still group together.
 *
 * Returns HOW the name was resolved as well as the name: a fallback and a
 * bridged name merge differently on a re-delivered chain (`upsertAssignment`),
 * and the two strings can be identical for accounts whose identity label
 * matches their account name.
 */
function resolveUsername(
  record: TracearrHistoryRecord,
  accountNames?: Map<string, string>,
): { name: string; fromAccountMap: boolean } {
  const serverUserId = record.user?.server_user_id;
  const mapped = serverUserId ? accountNames?.get(serverUserId) : undefined;
  if (mapped) return { name: mapped, fromAccountMap: true };
  return {
    name: record.user?.username ?? "Unknown",
    fromAccountMap: false,
  };
}
