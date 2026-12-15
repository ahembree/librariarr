import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * The self-re-enqueueing Tracearr backfill job.
 *
 * Tracearr serves history newest-first, so importing an archive means walking
 * backwards — ~1,600 sequential pages for a 160k-play library. `MAIN_QUEUE` is
 * serial, so that walk cannot be one long job (it would block every sync and
 * lifecycle run behind it) and it cannot live in a request either. Instead each
 * run takes a bounded 5-minute slice and re-enqueues itself while there is more
 * history below.
 *
 * The invariants worth locking down are all failure modes that are invisible in
 * a passing app: a task that exists but is never wired into `taskList` silently
 * never runs; a re-enqueue under the wrong jobKey stacks a second concurrent
 * walk over the same pages; a missing `invalidateMediaCaches()` hides the newly
 * imported plays behind a cache TTL; and a re-enqueue on the error path would
 * duplicate the job that graphile-worker is already retrying.
 */

const m = vi.hoisted(() => ({
  syncTracearrHistory: vi.fn(),
  syncMediaServer: vi.fn().mockResolvedValue(undefined),
  syncWatchHistory: vi.fn().mockResolvedValue({ count: 0 }),
  syncMediaServerItems: vi.fn().mockResolvedValue({ status: "done", upserted: 0, deleted: 0 }),
  enqueueJob: vi.fn().mockResolvedValue(true),
  // Whether the global backfill lock is free; the real lock is covered in client.test.ts.
  lockFree: true,
  lockNames: [] as string[],
  lockLost: new AbortController(),
  invalidateMediaCaches: vi.fn(),
  processLifecycleRules: vi.fn().mockResolvedValue(undefined),
  executeLifecycleActions: vi.fn().mockResolvedValue(undefined),
  createBackup: vi.fn().mockResolvedValue("backup.json.gz"),
  getBackupPassphrase: vi.fn().mockResolvedValue("pw"),
  pruneBackups: vi.fn().mockResolvedValue(0),
  archiveLogs: vi.fn().mockResolvedValue(undefined),
  pruneImageCache: vi.fn().mockResolvedValue(0),
  dispatchScheduledJobs: vi.fn().mockResolvedValue(undefined),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  syncJob: { findFirst: vi.fn().mockResolvedValue(null) },
  // The slice's "is a requested sync waiting" watch, driven directly here (the
  // real poller is covered in cancel-watch.test.ts).
  waitingWatch: {
    predicate: null as null | (() => Promise<boolean>),
    controller: new AbortController(),
    stopped: false,
  },
  appSettings: { findFirst: vi.fn().mockResolvedValue(null) },
  lifecycleAction: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
  recoverHistoryForNewItems: vi.fn(),
  emitWatchHistoryUpdated: vi.fn(),
}));
const { syncTracearrHistory, enqueueJob, invalidateMediaCaches, logger } = m;

vi.mock("@/lib/sync/sync-tracearr-history", () => ({ syncTracearrHistory: m.syncTracearrHistory }));
vi.mock("@/lib/sync/tracearr-backfill-additions", () => ({
  recoverHistoryForNewItems: m.recoverHistoryForNewItems,
}));
vi.mock("@/lib/sync/watch-history-events", () => ({
  emitWatchHistoryUpdated: m.emitWatchHistoryUpdated,
}));
vi.mock("@/lib/sync/sync-server", () => ({ syncMediaServer: m.syncMediaServer }));
vi.mock("@/lib/sync/sync-watch-history", () => ({ syncWatchHistory: m.syncWatchHistory }));
vi.mock("@/lib/sync/sync-incremental", () => ({ syncMediaServerItems: m.syncMediaServerItems }));
vi.mock("@/lib/jobs/client", () => ({
  enqueueJob: m.enqueueJob,
  withExclusiveLock: async (name: string, fn: (lost: AbortSignal) => Promise<unknown>) => {
    m.lockNames.push(name);
    m.lockLost = new AbortController();
    return m.lockFree ? { acquired: true, value: await fn(m.lockLost.signal) } : { acquired: false };
  },
}));
vi.mock("@/lib/cache/invalidate", () => ({ invalidateMediaCaches: m.invalidateMediaCaches }));
vi.mock("@/lib/lifecycle/processor", () => ({
  processLifecycleRules: m.processLifecycleRules,
  executeLifecycleActions: m.executeLifecycleActions,
}));
vi.mock("@/lib/backup/backup-service", () => ({
  createBackup: m.createBackup,
  getBackupPassphrase: m.getBackupPassphrase,
  pruneBackups: m.pruneBackups,
}));
vi.mock("@/lib/logs/archive", () => ({ archiveLogs: m.archiveLogs }));
vi.mock("@/lib/image-cache/image-cache", () => ({ pruneImageCache: m.pruneImageCache }));
vi.mock("@/lib/jobs/dispatch", () => ({ dispatchScheduledJobs: m.dispatchScheduledJobs }));
vi.mock("@/lib/logger", () => ({ logger: m.logger }));
vi.mock("@/lib/sync/cancel-watch", () => ({
  watchForCancel: (predicate: () => Promise<boolean>) => {
    m.waitingWatch.predicate = predicate;
    m.waitingWatch.controller = new AbortController();
    m.waitingWatch.stopped = false;
    return {
      signal: m.waitingWatch.controller.signal,
      stop: () => { m.waitingWatch.stopped = true; },
    };
  },
}));
vi.mock("@/lib/db", () => ({
  prisma: { syncJob: m.syncJob, appSettings: m.appSettings, lifecycleAction: m.lifecycleAction },
}));

import { taskList } from "@/lib/jobs/tasks";
import { TASK_TRACEARR_BACKFILL, MAIN_QUEUE } from "@/lib/jobs/constants";

/** Mirrors `TRACEARR_BACKFILL_SLICE_MS` in tasks.ts (module-private there). */
const SLICE_MS = 5 * 60_000;

const SERVER_ID = "server-1";

/** Tasks here don't touch the graphile-worker helpers argument. */
const helpers = {} as never;

/**
 * Invoke the task the way graphile-worker does — through `taskList`, not via a
 * direct import of the handler. A handler that is never registered would still
 * pass every behavioural assertion below while never running in production.
 */
function runBackfill(payload: unknown = { serverId: SERVER_ID }): Promise<void> {
  const task = taskList[TASK_TRACEARR_BACKFILL] as (p: unknown, h: unknown) => Promise<void>;
  return task(payload, helpers);
}

describe("tracearr-backfill task", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.lockFree = true;
    m.lockNames = [];
    enqueueJob.mockResolvedValue(true);
    syncTracearrHistory.mockResolvedValue({ count: 0, backfillPending: false });
    m.recoverHistoryForNewItems.mockResolvedValue({ checked: 0, imported: 0 });
    m.emitWatchHistoryUpdated.mockResolvedValue(undefined);
  });

  it("gives way to a requested sync that is waiting in the queue", async () => {
    // The slice cannot be pre-empted, so it must end itself: a sync the user
    // asked for otherwise waited out the rest of a 5-minute slice.
    let yieldBefore: boolean | undefined;
    let yieldAfter: boolean | undefined;
    syncTracearrHistory.mockImplementation(async (_id: string, options: { yieldTo: () => boolean }) => {
      yieldBefore = options.yieldTo();
      m.waitingWatch.controller.abort();
      yieldAfter = options.yieldTo();
      return { count: 1, backfillPending: true, backfillOutcome: "stopped" };
    });

    await runBackfill();

    expect(yieldBefore).toBe(false);
    expect(yieldAfter).toBe(true);
    expect(m.waitingWatch.stopped).toBe(true);
    // Paused, not finished: the next slice is queued (behind the requested
    // sync, which carries a higher priority).
    expect(enqueueJob).toHaveBeenCalledWith(
      TASK_TRACEARR_BACKFILL,
      { serverId: SERVER_ID },
      expect.objectContaining({ jobKey: `tracearr-backfill:${SERVER_ID}` }),
    );
  });

  it("counts only a recent PENDING SyncJob row as a waiting sync", async () => {
    await runBackfill();
    const predicate = m.waitingWatch.predicate!;

    m.syncJob.findFirst.mockResolvedValueOnce({ id: "queued" });
    await expect(predicate()).resolves.toBe(true);
    m.syncJob.findFirst.mockResolvedValueOnce(null);
    await expect(predicate()).resolves.toBe(false);

    // Bounded in time: a row whose job was lost must not shrink every later
    // slice to a single page forever. The window is the last hour.
    const before = Date.now();
    await predicate();
    const after = Date.now();
    const where = m.syncJob.findFirst.mock.calls.at(-1)?.[0]?.where;
    expect(where.status).toBe("PENDING");
    expect(where.startedAt.gte).toBeInstanceOf(Date);
    expect(where.startedAt.gte.getTime()).toBeGreaterThanOrEqual(before - 60 * 60_000);
    expect(where.startedAt.gte.getTime()).toBeLessThanOrEqual(after - 60 * 60_000);
  });

  it("stops the watch even when the slice throws", async () => {
    syncTracearrHistory.mockRejectedValueOnce(new Error("boom"));
    await expect(runBackfill()).rejects.toThrow("boom");
    expect(m.waitingWatch.stopped).toBe(true);
  });

  it("is registered in taskList under TASK_TRACEARR_BACKFILL", () => {
    expect(taskList[TASK_TRACEARR_BACKFILL]).toBeTypeOf("function");
  });

  it("runs the backfill pass only, with a deadline one slice ahead", async () => {
    syncTracearrHistory.mockResolvedValue({ count: 500, backfillPending: true });

    const before = Date.now();
    await runBackfill();
    const after = Date.now();

    expect(syncTracearrHistory).toHaveBeenCalledOnce();
    const [serverId, options] = syncTracearrHistory.mock.calls[0] as [
      string,
      { passes: string; deadlineMs: number },
    ];
    expect(serverId).toBe(SERVER_ID);
    // Forward catch-up belongs to the watch-history sync; this job only walks
    // backwards, or every slice would redo the same bounded forward pass.
    expect(options.passes).toBe("backfill");
    // The deadline must be in the future (a past/absent one makes the slice a
    // no-op and the job re-enqueues forever) and no further out than the slice
    // (a longer one monopolises the serial MAIN_QUEUE).
    expect(options.deadlineMs).toBeGreaterThan(before);
    expect(options.deadlineMs).toBeGreaterThanOrEqual(before + SLICE_MS);
    expect(options.deadlineMs).toBeLessThanOrEqual(after + SLICE_MS);
  });

  it("re-enqueues itself under the foreground jobKey while history remains", async () => {
    syncTracearrHistory.mockResolvedValue({ count: 1_000, backfillPending: true });

    await runBackfill();

    expect(enqueueJob).toHaveBeenCalledOnce();
    expect(enqueueJob).toHaveBeenCalledWith(
      TASK_TRACEARR_BACKFILL,
      { serverId: SERVER_ID },
      {
        // Asserted as an exact string on purpose: the foreground watch-history
        // sync enqueues the backfill under this same key, so a mismatch here
        // would let a user pressing Refresh mid-backfill stack a second walk
        // over the same pages instead of collapsing onto this run.
        jobKey: `tracearr-backfill:${SERVER_ID}`,
        queueName: MAIN_QUEUE,
        maxAttempts: 3,
      },
    );
  });

  it("stops re-enqueueing and logs completion once the walk reaches the oldest play", async () => {
    syncTracearrHistory.mockResolvedValue({ count: 37, backfillPending: false });

    await runBackfill();

    expect(enqueueJob).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      "Jobs",
      `Tracearr backfill for server ${SERVER_ID} is complete (37 row(s) this slice)`,
    );
  });

  it("invalidates media caches whether or not more history remains", async () => {
    syncTracearrHistory.mockResolvedValue({ count: 500, backfillPending: true });
    await runBackfill();
    // Newly imported plays must be visible immediately rather than waiting out
    // the watch-history-derived cache TTLs.
    expect(invalidateMediaCaches).toHaveBeenCalledOnce();

    vi.clearAllMocks();
    syncTracearrHistory.mockResolvedValue({ count: 12, backfillPending: false });
    await runBackfill();
    expect(invalidateMediaCaches).toHaveBeenCalledOnce();
  });

  it("runs the re-added-item recovery only once the archive walk is complete", async () => {
    syncTracearrHistory.mockResolvedValue({ count: 500, backfillPending: true, backfillOutcome: "stopped" });
    await runBackfill();
    // The walk owns the slice and the rate limit while it is unfinished.
    expect(m.recoverHistoryForNewItems).not.toHaveBeenCalled();

    vi.clearAllMocks();
    syncTracearrHistory.mockResolvedValue({ count: 0, backfillPending: false });
    await runBackfill();
    expect(m.recoverHistoryForNewItems).toHaveBeenCalledWith(SERVER_ID);
  });

  it("hands the recovery pass the join index the finishing slice already built", async () => {
    const joinIndex = { serverId: SERVER_ID, byRatingKey: new Map(), byExternalId: new Map(), itemCount: 0, externalIdCount: 0 };
    syncTracearrHistory.mockResolvedValue({ count: 9, backfillPending: false, backfillOutcome: "exhausted", joinIndex });

    await runBackfill();

    expect(m.recoverHistoryForNewItems).toHaveBeenCalledWith(SERVER_ID, { joinIndex });
  });

  it("keeps a slice whose recovery pass fails, logging it instead", async () => {
    syncTracearrHistory.mockResolvedValue({ count: 3, backfillPending: false });
    m.recoverHistoryForNewItems.mockRejectedValueOnce(new Error("tracearr 503"));

    // The slice's rows are committed; failing the job would re-run all of it.
    await expect(runBackfill()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      "Jobs",
      `Tracearr history recovery for recently added items on server ${SERVER_ID} failed`,
      { error: "Error: tracearr 503" },
    );
    expect(invalidateMediaCaches).toHaveBeenCalledOnce();
  });

  it("tells open pages the plays moved, once per slice", async () => {
    syncTracearrHistory.mockResolvedValue({ count: 250, backfillPending: true, backfillOutcome: "stopped" });

    await runBackfill();

    expect(m.emitWatchHistoryUpdated).toHaveBeenCalledTimes(1);
    // The server id alone: the receiver refetches the routes that own the figures.
    expect(m.emitWatchHistoryUpdated).toHaveBeenCalledExactlyOnceWith(SERVER_ID);
  });

  it("propagates a failure so graphile-worker retries, without stacking a duplicate job", async () => {
    syncTracearrHistory.mockRejectedValue(new Error("tracearr 502"));

    await expect(runBackfill()).rejects.toThrow("tracearr 502");

    // The job's own maxAttempts drives the retry. Enqueueing here too would put
    // a second walk beside the one graphile-worker is already going to re-run.
    expect(enqueueJob).not.toHaveBeenCalled();
    // Nothing was imported, so there is nothing to invalidate either.
    expect(invalidateMediaCaches).not.toHaveBeenCalled();
  });

  describe("failure handling", () => {
    it("does not re-enqueue when the slice could not reach Tracearr", async () => {
      // Nothing about the next run would differ, so re-queueing immediately
      // spins as fast as the queue turns over — hammering an instance that is
      // already down and burning the rate limit its recovery needs. Throwing
      // hands it to graphile-worker's own backoff instead.
      syncTracearrHistory.mockResolvedValue({
        count: 0,
        backfillPending: true,
        backfillOutcome: "errored",
      });

      await expect(runBackfill()).rejects.toThrow(/stopped on an error/);
      expect(enqueueJob).not.toHaveBeenCalled();
    });

    it("re-enqueues immediately when the slice merely ran out of time", async () => {
      // The opposite case: a time-sliced stop made real progress, so the next
      // slice should start as soon as the queue frees up.
      syncTracearrHistory.mockResolvedValue({
        count: 120,
        backfillPending: true,
        backfillOutcome: "stopped",
      });

      await runBackfill();

      expect(enqueueJob).toHaveBeenCalledTimes(1);
      expect(enqueueJob).toHaveBeenCalledWith(
        TASK_TRACEARR_BACKFILL,
        { serverId: SERVER_ID },
        { jobKey: `tracearr-backfill:${SERVER_ID}`, queueName: MAIN_QUEUE, maxAttempts: 3 },
      );
    });

    it("does not re-enqueue when Tracearr holds no history for the mapping", async () => {
      // An exhausted walk that saw nothing leaves the backfill pending on
      // purpose. Re-queueing it asked the same empty question at once, forever,
      // holding MAIN_QUEUE; the next watch-history sync enqueues a slice anyway.
      syncTracearrHistory.mockResolvedValue({
        count: 0,
        backfillPending: true,
        backfillOutcome: "exhausted",
      });

      await expect(runBackfill()).resolves.toBeUndefined();
      expect(enqueueJob).not.toHaveBeenCalled();
    });
  });


  describe("one backfill slice at a time", () => {
    it("runs every slice under the same global lock, whatever the server", async () => {
      syncTracearrHistory.mockResolvedValue({ count: 1, backfillPending: true, backfillOutcome: "stopped" });
      await runBackfill({ serverId: "server-1" });
      await runBackfill({ serverId: "server-2" });
      expect(m.lockNames).toHaveLength(2);
      expect(m.lockNames[0]).toBe(m.lockNames[1]);
      expect(syncTracearrHistory).toHaveBeenCalledTimes(2);
    });

    it("does not walk while another slice holds the lock, and tries again shortly", async () => {
      m.lockFree = false;
      const before = Date.now();
      await runBackfill();

      expect(syncTracearrHistory).not.toHaveBeenCalled();
      expect(m.recoverHistoryForNewItems).not.toHaveBeenCalled();
      expect(enqueueJob).toHaveBeenCalledTimes(1);
      const [identifier, payload, spec] = enqueueJob.mock.calls[0] as [string, unknown, { runAt: Date; jobKey: string; queueName: string }];
      expect(identifier).toBe(TASK_TRACEARR_BACKFILL);
      expect(payload).toEqual({ serverId: SERVER_ID });
      expect(spec).toMatchObject({ jobKey: `tracearr-backfill:${SERVER_ID}`, queueName: MAIN_QUEUE });
      expect(spec.runAt.getTime()).toBeGreaterThan(before);
    });

    it("fails the job for a retry when the lock is busy and the retry cannot be queued", async () => {
      m.lockFree = false;
      enqueueJob.mockResolvedValueOnce(false);
      await expect(runBackfill()).rejects.toThrow(/could not be queued/);
      expect(syncTracearrHistory).not.toHaveBeenCalled();
    });

    it("ends the slice at its next page once the lock connection is lost", async () => {
      let yieldBefore: boolean | undefined;
      let yieldAfter: boolean | undefined;
      syncTracearrHistory.mockImplementation(async (_id: string, options: { yieldTo: () => boolean }) => {
        yieldBefore = options.yieldTo();
        m.lockLost.abort();
        yieldAfter = options.yieldTo();
        return { count: 1, backfillPending: true, backfillOutcome: "stopped" };
      });
      await runBackfill();
      expect(yieldBefore).toBe(false);
      expect(yieldAfter).toBe(true);
    });
  });
});
