import { prisma } from "@/lib/db";
import { decryptRawRow } from "@/lib/secrets/stored-secrets";
import { createMediaServerClient } from "@/lib/media-server/factory";
import { logger } from "@/lib/logger";
import { reconcileWatchStateFromHistory } from "@/lib/sync/watch-reconcile";
import { syncTracearrHistory } from "@/lib/sync/sync-tracearr-history";
import {
  formatPlayCount,
  type WatchHistoryProgressReporter,
} from "@/lib/sync/watch-history-progress";
import type { MediaServerType } from "@/generated/prisma/client";
import type { DetailedWatchHistoryEntry } from "@/lib/media-server/types";
import { enqueueJob, isJobRetrying } from "@/lib/jobs/client";
import { TASK_TRACEARR_BACKFILL, MAIN_QUEUE } from "@/lib/jobs/constants";
import { markWatchHistoryEstablished } from "@/lib/media/watch-evidence";
import { emitWatchHistoryUpdated } from "./watch-history-events";

// Rows per INSERT. Each statement sends one array per column (`unnest`), so
// the bind-parameter count is fixed at 8 whatever the batch size and the only
// limit is the payload. 5,000 is ten times fewer round trips than the 500-row
// multi-VALUES statement it replaced: inside the full-replace transaction a
// 160k-play history was ~320 sequential statements, and on a database a few
// milliseconds away the round trips, not the inserts, were what ran the
// transaction toward its timeout. Locally the two shapes cost about the same
// (150k rows: 6.6–7.3 s as VALUES×500, 6.2–6.6 s as unnest×5000 — index
// maintenance dominates), so the gain is the latency, not the CPU.
const BATCH_SIZE = 5_000;

/**
 * How far behind the newest stored play an incremental refresh starts. A play
 * Plex recorded while the previous refresh's request was in flight must not
 * fall through the gap, so the overlap is re-delivered and deduplicated
 * against the stored rows instead.
 */
const INCREMENTAL_OVERLAP_MS = 60 * 60_000;

interface WatchHistorySyncOptions {
  /**
   * Append only the plays newer than the stored history instead of running
   * the full replace.
   *
   * The realtime `watch-changed` job is what asks for this. Every Plex
   * playback that ends fires one, and the full replace it used to run
   * re-fetched the server's ENTIRE history and rewrote every row of it —
   * measured on a 141k-play server: ~38 s of Plex paging plus ~7 s of
   * DELETE + INSERT, twice within three minutes on a quiet evening, each run
   * parked on the serial `MAIN_QUEUE` ahead of every sync and lifecycle job.
   * With Plex's `viewedAt>=` filter it is one request for the last hour.
   *
   * Honoured only where it is safe: a client that asserts
   * `supportsHistorySince` (Plex — its history API filters server-side), a
   * server whose history is already established, and one that holds rows to
   * resume from. Everything else — Jellyfin/Emby (a
   * per-user "played" set, not dated events, so there is nothing to filter
   * by), a first import, a server whose history was wiped — falls back to the
   * full replace, which also remains the scheduled and manual path and is
   * what reconciles plays the server has since deleted.
   */
  incremental?: boolean;
  /**
   * Reconcile `playCount`/`lastPlayedAt` for the WHOLE server afterwards, not
   * only for the items this sync wrote plays for.
   *
   * Set by the full item sync, which keeps that pass as its backstop: an item
   * whose reconcile an earlier run did not finish is repaired on the next full
   * sync. Every other caller (the realtime job, the History page's Refresh)
   * reconciles just what it wrote, and nothing when it wrote nothing — the
   * reconcile is a server-wide aggregate, and those run per finished playback.
   * The native full replace rewrites every row, so it always reconciles all.
   */
  reconcileAll?: boolean;
}

// The full-replace runs as a single interactive transaction (DELETE + all
// INSERTs) so a mid-insert failure rolls back rather than leaving the table
// empty. A large history easily exceeds Prisma's 5s default, so give the
// transaction a generous window (and a longer connection wait under load).
//
// The budget must not be smaller than the request that drives it, or the slow
// case fails in the most confusing way possible. At 500 rows per statement a
// 160k-play history is ~320 sequential round-trips inside this one transaction;
// past roughly 375ms each, the old 120s cap expired *after* the progress bar
// had climbed to nearly 100% and rolled the entire rewrite back. The streaming
// route allows 30 minutes (`MAX_SYNC_LIFETIME_MS`), so sit just under it and
// let the request's own cap — which reports itself to the user — be the thing
// that stops a runaway sync.
const TX_OPTIONS = { timeout: 25 * 60_000, maxWait: 15_000 } as const;

/**
 * Record that this sync established what was played on the server — the write
 * that lets `checkWatchHistoryCompleteness` answer play-activity criteria for
 * it again.
 *
 * Shared by both native full-replace exits, the normal one and the
 * legitimately-empty one, because "the server reports no plays" is a complete
 * and faithful answer: the fetch throws on a hard failure, so reaching either
 * exit means the question was answered. Leaving the empty case unmarked paused
 * every play-activity rule on that server forever, with nothing in the system
 * able to release it — and a server nobody watches is a real steady state, not
 * an error.
 *
 * Never called on a failed fetch, which returns earlier: the history is still
 * unknown there, and the marker must keep saying so.
 */
async function markHistoryEstablished(serverId: string): Promise<void> {
  await markWatchHistoryEstablished([serverId]);
}

export async function syncWatchHistory(
  serverId: string,
  // Optional by contract: the scheduled dispatcher and the realtime
  // `watch-changed` job both call this with no client to report to, so progress
  // must stay pure observation. Only the foreground Refresh on the History page
  // passes a reporter.
  onProgress?: WatchHistoryProgressReporter,
  /**
   * Cancels the sync. Threaded straight into the Tracearr importer (which stops
   * between pages), into the native path's fetch (which rejects mid-request),
   * and checked between the native path's write batches.
   */
  signal?: AbortSignal,
  options: WatchHistorySyncOptions = {}
): Promise<{ count: number }> {
  // Load server record
  const serverRows = await prisma.$queryRawUnsafe<
    {
      id: string;
      name: string;
      url: string;
      accessToken: string;
      type: string;
      tlsSkipVerify: boolean;
      enabled: boolean;
      userId: string;
      tracearrServerId: string | null;
    }[]
  >(
    `SELECT "id","name","url","accessToken","type","tlsSkipVerify","enabled","userId","tracearrServerId" FROM "MediaServer" WHERE "id"=$1`,
    serverId
  );

  if (serverRows.length === 0) {
    throw new Error(`MediaServer not found: ${serverId}`);
  }
  const storedServer = serverRows[0];

  if (!storedServer.enabled) {
    logger.info(
      "WatchHistory",
      `Skipping watch history sync for disabled server "${storedServer.name}"`
    );
    return { count: 0 };
  }
  // Raw SQL returns the token as stored; decrypted once the server is known to be in use.
  const server = decryptRawRow(storedServer, ["accessToken"]);

  // Watch history has two possible provenances per server, and they are
  // mutually exclusive: mapping this server to a Tracearr `server_id` replaces
  // the native full-replace below with an incremental, append/upsert import
  // from Tracearr's durable log (`sync-tracearr-history.ts`). Running both
  // would be actively destructive — the native path DELETEs every row for the
  // server before re-inserting, so it would wipe the imported Tracearr rows on
  // each run and then the importer's watermark would re-pull them.
  //
  // The mapping alone is not enough: an admin can map a server and later
  // disable (or delete) the instance. When that happens we must SKIP, not fall
  // back to the native path, because falling back is doubly destructive:
  //
  //  1. The native full-replace below DELETEs every row for the server —
  //     including the imported Tracearr rows — so a temporarily disabled
  //     instance would silently destroy the richer history it was mapped for.
  //  2. Worse, it is not self-correcting. Once those rows are gone the
  //     importer's watermark (MAX(watchedAt) WHERE source='TRACEARR') is null
  //     again, so re-enabling the instance triggers a full re-pull that APPENDS
  //     every play back alongside the NATIVE rows the fallback just wrote. The
  //     same play then exists twice, `reconcileWatchStateFromHistory` counts
  //     both, and `MediaItem.playCount` — which is monotonic and drives
  //     destructive lifecycle rules — is permanently doubled.
  //
  // Leaving the existing rows untouched is strictly better than either: the
  // history simply stops advancing until the admin re-enables the instance or
  // clears the mapping (which wipes the rows deliberately, via the server PUT).
  if (server.tracearrServerId) {
    const instance = await prisma.tracearrInstance.findFirst({
      where: { userId: server.userId, enabled: true },
      select: { id: true },
    });

    if (!instance) {
      logger.warn(
        "WatchHistory",
        `"${server.name}" is mapped to a Tracearr server but no enabled Tracearr ` +
          `instance is configured — skipping this sync and leaving the stored ` +
          `history intact. Re-enable the instance, or clear the server's ` +
          `watch-history source to go back to the server's own history.`
      );
      return { count: 0 };
    }

    logger.info(
      "WatchHistory",
      `Using Tracearr as the watch-history source for "${server.name}"`
    );
    // FORWARD pass only. Every caller of `syncWatchHistory` is either a user
    // waiting on a foreground request (the History page's Refresh) or a
    // scheduled/realtime job that should stay short — and the forward pass is
    // bounded to an hour of overlap, so it answers in seconds regardless of how
    // much history the server holds.
    //
    // The backfill is the opposite shape: a server's entire retained history,
    // ~1,600 pages at 160k plays. Running it here would put a multi-hour archive
    // walk inside a request that dies with the tab. It goes on the durable queue
    // instead, where it survives restarts and re-enqueues itself until done.
    const result = await syncTracearrHistory(serverId, {
      onProgress,
      signal,
      passes: "forward",
    });

    // Queued on EVERY Tracearr run, not only while the archive walk is pending.
    //
    // The task does double duty: while the walk is unfinished it takes another
    // slice, and once it is finished it runs the re-added-item recovery pass.
    // Gating this on `backfillPending` made that second job unreachable —
    // `backfillPending` latches false forever once the walk completes, so no
    // backfill job was ever enqueued again and the recovery pass ran exactly
    // once per server, in the very slice that finished the walk, before any
    // re-add it exists to repair could have happened.
    //
    // jobKey-deduped, so repeated Refreshes collapse onto one queued run rather
    // than stacking one per click, and a completed-backfill run is cheap: it
    // walks nothing and the recovery pass costs one indexed query when there
    // are no recent additions.
    //
    // Except while that job is backing off after a failure: a keyed enqueue
    // resets graphile-worker's attempts and run_at, so enqueueing on every
    // forward sync re-ran a failing slice (and its join-index build) on every
    // play instead of letting the backoff and `maxAttempts` apply.
    const backfillKey = `tracearr-backfill:${serverId}`;
    if (!(await isJobRetrying(backfillKey))) {
      await enqueueJob(
        TASK_TRACEARR_BACKFILL,
        { serverId },
        {
          jobKey: backfillKey,
          queueName: MAIN_QUEUE,
          maxAttempts: 3,
        },
      );
    }

    // The importer reconciles the items it wrote plays for. After a full item
    // sync (`reconcileAll`) the whole server is reconciled too, even when
    // nothing was imported — a steady-state forward pass usually imports
    // nothing, and the full sync relies on this pass as the backstop that
    // repairs every item's play state. Non-fatal, as everywhere else: the rows
    // are already committed.
    if (options.reconcileAll) {
      try {
        await reconcileWatchStateFromHistory(serverId);
      } catch (error) {
        logger.warn(
          "WatchHistory",
          `Failed to reconcile play state after the Tracearr sync for "${server.name}"`,
          { error: String(error) }
        );
      }
    }

    // Tell open pages the stored plays changed. Emitted from here, not from the
    // callers, so every entry point is covered: the scheduled/realtime job, the
    // History page's foreground Refresh (whose NDJSON progress reaches only the
    // tab that started it), and the full sync's inline pass. Only when rows
    // actually landed — a no-op sync should not cost every open tab a refetch.
    if (result.count > 0) {
      await emitWatchHistoryUpdated(serverId);
    }

    return { count: result.count };
  }

  logger.debug(
    "WatchHistory",
    `Using native watch history for "${server.name}"`
  );

  const client = createMediaServerClient(
    server.type as MediaServerType,
    server.url,
    server.accessToken,
    { skipTlsVerify: server.tlsSkipVerify }
  );

  logger.info(
    "WatchHistory",
    `Fetching detailed watch history from "${server.name}"...`
  );

  // Indeterminate on purpose: the fetch is a single server-wide scan with no
  // observable sub-steps, so the honest report is which server is being waited
  // on, not how far through it we are. The total only exists once it returns.
  onProgress?.({
    imported: 0,
    detail: `Fetching watch history from ${server.name}…`,
  });

  // A fetch failure must NOT reach the destructive full-replace below: the
  // client throws on a hard failure so we can skip the wipe (an empty array
  // here therefore means the server genuinely reported no plays).
  // Null means "do the full replace" — see `WatchHistorySyncOptions`.
  const incrementalSince =
    options.incremental && client.supportsHistorySince
      ? await resolveIncrementalSince(serverId)
      : null;

  let entries: Awaited<ReturnType<typeof client.getDetailedWatchHistory>>;
  try {
    entries = await client.getDetailedWatchHistory({
      ...(incrementalSince ? { since: incrementalSince } : {}),
      signal,
    });
  } catch (error) {
    // Cancelled during the fetch: nothing has been written, so stop the same
    // way a cancel during the write loop does (thrown — the callers treat it
    // as a Stop, not as an unreachable server).
    if (signal?.aborted) {
      throw new Error("Watch history sync cancelled");
    }
    logger.warn(
      "WatchHistory",
      `Skipping watch history sync for "${server.name}" — fetch failed; leaving existing history intact`,
      { error: String(error) }
    );
    return { count: 0 };
  }
  logger.info(
    "WatchHistory",
    incrementalSince
      ? `Got ${entries.length} play events from "${server.name}" since ${incrementalSince.toISOString()}`
      : `Got ${entries.length} play events from "${server.name}"`
  );

  if (incrementalSince) {
    const { count, mediaItemIds } = await appendNewEntries(serverId, server.name, entries, incrementalSince);
    await markHistoryEstablished(serverId);
    logger.info(
      "WatchHistory",
      `Appended ${count} new watch history entries for "${server.name}"`
    );
    // Nothing appended means nothing to reconcile or announce: this runs per
    // finished playback. Only the items that gained a play are reconciled —
    // every other item's rows are exactly as the last reconcile left them —
    // unless the caller asked for the whole server.
    if (count > 0 || options.reconcileAll) {
      await reconcileAfterNativeWrite(
        serverId,
        server.name,
        options.reconcileAll ? undefined : mediaItemIds,
      );
    }
    if (count > 0) {
      await emitWatchHistoryUpdated(serverId);
    }
    return { count };
  }

  if (entries.length === 0) {
    // Still clear old records in case items were removed
    await prisma.$transaction(async (tx) => {
      await lockServerHistory(tx, serverId);
      await tx.$executeRawUnsafe(
        `DELETE FROM "WatchHistory" WHERE "mediaServerId"=$1`,
        serverId
      );
    }, TX_OPTIONS);
    // ...and release the marker here too. This is a SUCCESSFUL full replace —
    // the fetch threw on a hard failure above, so reaching here means the
    // server genuinely reports no plays, which is a complete and faithful
    // record of its history. Returning early without clearing left a server
    // switched Tracearr → native whose native history is legitimately empty
    // (a fresh Plex, or Jellyfin degrading to a per-user response) marked
    // un-evidenced FOREVER, silently pausing every `watchedByUser` rule set
    // scoped to it with nothing that could ever release it.
    await markHistoryEstablished(serverId);
    return { count: 0 };
  }

  // Build a lookup from ratingKey -> mediaItemId for this server's items
  const mediaItems = await prisma.$queryRawUnsafe<
    { id: string; ratingKey: string; libraryKey: string }[]
  >(
    `SELECT mi."id", mi."ratingKey", l."key" AS "libraryKey" FROM "MediaItem" mi
     JOIN "Library" l ON mi."libraryId" = l."id"
     WHERE l."mediaServerId"=$1`,
    serverId
  );

  const resolver = ratingKeyResolver(mediaItems);

  // Dedupe entries in memory before inserting. There is no DB unique constraint
  // on WatchHistory (intentional), so identical play events from the source
  // (same item, user, and watchedAt) would otherwise become duplicate rows.
  //
  // Only TIMESTAMPED entries are deduped. An entry with no `watchedAt` is not a
  // repeat of another one — it is how a server that reports a play COUNT
  // without per-play timestamps represents one of those plays. Jellyfin and
  // Emby do exactly that: `getDetailedWatchHistory` emits `UserData.PlayCount`
  // entries per item/user and only the first carries `LastPlayedDate`, so a
  // key of `ratingKey|username|(watchedAt ?? "")` collapsed all the undated
  // ones into a single row and an item played five times stored two — capping
  // `playCount` at 2 per user everywhere it is read (the Play Count column,
  // the hover card, and `playCount` lifecycle rules), while the per-item
  // history panel, which queries the server live, still showed five.
  const seen = new Set<string>();
  const dedupedEntries: typeof entries = [];
  for (const entry of entries) {
    if (entry.watchedAt) {
      const key = `${entry.ratingKey}|${entry.username}|${entry.watchedAt}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    dedupedEntries.push(entry);
  }

  // Batch insert new records
  let insertedCount = 0;

  // Wrap the full-replace DELETE and all batch INSERTs in a single transaction
  // so a mid-insert failure rolls back instead of leaving the table empty
  // (the previous out-of-transaction version permanently wiped history on any
  // insert error until the next successful sync).
  await prisma.$transaction(async (tx) => {
    await lockServerHistory(tx, serverId);
    // Full replace: delete existing watch history for this server
    await tx.$executeRawUnsafe(
      `DELETE FROM "WatchHistory" WHERE "mediaServerId"=$1`,
      serverId
    );

    for (let i = 0; i < dedupedEntries.length; i += BATCH_SIZE) {
      // Cancelled mid-write. Throwing (rather than breaking) is deliberate
      // here and the opposite of the Tracearr path's break: this loop runs
      // inside the full-replace transaction, which has ALREADY deleted the
      // server's rows. Breaking would commit a partially-rewritten history and
      // silently lose plays; throwing rolls the whole transaction back, so a
      // cancelled native sync leaves the previous history exactly as it was.
      if (signal?.aborted) {
        throw new Error("Watch history sync cancelled");
      }

      const batch = dedupedEntries.slice(i, i + BATCH_SIZE);
      const rows: NativeRow[] = [];
      for (const entry of batch) {
        const mediaItemId = resolver.resolve(entry);
        if (!mediaItemId) continue;
        rows.push({ mediaItemId, entry });
      }

      // No setImmediate yield between batches: the awaited DB round-trip
      // already yields the event loop, and an extra macrotask only burns the
      // interactive-transaction timeout budget.
      insertedCount += await insertNativeRows(tx, serverId, rows);

      // The one place in a watch-history sync where a real percentage is
      // honest: `getDetailedWatchHistory()` has already returned, so the
      // denominator is a counted set of play events rather than a guess at how
      // much history a server holds.
      //
      // Measured over entries CONSUMED, not rows written: an entry whose
      // ratingKey matches no MediaItem is still work done, so counting rows
      // would stall the bar on a server with unmatched plays and never reach 1.
      const processed = Math.min(i + BATCH_SIZE, dedupedEntries.length);
      onProgress?.({
        imported: insertedCount,
        fraction: processed / dedupedEntries.length,
        detail: `Stored ${insertedCount.toLocaleString()} of ${formatPlayCount(
          dedupedEntries.length
        )}`,
      });
    }
  }, TX_OPTIONS);

  await markHistoryEstablished(serverId);

  warnAmbiguousSkipped(resolver.ambiguousSkipped, server.name);
  logger.info(
    "WatchHistory",
    `Synced ${insertedCount} watch history entries for "${server.name}" ` +
      `(${dedupedEntries.length - insertedCount} unmatched, ` +
      `${entries.length - dedupedEntries.length} duplicates removed)`
  );

  // Push the freshly stored history into `MediaItem.playCount`/`lastPlayedAt`.
  // Those columns are what the rule and query engines read (`lastPlayedAt`, and
  // the `seriesLastPlayedAt` aggregate rolled up from it), but the item sync
  // derives them from account-scoped server metadata — so a play by any other
  // user on the server landed in `WatchHistory` and nowhere else. Non-fatal:
  // the history rows are already committed, so a failure here is corrected by
  // the next sync rather than being worth failing the whole run over.
  await reconcileAfterNativeWrite(serverId, server.name);

  // Tell open pages the stored plays changed. Emitted from here, not from the
  // callers, so every entry point is covered: the scheduled/realtime job, the
  // History page's foreground Refresh (whose NDJSON progress reaches only the
  // tab that started it), and the full sync's inline pass. Only when rows
  // actually landed — a no-op sync should not cost every open tab a refetch.
  if (insertedCount > 0) {
    await emitWatchHistoryUpdated(serverId);
  }

  return { count: insertedCount };
}

async function reconcileAfterNativeWrite(
  serverId: string,
  serverName: string,
  /** Reconcile only these items; omitted, the whole server. */
  mediaItemIds?: string[],
): Promise<void> {
  try {
    if (mediaItemIds) await reconcileWatchStateFromHistory(serverId, { mediaItemIds });
    else await reconcileWatchStateFromHistory(serverId);
  } catch (error) {
    logger.warn(
      "WatchHistory",
      `Failed to reconcile play state from watch history for "${serverName}"`,
      { error: String(error) }
    );
  }
}

/**
 * Where an incremental refresh should start, or `null` for a full replace.
 *
 * Derived from the rows rather than a persisted cursor, like the Tracearr
 * importer's boundaries: the record of what was imported and the point that
 * resumes it cannot then disagree. `watchHistorySyncedAt` is checked too —
 * rows can exist on a server whose evidence has been withdrawn, and an
 * append on top of a history nobody vouches for would leave it that way.
 */
async function resolveIncrementalSince(serverId: string): Promise<Date | null> {
  const rows = await prisma.$queryRawUnsafe<
    { establishedAt: Date | null; newest: Date | null }[]
  >(
    `SELECT ms."watchHistorySyncedAt" AS "establishedAt",
            (SELECT MAX(wh."watchedAt") FROM "WatchHistory" wh WHERE wh."mediaServerId" = ms."id") AS "newest"
       FROM "MediaServer" ms
      WHERE ms."id" = $1`,
    serverId
  );
  const row = rows[0];
  if (!row?.establishedAt || !row.newest) return null;
  return new Date(new Date(row.newest).getTime() - INCREMENTAL_OVERLAP_MS);
}

/**
 * Store the entries not already present, without touching existing rows.
 *
 * Identity is the same `item + user + watchedAt` the full replace dedups on,
 * checked against the rows stored at or after `since` (the overlap window,
 * so the set is small). Undated entries are skipped: they cannot be told
 * apart from a stored one, and Plex — the only server this path runs for —
 * always dates a play.
 */
async function appendNewEntries(
  serverId: string,
  serverName: string,
  entries: DetailedWatchHistoryEntry[],
  since: Date
): Promise<{ count: number; mediaItemIds: string[] }> {
  // Fail closed on the server's filter: a play older than `since` in the
  // response means the `viewedAt>=` parameter was not honoured (a proxy that
  // re-encodes the query, a build without the filter), and appending the
  // whole history it returned would duplicate every stored play. Undated
  // entries are dropped for the same reason — they cannot be deduplicated.
  const sinceMs = since.getTime();
  const dated = entries.filter(
    (e) => e.watchedAt && new Date(e.watchedAt).getTime() >= sinceMs
  );
  if (dated.length === 0) return { count: 0, mediaItemIds: [] };

  const ratingKeys = [...new Set(dated.map((e) => e.ratingKey))];
  const mediaItems = await prisma.$queryRawUnsafe<
    { id: string; ratingKey: string; libraryKey: string }[]
  >(
    `SELECT mi."id", mi."ratingKey", l."key" AS "libraryKey" FROM "MediaItem" mi
     JOIN "Library" l ON mi."libraryId" = l."id"
     WHERE l."mediaServerId" = $1 AND mi."ratingKey" = ANY($2::text[])`,
    serverId,
    ratingKeys
  );
  const resolver = ratingKeyResolver(mediaItems);

  // The read-then-append runs under the same per-server lock as the full
  // replace. That one runs in a request (the History page's Refresh), outside
  // the serial job queue, so without the lock it could DELETE + re-INSERT the
  // history between this read and this append and the same play would land
  // twice — inflating `playCount`, which is monotonic and never walked back.
  return prisma.$transaction(async (tx) => {
    await lockServerHistory(tx, serverId);

    const existing = await tx.$queryRawUnsafe<
      { mediaItemId: string; serverUsername: string; watchedAt: Date }[]
    >(
      `SELECT "mediaItemId", "serverUsername", "watchedAt" FROM "WatchHistory"
       WHERE "mediaServerId" = $1 AND "watchedAt" >= $2`,
      serverId,
      since
    );
    const seen = new Set(
      existing.map((r) => `${r.mediaItemId}|${r.serverUsername}|${new Date(r.watchedAt).toISOString()}`)
    );

    const fresh: NativeRow[] = [];
    for (const entry of dated) {
      const mediaItemId = resolver.resolve(entry);
      if (!mediaItemId) continue;
      const key = `${mediaItemId}|${entry.username}|${new Date(entry.watchedAt!).toISOString()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      fresh.push({ mediaItemId, entry });
    }

    let inserted = 0;
    for (let i = 0; i < fresh.length; i += BATCH_SIZE) {
      inserted += await insertNativeRows(tx, serverId, fresh.slice(i, i + BATCH_SIZE));
    }
    warnAmbiguousSkipped(resolver.ambiguousSkipped, serverName);
    return { count: inserted, mediaItemIds: [...new Set(fresh.map((row) => row.mediaItemId))] };
  }, TX_OPTIONS);
}

/**
 * Places a history entry on one of the server's `MediaItem`s by rating key.
 *
 * A rating key is unique only within a library (`@@unique([libraryId,
 * ratingKey])`), so one server can hold the same key in two. A plain
 * key → id map let whichever row came last take every play for that key —
 * plays filed on the wrong item, feeding the monotonic `playCount` /
 * `lastPlayedAt` that never walk back. An ambiguous key is placed by the
 * library section the entry names (Plex history carries one) and otherwise
 * skipped, as the incremental item sync and the Tracearr join do.
 */
function ratingKeyResolver(items: { id: string; ratingKey: string; libraryKey: string }[]) {
  const byKey = new Map<string, { id: string; libraryKey: string }[]>();
  for (const item of items) {
    const list = byKey.get(item.ratingKey);
    if (list) list.push(item);
    else byKey.set(item.ratingKey, [item]);
  }
  const ambiguousSkipped = new Set<string>();
  return {
    resolve(entry: Pick<DetailedWatchHistoryEntry, "ratingKey" | "librarySectionId">): string | undefined {
      const candidates = byKey.get(entry.ratingKey);
      if (!candidates) return undefined;
      if (candidates.length === 1) return candidates[0].id;
      // `Library.key` is unique per server, so at most one candidate matches.
      const inSection = entry.librarySectionId
        ? candidates.find((c) => c.libraryKey === entry.librarySectionId)
        : undefined;
      if (!inSection) ambiguousSkipped.add(entry.ratingKey);
      return inSection?.id;
    },
    ambiguousSkipped,
  };
}

function warnAmbiguousSkipped(ratingKeys: Set<string>, serverName: string): void {
  if (ratingKeys.size === 0) return;
  logger.warn(
    "WatchHistory",
    `Skipped plays for ${ratingKeys.size} rating key(s) on "${serverName}" that more than one ` +
      `library holds, where the play named none of those libraries`,
    { ratingKeys: [...ratingKeys].slice(0, 20) }
  );
}

type RawWriter = Pick<typeof prisma, "$executeRawUnsafe">;

interface NativeRow {
  mediaItemId: string;
  entry: {
    username: string;
    watchedAt: string | null;
    deviceName: string | null;
    platform: string | null;
  };
}

/**
 * Serialises every writer of one server's native history. Transaction-scoped
 * (released on commit or rollback), keyed per server so two servers never
 * wait on each other. Both the full replace and the incremental append take
 * it; see `appendNewEntries` for the race it closes.
 */
async function lockServerHistory(db: RawWriter, serverId: string): Promise<void> {
  await db.$executeRawUnsafe(
    `SELECT pg_advisory_xact_lock(hashtext('watch-history:' || $1))`,
    serverId
  );
}

/**
 * One INSERT of native play rows, one array parameter per column. The single
 * column list both the full replace and the incremental append write through,
 * so a column added to one path cannot go missing from the other.
 *
 * Timestamps travel as ISO-8601 text cast to `timestamp(3)`: Prisma stores a
 * `DateTime` as UTC in a column without a time zone, and a `timestamp` cast
 * ignores the `Z`, so the stored wall-clock value is the UTC instant whatever
 * the session's `TimeZone` — the same value the old per-row Date parameters
 * produced.
 */
async function insertNativeRows(db: RawWriter, serverId: string, rows: NativeRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const { randomUUID } = await import("crypto");
  const ids: string[] = [];
  const mediaItemIds: string[] = [];
  const usernames: string[] = [];
  const watchedAts: (string | null)[] = [];
  const deviceNames: (string | null)[] = [];
  const platforms: (string | null)[] = [];
  for (const { mediaItemId, entry } of rows) {
    ids.push(randomUUID());
    mediaItemIds.push(mediaItemId);
    usernames.push(entry.username);
    watchedAts.push(entry.watchedAt ? new Date(entry.watchedAt).toISOString() : null);
    deviceNames.push(entry.deviceName);
    platforms.push(entry.platform);
  }
  await db.$executeRawUnsafe(
    `INSERT INTO "WatchHistory" ("id","mediaItemId","mediaServerId","serverUsername","watchedAt","deviceName","platform","createdAt")
     SELECT u."id", u."mediaItemId", $2, u."serverUsername", u."watchedAt", u."deviceName", u."platform", $8::timestamp(3)
       FROM unnest($1::text[], $3::text[], $4::text[], $5::timestamp(3)[], $6::text[], $7::text[])
            AS u("id", "mediaItemId", "serverUsername", "watchedAt", "deviceName", "platform")`,
    ids,
    serverId,
    mediaItemIds,
    usernames,
    watchedAts,
    deviceNames,
    platforms,
    new Date().toISOString()
  );
  return rows.length;
}
