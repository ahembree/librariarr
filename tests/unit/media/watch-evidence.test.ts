import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * The write half of `MediaServer.watchHistorySyncedAt`.
 *
 * The marker is what pauses `watchedByUser` rules while a server's plays are
 * gone, so the invariants that matter are: it never slides an existing
 * timestamp forward (that would make "how long has this been paused"
 * unreadable), it no-ops on an empty list rather than issuing an unscoped
 * UPDATE, and the row-derived variant asks about actual plays.
 */
const m = vi.hoisted(() => ({
  updateMany: vi.fn().mockResolvedValue({ count: 0 }),
  findMany: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/lib/db", () => ({
  prisma: { mediaServer: { updateMany: m.updateMany, findMany: m.findMany } },
}));

import {
  invalidateWatchHistoryEvidence,
  invalidateServersWithoutWatchHistory,
  markWatchHistoryEstablished,
  restartTracearrBackfill,
  restartTracearrBackfillWithoutPlays,
} from "@/lib/media/watch-evidence";
import {
  beginTracearrImport,
  endTracearrImport,
  getTracearrImportActivity,
  recordTracearrImportPage,
} from "@/lib/sync/tracearr-import-activity";

const NOW = new Date("2026-03-01T12:00:00.000Z");

afterEach(() => {
  vi.useRealTimers();
});

describe("markWatchHistoryEstablished", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.updateMany.mockResolvedValue({ count: 0 });
  });

  it("stamps the given servers with the time the sync established their history", async () => {
    vi.useFakeTimers({ now: NOW });
    m.updateMany.mockResolvedValue({ count: 2 });

    await expect(markWatchHistoryEstablished(["s1", "s2"])).resolves.toBe(2);

    expect(m.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["s1", "s2"] } },
      data: { watchHistorySyncedAt: NOW },
    });
  });

  it("issues no UPDATE at all for an empty list", async () => {
    // Unscoped, it would mark every server on the install as established.
    await expect(markWatchHistoryEstablished([])).resolves.toBe(0);
    expect(m.updateMany).not.toHaveBeenCalled();
  });
});

describe("invalidateWatchHistoryEvidence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.updateMany.mockResolvedValue({ count: 0 });
    m.findMany.mockResolvedValue([]);
  });

  it("withdraws the marker only from servers that currently claim one", async () => {
    m.updateMany.mockResolvedValue({ count: 2 });

    await expect(invalidateWatchHistoryEvidence(["s1", "s2"])).resolves.toBe(2);

    expect(m.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["s1", "s2"] },
        // Only servers that currently claim established history need withdrawing.
        watchHistorySyncedAt: { not: null },
      },
      data: { watchHistorySyncedAt: null },
    });
  });

  it("issues no UPDATE at all for an empty list", async () => {
    // An unscoped `updateMany` here would mark EVERY server on the install and
    // pause every watchedByUser rule set at once.
    await expect(invalidateWatchHistoryEvidence([])).resolves.toBe(0);
    expect(m.updateMany).not.toHaveBeenCalled();
  });
});

describe("invalidateServersWithoutWatchHistory", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.updateMany.mockResolvedValue({ count: 0 });
  });

  it("selects on the absence of plays, not on any operation's own bookkeeping", async () => {
    // Used by restore, which truncates the whole database and re-inserts
    // servers from the file — the affected ids are not knowable up front.
    m.findMany.mockResolvedValue([{ id: "s1" }]);
    m.updateMany.mockResolvedValue({ count: 1 });

    await expect(invalidateServersWithoutWatchHistory()).resolves.toBe(1);

    expect(m.findMany.mock.calls[0][0].where).toEqual({
      watchHistorySyncedAt: { not: null },
      watchHistory: { none: {} },
    });
    expect(m.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["s1"] }, watchHistorySyncedAt: { not: null } },
      data: { watchHistorySyncedAt: null },
    });
  });

  it("withdraws nothing when every server still holds plays", async () => {
    m.findMany.mockResolvedValue([]);

    await expect(invalidateServersWithoutWatchHistory()).resolves.toBe(0);
    expect(m.updateMany).not.toHaveBeenCalled();
  });
});

describe("restartTracearrBackfill", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.updateMany.mockResolvedValue({ count: 0 });
  });

  it("drops the live readout's figures from the restarted walk's earlier slices", async () => {
    const old = beginTracearrImport("s1", "u1", { continuesBackfill: true });
    recordTracearrImportPage(old, { pass: "backfill", pages: 40, imported: 3900, oldestReached: null });
    endTracearrImport(old, { backfillContinues: true });

    await restartTracearrBackfill(["s1"]);

    const next = beginTracearrImport("s1", "u1", { continuesBackfill: true });
    expect(getTracearrImportActivity("s1")).toMatchObject({ pages: 0, imported: 0 });
    endTracearrImport(next);
  });

  it("reopens the archive walk from now, for Tracearr-mapped servers only", async () => {
    vi.useFakeTimers({ now: NOW });
    m.updateMany.mockResolvedValue({ count: 1 });

    await expect(restartTracearrBackfill(["s1", "s2"])).resolves.toBe(1);

    const arg = m.updateMany.mock.calls[0][0];
    expect(arg.where).toEqual({
      id: { in: ["s1", "s2"] },
      tracearrServerId: { not: null },
    });
    expect(arg.data.tracearrBackfillComplete).toBe(false);
    // The cursor is moved to NOW, not cleared: with no cursor the walk resumes
    // below the oldest stored row, which after a partial purge is the far end of
    // the archive — so nothing purged would be walked again.
    expect(arg.data.tracearrBackfillCursorAt).toEqual(NOW);
    // The restarted walk reads everything older than now, so an unfinished
    // forward window is covered by it — and would otherwise keep the play
    // history from being re-established once the walk completes.
    expect(arg.data).toHaveProperty("tracearrForwardResumeAt", null);
  });

  it("issues no UPDATE at all for an empty list", async () => {
    await expect(restartTracearrBackfill([])).resolves.toBe(0);
    expect(m.updateMany).not.toHaveBeenCalled();
  });
});

describe("restartTracearrBackfillWithoutPlays", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.updateMany.mockResolvedValue({ count: 0 });
    m.findMany.mockResolvedValue([]);
  });

  it("restarts the mapped servers that hold no Tracearr plays, through the client it is given", async () => {
    // Restore passes its transaction, so the restored walk state is never
    // visible un-restarted.
    vi.useFakeTimers({ now: NOW });
    const tx = {
      mediaServer: {
        findMany: vi.fn().mockResolvedValue([{ id: "s1" }]),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };

    await expect(
      restartTracearrBackfillWithoutPlays(tx as unknown as Parameters<typeof restartTracearrBackfillWithoutPlays>[0]),
    ).resolves.toBe(1);

    // Native plays say nothing about how far a Tracearr walk got.
    expect(tx.mediaServer.findMany.mock.calls[0][0].where).toEqual({
      tracearrServerId: { not: null },
      watchHistory: { none: { source: "TRACEARR" } },
    });
    expect(tx.mediaServer.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["s1"] }, tracearrServerId: { not: null } },
      data: {
        tracearrBackfillComplete: false,
        tracearrBackfillCursorAt: NOW,
        tracearrForwardResumeAt: null,
      },
    });
    expect(m.findMany).not.toHaveBeenCalled();
    expect(m.updateMany).not.toHaveBeenCalled();
  });

  it("restarts nothing when every mapped server still holds Tracearr plays", async () => {
    await expect(restartTracearrBackfillWithoutPlays()).resolves.toBe(0);
    expect(m.findMany).toHaveBeenCalledTimes(1);
    expect(m.updateMany).not.toHaveBeenCalled();
  });
});
