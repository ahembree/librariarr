import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const m = vi.hoisted(() => ({
  syncMediaServer: vi.fn().mockResolvedValue(undefined),
  syncWatchHistory: vi.fn().mockResolvedValue({ count: 0 }),
  syncMediaServerItems: vi.fn().mockResolvedValue({ status: "done", upserted: 1, deleted: 0 }),
  enqueueJob: vi.fn().mockResolvedValue(true),
  invalidateMediaCaches: vi.fn(),
  processLifecycleRules: vi.fn().mockResolvedValue(undefined),
  executeLifecycleActions: vi.fn().mockResolvedValue(undefined),
  createBackup: vi.fn().mockResolvedValue("backup.json.gz"),
  getBackupPassphrase: vi.fn().mockResolvedValue("pw"),
  pruneBackups: vi.fn().mockResolvedValue(0),
  archiveLogs: vi.fn().mockResolvedValue(undefined),
  dispatchScheduledJobs: vi.fn().mockResolvedValue(undefined),
  syncJob: { findFirst: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  mediaServer: { findUnique: vi.fn().mockResolvedValue({ userId: "u1" }) },
  emit: vi.fn(),
  appSettings: { findFirst: vi.fn() },
  lifecycleAction: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
  executeRaw: vi.fn().mockResolvedValue(0),
  closeDeadSyncJobs: vi.fn().mockResolvedValue(0),
}));
const {
  syncMediaServer, syncWatchHistory, syncMediaServerItems, enqueueJob, invalidateMediaCaches,
  processLifecycleRules,
  executeLifecycleActions, createBackup,
  getBackupPassphrase, pruneBackups, archiveLogs, dispatchScheduledJobs,
  syncJob, appSettings, lifecycleAction,
} = m;

vi.mock("@/lib/sync/sync-server", () => ({ syncMediaServer: m.syncMediaServer }));
vi.mock("@/lib/sync/sync-watch-history", () => ({ syncWatchHistory: m.syncWatchHistory }));
vi.mock("@/lib/sync/sync-incremental", () => ({ syncMediaServerItems: m.syncMediaServerItems }));
vi.mock("@/lib/jobs/client", () => ({ enqueueJob: m.enqueueJob, withExclusiveLock: async (_name: string, fn: () => Promise<unknown>) => ({ acquired: true, value: await fn() }) }));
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
vi.mock("@/lib/jobs/dispatch", () => ({ dispatchScheduledJobs: m.dispatchScheduledJobs }));
vi.mock("@/lib/sync/cleanup-orphaned-syncs", () => ({ closeDeadSyncJobs: m.closeDeadSyncJobs }));
vi.mock("@/lib/events/event-bus", () => ({ eventBus: { emit: m.emit } }));
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    syncJob: m.syncJob,
    mediaServer: m.mediaServer,
    appSettings: m.appSettings,
    lifecycleAction: m.lifecycleAction,
    $executeRawUnsafe: m.executeRaw,
  },
}));

import {
  taskList,
  cleanupOldActions,
  runScheduledBackup,
  pruneSyncJobs,
  SYNC_JOB_KEEP_PER_SERVER,
  SYNC_JOB_RETENTION_DAYS,
} from "@/lib/jobs/tasks";
import {
  TASK_DISPATCH,
  TASK_SYNC_SERVER,
  TASK_SYNC_WATCH_HISTORY,
  TASK_SYNC_INCREMENTAL,
  TASK_TRACEARR_BACKFILL,
  TASK_LIFECYCLE_DETECTION,
  TASK_LIFECYCLE_EXECUTION,
  TASK_SCHEDULED_BACKUP,
  TASK_ARCHIVE_LOGS,
  TASK_CLEANUP_ACTIONS,
  TASK_PRUNE_IMAGE_CACHE,
  MAIN_QUEUE,
} from "@/lib/jobs/constants";

// Minimal helpers object — tasks here don't use the helpers argument.
const helpers = {} as never;

describe("taskList", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    syncJob.findFirst.mockResolvedValue(null);
    m.closeDeadSyncJobs.mockResolvedValue(0);
    appSettings.findFirst.mockResolvedValue({ actionHistoryRetentionDays: 30, backupRetentionCount: 7 });
    syncMediaServerItems.mockResolvedValue({ status: "done", upserted: 1, deleted: 0 });
    enqueueJob.mockResolvedValue(true);
  });

  it("registers every task identifier", () => {
    expect(Object.keys(taskList).sort()).toEqual(
      [
        TASK_DISPATCH,
        TASK_SYNC_SERVER,
        TASK_SYNC_WATCH_HISTORY,
        TASK_SYNC_INCREMENTAL,
        TASK_TRACEARR_BACKFILL,
        TASK_LIFECYCLE_DETECTION,
        TASK_LIFECYCLE_EXECUTION,
        TASK_SCHEDULED_BACKUP,
        TASK_ARCHIVE_LOGS,
        TASK_CLEANUP_ACTIONS,
        TASK_PRUNE_IMAGE_CACHE,
      ].sort(),
    );
  });

  it("incremental task applies the changed/removed items", async () => {
    await (taskList[TASK_SYNC_INCREMENTAL] as (p: unknown, h: unknown) => Promise<void>)(
      { serverId: "server-1", changedIds: ["a", "b"], removedIds: ["c"] },
      helpers,
    );
    expect(syncMediaServerItems).toHaveBeenCalledWith("server-1", ["a", "b"], ["c"]);
    // Did not fall back — no full sync enqueued.
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it("incremental task enqueues a full sync when it falls back", async () => {
    syncMediaServerItems.mockResolvedValue({ status: "fell-back", upserted: 0, deleted: 0, reason: "too many" });
    await (taskList[TASK_SYNC_INCREMENTAL] as (p: unknown, h: unknown) => Promise<void>)(
      { serverId: "server-1", changedIds: ["a"], removedIds: [] },
      helpers,
    );
    // The fallback reason rides on the job, so the full sync's own start line
    // says why it ran instead of appearing out of nowhere.
    expect(enqueueJob).toHaveBeenCalledWith(
      TASK_SYNC_SERVER,
      { serverId: "server-1", trigger: "incremental sync fell back to a full sync: too many" },
      // The scheduler's key, so it dedupes with any full sync already queued.
      { jobKey: "sync:server-1", queueName: MAIN_QUEUE, maxAttempts: 3 },
    );
  });

  it("watch-history task refreshes history and invalidates caches when no full sync is running", async () => {
    syncWatchHistory.mockResolvedValue({ count: 12 });
    await (taskList[TASK_SYNC_WATCH_HISTORY] as (p: unknown, h: unknown) => Promise<void>)(
      { serverId: "server-1" },
      helpers,
    );
    // No flag (the by-type sync's deferred refresh): the full replace.
    expect(syncWatchHistory).toHaveBeenCalledWith("server-1", undefined, undefined, { incremental: false });
    expect(invalidateMediaCaches).toHaveBeenCalledOnce();
  });

  it("watch-history task appends incrementally when the realtime manager asks, and keeps caches when nothing landed", async () => {
    syncWatchHistory.mockResolvedValue({ count: 0 });
    await (taskList[TASK_SYNC_WATCH_HISTORY] as (p: unknown, h: unknown) => Promise<void>)(
      { serverId: "server-1", incremental: true },
      helpers,
    );
    expect(syncWatchHistory).toHaveBeenCalledWith("server-1", undefined, undefined, { incremental: true });
    // Nothing appended means every cached listing is still right; this fires
    // per finished playback, so dropping them here would be pure churn.
    expect(invalidateMediaCaches).not.toHaveBeenCalled();

    syncWatchHistory.mockResolvedValue({ count: 3 });
    await (taskList[TASK_SYNC_WATCH_HISTORY] as (p: unknown, h: unknown) => Promise<void>)(
      { serverId: "server-1", incremental: true },
      helpers,
    );
    expect(invalidateMediaCaches).toHaveBeenCalledOnce();
  });

  it("watch-history task still drops caches after a full replace that stored nothing", async () => {
    syncWatchHistory.mockResolvedValue({ count: 0 });
    await (taskList[TASK_SYNC_WATCH_HISTORY] as (p: unknown, h: unknown) => Promise<void>)(
      { serverId: "server-1" },
      helpers,
    );
    // A full replace may have removed rows even when it inserted none.
    expect(invalidateMediaCaches).toHaveBeenCalledOnce();
  });

  it("watch-history task skips when a full sync is already running", async () => {
    syncJob.findFirst.mockResolvedValue({ id: "running" });
    await (taskList[TASK_SYNC_WATCH_HISTORY] as (p: unknown, h: unknown) => Promise<void>)(
      { serverId: "server-1" },
      helpers,
    );
    // A queued (PENDING) sync covers the refresh too, since it will run first.
    expect(syncJob.findFirst).toHaveBeenCalledWith({
      where: { mediaServerId: "server-1", status: { in: ["RUNNING", "PENDING"] } },
      select: { id: true },
    });
    expect(syncWatchHistory).not.toHaveBeenCalled();
    expect(invalidateMediaCaches).not.toHaveBeenCalled();
  });

  it("dispatch task runs the dispatcher", async () => {
    await (taskList[TASK_DISPATCH] as (p: unknown, h: unknown) => Promise<void>)({}, helpers);
    expect(dispatchScheduledJobs).toHaveBeenCalledOnce();
  });

  it("sync task syncs the server when none is running", async () => {
    await (taskList[TASK_SYNC_SERVER] as (p: unknown, h: unknown) => Promise<void>)(
      { serverId: "server-1", libraryKey: "lib-1", skipWatchHistory: true },
      helpers,
    );
    expect(syncMediaServer).toHaveBeenCalledWith("server-1", "lib-1", { skipWatchHistory: true, adoptUnclaimedRow: true });
  });

  it("sync task passes the job's trigger through to the sync", async () => {
    // The payload is the only place the reason survives the hop through the
    // queue; the sync logs it on its "Starting sync" line.
    await (taskList[TASK_SYNC_SERVER] as (p: unknown, h: unknown) => Promise<void>)(
      { serverId: "server-1", trigger: "scheduled sync" },
      helpers,
    );
    expect(syncMediaServer).toHaveBeenCalledWith("server-1", undefined, { trigger: "scheduled sync", adoptUnclaimedRow: true });
  });

  it("sync task lets only a payload without a row adopt an unclaimed one", async () => {
    // A payload naming its row lost nothing to a jobKey collision: it must
    // never take another request's PENDING row.
    await (taskList[TASK_SYNC_SERVER] as (p: unknown, h: unknown) => Promise<void>)(
      { serverId: "server-1", syncJobId: "route-row" },
      helpers,
    );
    expect(syncMediaServer).toHaveBeenLastCalledWith("server-1", undefined, { syncJobId: "route-row" });

    // One without may have had its id replaced by a keyed enqueue.
    await (taskList[TASK_SYNC_SERVER] as (p: unknown, h: unknown) => Promise<void>)(
      { serverId: "server-1", trigger: "scheduled sync" },
      helpers,
    );
    expect(syncMediaServer).toHaveBeenLastCalledWith("server-1", undefined, { trigger: "scheduled sync", adoptUnclaimedRow: true });
  });

  it("sync task names the trigger when it skips an already-running sync", async () => {
    const { logger } = await import("@/lib/logger");
    syncJob.findFirst.mockResolvedValue({ id: "running" });
    await (taskList[TASK_SYNC_SERVER] as (p: unknown, h: unknown) => Promise<void>)(
      { serverId: "server-1", trigger: "manual sync request for this server" },
      helpers,
    );
    expect(syncMediaServer).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      "Jobs",
      expect.stringContaining("(manual sync request for this server) — already running"),
    );
  });

  it("sync task does not count a PENDING row as a running sync", async () => {
    // The sync route creates this job's own row as PENDING at enqueue time;
    // counting it made every manually requested sync skip itself.
    await (taskList[TASK_SYNC_SERVER] as (p: unknown, h: unknown) => Promise<void>)(
      { serverId: "server-1", syncJobId: "route-row" },
      helpers,
    );
    expect(syncJob.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { mediaServerId: "server-1", status: "RUNNING" } }),
    );
    expect(syncMediaServer).toHaveBeenCalledWith("server-1", undefined, { syncJobId: "route-row" });
  });

  it("sync task closes RUNNING rows whose run has died before its guard reads them", async () => {
    // A run whose terminal write threw leaves its row RUNNING; read as a live
    // sync, it skipped every later sync of the server until a restart.
    await (taskList[TASK_SYNC_SERVER] as (p: unknown, h: unknown) => Promise<void>)(
      { serverId: "server-1" },
      helpers,
    );
    expect(m.closeDeadSyncJobs).toHaveBeenCalledWith("server-1");
    expect(m.closeDeadSyncJobs.mock.invocationCallOrder[0]).toBeLessThan(syncJob.findFirst.mock.invocationCallOrder[0]);
  });

  it("watch-history task closes RUNNING rows whose run has died before its guard reads them", async () => {
    await (taskList[TASK_SYNC_WATCH_HISTORY] as (p: unknown, h: unknown) => Promise<void>)(
      { serverId: "server-1" },
      helpers,
    );
    expect(m.closeDeadSyncJobs).toHaveBeenCalledWith("server-1");
    expect(m.closeDeadSyncJobs.mock.invocationCallOrder[0]).toBeLessThan(syncJob.findFirst.mock.invocationCallOrder[0]);
  });

  it("sync task skips when a sync is already running", async () => {
    syncJob.findFirst.mockResolvedValue({ id: "running" });
    await (taskList[TASK_SYNC_SERVER] as (p: unknown, h: unknown) => Promise<void>)(
      { serverId: "server-1" },
      helpers,
    );
    expect(syncMediaServer).not.toHaveBeenCalled();
  });

  it("sync task closes the row its route created when it skips", async () => {
    // Nothing else would claim it, and a PENDING row makes every Sync button
    // answer as though a sync were queued for the server.
    syncJob.findFirst.mockResolvedValue({ id: "running" });
    await (taskList[TASK_SYNC_SERVER] as (p: unknown, h: unknown) => Promise<void>)(
      { serverId: "server-1", syncJobId: "route-row" },
      helpers,
    );
    expect(syncMediaServer).not.toHaveBeenCalled();
    expect(syncJob.updateMany).toHaveBeenCalledWith({
      where: { id: "route-row", status: "PENDING" },
      data: {
        status: "FAILED",
        completedAt: expect.any(Date),
        error: "Another sync of this server was already running",
      },
    });
    // Announced, so a page showing the queued row sees it end.
    expect(m.emit).toHaveBeenCalledWith({ type: "sync:failed", userId: "u1", meta: { serverId: "server-1" } });
  });

  it("sync task leaves rows alone when it skips a job no route asked for", async () => {
    syncJob.findFirst.mockResolvedValue({ id: "running" });
    await (taskList[TASK_SYNC_SERVER] as (p: unknown, h: unknown) => Promise<void>)(
      { serverId: "server-1", trigger: "scheduled sync" },
      helpers,
    );
    expect(syncJob.updateMany).not.toHaveBeenCalled();
  });

  it("lifecycle tasks delegate to the processor with the userId", async () => {
    await (taskList[TASK_LIFECYCLE_DETECTION] as (p: unknown, h: unknown) => Promise<void>)({ userId: "u1" }, helpers);
    await (taskList[TASK_LIFECYCLE_EXECUTION] as (p: unknown, h: unknown) => Promise<void>)({ userId: "u1" }, helpers);
    expect(processLifecycleRules).toHaveBeenCalledWith("u1");
    expect(executeLifecycleActions).toHaveBeenCalledWith("u1");
  });

  it("an execution run queued through an API key is held to the API's limits", async () => {
    await (taskList[TASK_LIFECYCLE_EXECUTION] as (p: unknown, h: unknown) => Promise<void>)(
      { userId: "u1", viaApiKey: "n8n" },
      helpers,
    );
    expect(executeLifecycleActions).toHaveBeenCalledWith("u1", { viaApiKey: "n8n" });
  });

  it("archive and cleanup tasks delegate to their helpers", async () => {
    await (taskList[TASK_ARCHIVE_LOGS] as (p: unknown, h: unknown) => Promise<void>)({}, helpers);
    await (taskList[TASK_CLEANUP_ACTIONS] as (p: unknown, h: unknown) => Promise<void>)({}, helpers);
    expect(archiveLogs).toHaveBeenCalledOnce();
    // Orphan sweep + retention deletion.
    expect(lifecycleAction.deleteMany).toHaveBeenCalledTimes(2);
    // ...and the sync-job retention, in the same housekeeping run.
    expect(m.executeRaw).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM "SyncJob"'),
      SYNC_JOB_KEEP_PER_SERVER,
      expect.any(Date),
    );
  });

  it("keeps the action cleanup when the sync-job retention fails", async () => {
    const { logger } = await import("@/lib/logger");
    m.executeRaw.mockRejectedValueOnce(new Error("db busy"));
    await expect(
      (taskList[TASK_CLEANUP_ACTIONS] as (p: unknown, h: unknown) => Promise<void>)({}, helpers),
    ).resolves.toBeUndefined();
    // Orphan sweep + retention deletion, both before the failing step.
    expect(lifecycleAction.deleteMany).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith("Jobs", "Sync job cleanup failed", { error: "Error: db busy" });
  });
});

describe("pruneSyncJobs", () => {
  beforeEach(() => vi.clearAllMocks());

  it("keeps the newest jobs per server and anything younger than the retention, never an active one", async () => {
    const now = new Date("2026-10-26T12:00:00Z");
    m.executeRaw.mockResolvedValueOnce(12);

    await expect(pruneSyncJobs(now)).resolves.toBe(12);

    const [sql, keep, cutoff] = m.executeRaw.mock.calls[0] as [string, number, Date];
    expect(sql).toContain("PARTITION BY \"mediaServerId\" ORDER BY \"startedAt\" DESC");
    expect(sql).toContain("NOT IN ('PENDING', 'RUNNING')");
    expect(keep).toBe(SYNC_JOB_KEEP_PER_SERVER);
    expect(cutoff).toEqual(new Date(now.getTime() - SYNC_JOB_RETENTION_DAYS * 24 * 60 * 60 * 1000));
  });
});

describe("cleanupOldActions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lifecycleAction.deleteMany.mockResolvedValue({ count: 0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sweeps orphaned pending actions whose media item was purged", async () => {
    appSettings.findFirst.mockResolvedValue({ actionHistoryRetentionDays: 30 });
    await cleanupOldActions();
    expect(lifecycleAction.deleteMany).toHaveBeenCalledWith({
      where: { status: "PENDING", mediaItemId: null },
    });
  });

  it("sweeps orphaned pending actions even when retention is 0 (keep forever)", async () => {
    appSettings.findFirst.mockResolvedValue({ actionHistoryRetentionDays: 0 });
    await cleanupOldActions();
    // The orphan sweep still runs; the retention-based deletion does not.
    expect(lifecycleAction.deleteMany).toHaveBeenCalledTimes(1);
    expect(lifecycleAction.deleteMany).toHaveBeenCalledWith({
      where: { status: "PENDING", mediaItemId: null },
    });
    expect(lifecycleAction.deleteMany).not.toHaveBeenCalledWith({
      where: {
        status: { not: "PENDING" },
        OR: [
          { executedAt: { lt: expect.any(Date) } },
          { executedAt: null, createdAt: { lt: expect.any(Date) } },
        ],
      },
    });
  });

  it("deletes non-pending actions that ran before the configured retention window", async () => {
    // A fixed clock in a stretch with no daylight-saving change anywhere, so
    // the cutoff is exactly `retentionDays` of wall-clock days whatever the TZ.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-15T12:00:00.000Z"));
    appSettings.findFirst.mockResolvedValue({ actionHistoryRetentionDays: 45 });
    lifecycleAction.deleteMany.mockResolvedValue({ count: 4 });
    await cleanupOldActions();
    const cutoff = new Date("2026-05-31T12:00:00.000Z");
    expect(lifecycleAction.deleteMany).toHaveBeenLastCalledWith({
      where: {
        status: { not: "PENDING" },
        OR: [
          // Aged by when the action ran, falling back to when it was scheduled.
          { executedAt: { lt: cutoff } },
          { executedAt: null, createdAt: { lt: cutoff } },
        ],
      },
    });
  });
});

describe("runScheduledBackup", () => {
  beforeEach(() => vi.clearAllMocks());

  it("creates a backup and prunes to the configured retention count", async () => {
    appSettings.findFirst.mockResolvedValue({ backupRetentionCount: 5 });
    await runScheduledBackup();
    expect(getBackupPassphrase).toHaveBeenCalledOnce();
    expect(createBackup).toHaveBeenCalledWith("pw");
    expect(pruneBackups).toHaveBeenCalledWith(5);
  });

  it("defaults retention to 7 when settings are missing", async () => {
    appSettings.findFirst.mockResolvedValue(null);
    await runScheduledBackup();
    expect(pruneBackups).toHaveBeenCalledWith(7);
  });
});
