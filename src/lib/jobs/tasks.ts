import type { Task, TaskList } from "graphile-worker";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { eventBus } from "@/lib/events/event-bus";
import { syncMediaServer } from "@/lib/sync/sync-server";
import { syncWatchHistory } from "@/lib/sync/sync-watch-history";
import { syncMediaServerItems } from "@/lib/sync/sync-incremental";
import { invalidateMediaCaches } from "@/lib/cache/invalidate";
import { emitWatchHistoryUpdated } from "@/lib/sync/watch-history-events";
import { processLifecycleRules, executeLifecycleActions } from "@/lib/lifecycle/processor";
import { createBackup, getBackupPassphrase, pruneBackups } from "@/lib/backup/backup-service";
import { archiveLogs } from "@/lib/logs/archive";
import { pruneImageCache } from "@/lib/image-cache/image-cache";
import { dispatchScheduledJobs } from "@/lib/jobs/dispatch";
import { enqueueJob, withExclusiveLock } from "@/lib/jobs/client";
import {
  TASK_DISPATCH,
  TASK_SYNC_SERVER,
  TASK_SYNC_WATCH_HISTORY,
  TASK_TRACEARR_BACKFILL,
  TASK_SYNC_INCREMENTAL,
  TASK_LIFECYCLE_DETECTION,
  TASK_LIFECYCLE_EXECUTION,
  TASK_SCHEDULED_BACKUP,
  TASK_ARCHIVE_LOGS,
  TASK_CLEANUP_ACTIONS,
  TASK_PRUNE_IMAGE_CACHE,
  MAIN_QUEUE,
  type SyncServerPayload,
  type SyncWatchHistoryPayload,
  type SyncIncrementalPayload,
  type UserPayload,
  type LifecycleExecutionPayload,
} from "@/lib/jobs/constants";
import { syncTracearrHistory } from "@/lib/sync/sync-tracearr-history";
import { recoverHistoryForNewItems } from "@/lib/sync/tracearr-backfill-additions";
import { watchForCancel } from "@/lib/sync/cancel-watch";
import { closeDeadSyncJobs } from "@/lib/sync/cleanup-orphaned-syncs";

/** Remove completed/failed lifecycle actions older than the retention window. */
export async function cleanupOldActions(): Promise<void> {
  // Orphaned PENDING actions whose media item was purged from the DB (the FK is
  // SetNull, so mediaItemId goes null) can never execute and are never swept by the
  // retention pass below — garbage-collect them unconditionally, even when retention
  // is set to "keep forever".
  const orphans = await prisma.lifecycleAction.deleteMany({
    where: { status: "PENDING", mediaItemId: null },
  });
  if (orphans.count > 0) {
    logger.info("Jobs", `Action cleanup: removed ${orphans.count} orphaned pending actions (media item no longer exists)`);
  }

  const settings = await prisma.appSettings.findFirst({
    select: { actionHistoryRetentionDays: true },
  });
  const retentionDays = settings?.actionHistoryRetentionDays ?? 30;
  if (retentionDays === 0) return; // 0 = keep forever

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);

  // Aged by when the action RAN, not when it was scheduled. The executor
  // completes an action by updating its PENDING row, so `createdAt` is the
  // detection run that scheduled it — `actionDelayDays` (up to 365) earlier.
  // Keyed on it, every action of a rule set whose delay is at least the
  // retention ("delete 30 days after it matches" against the default 30) would
  // be purged within 15 minutes of running: its history row, the failure the
  // user should see and retry, the bytes the deletion stats count, and the
  // completed row that stops a non-destructive action re-firing. Only a row
  // that never recorded a run time falls back to `createdAt`.
  const deleted = await prisma.lifecycleAction.deleteMany({
    where: {
      status: { not: "PENDING" },
      OR: [
        { executedAt: { lt: cutoff } },
        { executedAt: null, createdAt: { lt: cutoff } },
      ],
    },
  });

  if (deleted.count > 0) {
    logger.info("Jobs", `Action cleanup: removed ${deleted.count} entries older than ${retentionDays} days`);
  }
}

/** Sync jobs always kept per server, however old: the recent history every status surface reads. */
export const SYNC_JOB_KEEP_PER_SERVER = 50;
/** Sync jobs younger than this are kept whatever their number. */
export const SYNC_JOB_RETENTION_DAYS = 30;

/**
 * Drop finished sync jobs that are both old and beyond each server's newest
 * `SYNC_JOB_KEEP_PER_SERVER`. Unpruned, every reader of the table —
 * `/api/sync/status` sorts the recent finished jobs, the server list reads
 * each server's newest — works over a history that only ever grows (a sync
 * per server per scheduled run, plus one per library change that falls
 * back, plus every manual one). A PENDING or RUNNING row is never
 * touched: it is a sync someone is waiting on.
 */
export async function pruneSyncJobs(now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - SYNC_JOB_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const removed = await prisma.$executeRawUnsafe(
    `DELETE FROM "SyncJob" s
      USING (
        SELECT "id", "startedAt", "status",
               ROW_NUMBER() OVER (PARTITION BY "mediaServerId" ORDER BY "startedAt" DESC, "id" DESC) AS "rank"
          FROM "SyncJob"
      ) ranked
      WHERE s."id" = ranked."id"
        AND ranked."rank" > $1
        AND ranked."startedAt" < $2
        AND ranked."status"::text NOT IN ('PENDING', 'RUNNING')`,
    SYNC_JOB_KEEP_PER_SERVER,
    cutoff,
  );
  if (removed > 0) {
    logger.info("Jobs", `Sync job cleanup: removed ${removed} finished job(s) older than ${SYNC_JOB_RETENTION_DAYS} days`);
  }
  return removed;
}

/** Create a database backup and prune old ones to the configured retention count. */
export async function runScheduledBackup(): Promise<void> {
  const settings = await prisma.appSettings.findFirst({
    select: { backupRetentionCount: true },
  });
  // Without a passphrase the credentials in the file stay encrypted under this
  // install's key; `createBackup` warns when it has neither.
  await createBackup(await getBackupPassphrase());
  await pruneBackups(settings?.backupRetentionCount ?? 7);
  logger.info("Jobs", "Scheduled backup completed");
}

const dispatch: Task = async () => {
  await dispatchScheduledJobs();
};

const syncServer: Task = async (payload) => {
  const { serverId, libraryKey, skipWatchHistory, trigger, syncJobId } = payload as SyncServerPayload;

  // Skip if a sync is already in progress for this server (belt-and-suspenders
  // alongside the queue serialization and the sync engine's own semaphore).
  // RUNNING only: a PENDING row is a queued sync waiting for its job — usually
  // this very job, whose row the sync route created at enqueue time — and the
  // run below claims it. Counting PENDING here would make every such job skip
  // itself. A RUNNING row whose run has died (its terminal write threw) is
  // closed first: counted, it would skip every later sync of the server until
  // a restart.
  await closeDeadSyncJobs(serverId);
  const running = await prisma.syncJob.findFirst({
    where: { mediaServerId: serverId, status: "RUNNING" },
    select: { id: true },
  });
  if (running) {
    logger.info(
      "Jobs",
      `Skipping sync for server ${serverId} (${trigger ?? "trigger not recorded"}) — already running`,
    );
    // A row the sync route created for this job would otherwise stay PENDING
    // with nothing left to claim it, and a PENDING row makes every Sync button
    // answer as though a sync were queued.
    if (syncJobId) {
      const closed = await prisma.syncJob.updateMany({
        where: { id: syncJobId, status: "PENDING" },
        data: { status: "FAILED", completedAt: new Date(), error: "Another sync of this server was already running" },
      });
      // The pages showing the queued row poll only while pushes are not
      // arriving, so its end has to be announced like any other sync's.
      if (closed.count > 0) {
        const server = await prisma.mediaServer.findUnique({ where: { id: serverId }, select: { userId: true } });
        if (server) eventBus.emit({ type: "sync:failed", userId: server.userId, meta: { serverId } });
      }
    }
    return;
  }

  // The trigger rides along so the sync's own "Starting sync" line says why it
  // ran — the job payload is the only place that knowledge survives the hop
  // through the queue. A payload without a `syncJobId` may have replaced a
  // requested sync's under the same jobKey, so only this queued run may adopt
  // the row that request left unclaimed (see `claimSyncJob`).
  await syncMediaServer(serverId, libraryKey, {
    ...(skipWatchHistory ? { skipWatchHistory: true } : {}),
    ...(trigger ? { trigger } : {}),
    ...(syncJobId ? { syncJobId } : { adoptUnclaimedRow: true }),
  });
};

/**
 * How long one backfill slice may run.
 *
 * Bounded below by the per-run cost of `buildTracearrJoinIndex`, which loads
 * every candidate item on the server: slice too finely and each run re-pays
 * that before importing anything. Bounded above by `MAIN_QUEUE` being serial —
 * syncs and lifecycle runs queue behind this.
 */
const TRACEARR_BACKFILL_SLICE_MS = 5 * 60_000;

const syncWatchHistoryTask: Task = async (payload) => {
  const { serverId, incremental = false } = payload as SyncWatchHistoryPayload;

  // A full sync already refreshes watch history — if one is running/queued for
  // this server, skip the standalone refresh to avoid redundant work. A
  // RUNNING row whose run has died covers nothing, so it is closed first.
  await closeDeadSyncJobs(serverId);
  const running = await prisma.syncJob.findFirst({
    where: { mediaServerId: serverId, status: { in: ["RUNNING", "PENDING"] } },
    select: { id: true },
  });
  if (running) {
    logger.info("Jobs", `Skipping watch-history refresh for server ${serverId} — full sync in progress`);
    return;
  }

  // The realtime manager enqueues this per finished playback with
  // `incremental`, so it appends only the plays since the last one rather than
  // re-importing the server's whole history (see `WatchHistorySyncOptions`).
  // Without the flag — `/api/sync/by-type`'s deferred refresh — it is the full
  // replace, which is what reconciles plays the server has since deleted.
  const { count } = await syncWatchHistory(serverId, undefined, undefined, { incremental });
  // Watch-history-derived caches (filters, stats) must drop so listings reflect
  // the fresh play data instead of waiting out the TTL. An incremental run that
  // appended nothing changed nothing, and it fires per playback, so it keeps
  // every cached listing; a full replace may have removed rows even at count 0.
  if (count > 0 || !incremental) invalidateMediaCaches();
  logger.info("Jobs", `Watch-history refresh for server ${serverId} synced ${count} entries`);
};

/**
 * How long a PENDING SyncJob row counts as "a requested sync is waiting".
 * Bounded so a row whose job was lost (nothing claims it) cannot shrink every
 * later backfill slice to one page forever.
 */
const REQUESTED_SYNC_WAIT_WINDOW_MS = 60 * 60_000;

/**
 * Is a sync someone asked for queued behind this job? The sync route creates
 * its PENDING row at enqueue time, and nothing else leaves one behind while a
 * MAIN_QUEUE job runs (the queue is serial), so a recent PENDING row is exactly
 * that signal.
 */
async function requestedSyncWaiting(): Promise<boolean> {
  const waiting = await prisma.syncJob.findFirst({
    where: {
      status: "PENDING",
      startedAt: { gte: new Date(Date.now() - REQUESTED_SYNC_WAIT_WINDOW_MS) },
    },
    select: { id: true },
  });
  return waiting !== null;
}

/**
 * One time-sliced slice of a server's Tracearr history backfill.
 *
 * Tracearr serves history newest-first, so importing a server's archive means
 * walking backwards page by page — ~1,600 pages for a 160k-play library. That
 * cannot live in a request (it dies with the tab, and the progress stream caps
 * at 30 minutes) and it cannot be one long job either, because `MAIN_QUEUE` is
 * serial and an hours-long job would block every sync and lifecycle run behind
 * it.
 *
 * So each run takes a bounded slice and re-enqueues itself if there is more to
 * do. All the resume state lives in the database — the imported rows establish
 * the boundary and `MediaServer.tracearrBackfillComplete` records whether the
 * walk ever reached the end — so a slice that dies to a restart, a deploy or a
 * crash simply picks up from the oldest play it managed to import.
 */
const tracearrBackfill: Task = async (payload) => {
  const { serverId } = payload as SyncWatchHistoryPayload;

  // One backfill slice at a time, across every server and process. MAIN_QUEUE
  // already serialises the worker's jobs, but a second worker (another replica,
  // or a restart that recovered a stale lock) would walk alongside it, and two
  // walks share one Tracearr rate-limit budget and one live readout. A slice
  // that finds the lock held steps aside and tries again shortly.
  const locked = await withExclusiveLock(TRACEARR_BACKFILL_LOCK, (lockLost) =>
    runTracearrBackfillSlice(serverId, lockLost),
  );
  if (!locked.acquired) {
    logger.info(
      "Jobs",
      `Tracearr backfill for server ${serverId} waits: another backfill slice is running`,
    );
    const queued = await enqueueJob(
      TASK_TRACEARR_BACKFILL,
      { serverId },
      {
        jobKey: `tracearr-backfill:${serverId}`,
        queueName: MAIN_QUEUE,
        maxAttempts: 3,
        runAt: new Date(Date.now() + TRACEARR_BACKFILL_LOCK_RETRY_MS),
      },
    );
    // Returning normally would complete this job with nothing queued behind
    // it, and the walk would sit idle until a sync queued it again. Throw, so
    // graphile-worker retries this one with its backoff.
    if (!queued) {
      throw new Error(
        `Tracearr backfill for server ${serverId} could not be queued to retry after the ` +
          `backfill lock was busy — letting the worker retry it`,
      );
    }
  }
};

/** The advisory lock every backfill slice holds while it runs. */
const TRACEARR_BACKFILL_LOCK = "librariarr:tracearr-backfill";
/** How long a slice that found the lock held waits before trying again. */
const TRACEARR_BACKFILL_LOCK_RETRY_MS = 60_000;

async function runTracearrBackfillSlice(serverId: string, lockLost: AbortSignal): Promise<void> {
  // A slice holds the serial MAIN_QUEUE for up to five minutes, and a running
  // job cannot be pre-empted. So the slice watches for a requested sync and
  // ends itself at its next page boundary instead — the same resumable stop as
  // a spent deadline, after which the requested sync (higher priority) runs
  // and this re-enqueued slice follows it.
  const waitingSync = watchForCancel(requestedSyncWaiting);
  let result: Awaited<ReturnType<typeof syncTracearrHistory>>;
  try {
    result = await syncTracearrHistory(serverId, {
      passes: "backfill",
      deadlineMs: Date.now() + TRACEARR_BACKFILL_SLICE_MS,
      // A lost backfill lock ends the slice at its next page boundary too: past
      // it, another slice may be walking.
      yieldTo: () => waitingSync.signal.aborted || lockLost.aborted,
    });
  } finally {
    waitingSync.stop();
  }

  // Re-import the plays of items that left the library and came back — their
  // `WatchHistory` was cascade-deleted with the old row, so they read as never
  // watched, which is what arms the destructive "not played in N months" rules.
  //
  // Only once the archive walk is finished. The walk is the priority: it is the
  // pass that has a deadline and a resume boundary, and these are one request
  // per item against the same rolling rate limit, so running them alongside it
  // would spend the slice and the limiter's budget on the smaller problem.
  //
  // Best-effort by design. A failure here must not fail a slice whose imported
  // rows are already committed — graphile-worker would retry the whole job, and
  // the recovery's own candidacy is re-derived from the rows on the next run
  // anyway, so there is nothing to lose by simply logging it.
  if (!result.backfillPending) {
    try {
      // The slice that just finished the walk built a join index; reuse it
      // rather than load every item on the server a second time.
      if (result.joinIndex) await recoverHistoryForNewItems(serverId, { joinIndex: result.joinIndex });
      else await recoverHistoryForNewItems(serverId);
    } catch (error) {
      logger.warn(
        "Jobs",
        `Tracearr history recovery for recently added items on server ${serverId} failed`,
        { error: String(error) },
      );
    }
  }

  // Watch-history-derived caches (filters, stats) must drop so listings reflect
  // the newly imported plays instead of waiting out the TTL.
  invalidateMediaCaches();
  // Once per slice (so ~once every 5 minutes over a multi-hour walk), tell open
  // pages the play data moved. `tracearr:import-progress` fires per page but
  // only drives the "still importing" notice; this is what makes the rows,
  // stats and dashboard actually reflect an import in flight.
  await emitWatchHistoryUpdated(serverId);

  if (!result.backfillPending) {
    logger.info(
      "Jobs",
      `Tracearr backfill for server ${serverId} is complete (${result.count} row(s) this slice)`,
    );
    return;
  }

  // Tracearr has no plays at all for this mapping — the walk is "exhausted"
  // having seen nothing, which deliberately does not mark the backfill
  // complete. Re-enqueueing would ask the same empty question again at once,
  // forever, holding MAIN_QUEUE and refetching every open tab each time. Stop
  // here; the next watch-history sync enqueues another slice, so plays that
  // appear later are still picked up.
  if (result.backfillOutcome === "exhausted") {
    logger.info(
      "Jobs",
      `Tracearr backfill for server ${serverId} found no history to import — ` +
        `not re-queueing; the next watch-history sync tries again`,
    );
    return;
  }

  // More history below. Re-enqueue under the SAME jobKey the foreground path
  // uses, so a user pressing Refresh mid-backfill collapses onto this run
  // rather than stacking a second walk over the same pages.
  // A slice that stopped on an error (Tracearr unreachable, or a page that
  // could not be written) must NOT re-enqueue immediately.
  // Nothing about the next run would differ, so the job would spin as fast as
  // the queue can turn it over — hammering an instance that is already down and
  // burning the rate limit that the eventual recovery needs. Let the failure
  // propagate instead: graphile-worker retries it with its own exponential
  // backoff, and `maxAttempts` eventually parks it. A slice that merely ran out
  // of time made real progress and should continue straight away.
  if (result.backfillOutcome === "errored") {
    throw new Error(
      `Tracearr backfill slice for server ${serverId} stopped on an error (the WatchHistory ` +
        `log line before this one names it) — letting the worker retry with backoff ` +
        `rather than re-queueing immediately`,
    );
  }

  logger.info(
    "Jobs",
    `Tracearr backfill for server ${serverId} imported ${result.count} row(s) this ` +
      `slice — queueing the next one`,
  );

  await enqueueJob(
    TASK_TRACEARR_BACKFILL,
    { serverId },
    {
      jobKey: `tracearr-backfill:${serverId}`,
      queueName: MAIN_QUEUE,
      maxAttempts: 3,
    },
  );
}

const syncIncremental: Task = async (payload) => {
  const { serverId, changedIds, removedIds } = payload as SyncIncrementalPayload;
  const result = await syncMediaServerItems(serverId, changedIds ?? [], removedIds ?? []);
  if (result.status === "fell-back") {
    const trigger = `incremental sync fell back to a full sync: ${result.reason ?? "no reason given"}`;
    logger.info("Jobs", `Incremental sync for ${serverId} fell back to full sync (${result.reason})`);
    // Same jobKey as the scheduler so it dedupes with any pending full sync.
    // The reason rides along so the full sync's own start line repeats it.
    await enqueueJob(
      TASK_SYNC_SERVER,
      { serverId, trigger },
      { jobKey: `sync:${serverId}`, queueName: MAIN_QUEUE, maxAttempts: 3 },
    );
  }
};

const lifecycleDetection: Task = async (payload) => {
  const { userId } = payload as UserPayload;
  await processLifecycleRules(userId);
};

const lifecycleExecution: Task = async (payload) => {
  const { userId, viaApiKey } = payload as LifecycleExecutionPayload;
  // A run queued through the public API carries the key's name, which holds
  // it to the API's destructive limits (see executeLifecycleActions).
  if (viaApiKey) await executeLifecycleActions(userId, { viaApiKey });
  else await executeLifecycleActions(userId);
};

const scheduledBackup: Task = async () => {
  await runScheduledBackup();
};

const archiveLogsTask: Task = async () => {
  await archiveLogs();
};

const cleanupActionsTask: Task = async () => {
  await cleanupOldActions();
  // Housekeeping of its own: a failure here must not fail (and retry) the
  // action cleanup above, which already ran.
  try {
    await pruneSyncJobs();
  } catch (error) {
    logger.warn("Jobs", "Sync job cleanup failed", { error: String(error) });
  }
};

const pruneImageCacheTask: Task = async () => {
  await pruneImageCache();
};

/** Complete Graphile Worker task list, keyed by task identifier. */
export const taskList: TaskList = {
  [TASK_DISPATCH]: dispatch,
  [TASK_SYNC_SERVER]: syncServer,
  [TASK_SYNC_WATCH_HISTORY]: syncWatchHistoryTask,
  [TASK_SYNC_INCREMENTAL]: syncIncremental,
  [TASK_TRACEARR_BACKFILL]: tracearrBackfill,
  [TASK_LIFECYCLE_DETECTION]: lifecycleDetection,
  [TASK_LIFECYCLE_EXECUTION]: lifecycleExecution,
  [TASK_SCHEDULED_BACKUP]: scheduledBackup,
  [TASK_ARCHIVE_LOGS]: archiveLogsTask,
  [TASK_CLEANUP_ACTIONS]: cleanupActionsTask,
  [TASK_PRUNE_IMAGE_CACHE]: pruneImageCacheTask,
};
