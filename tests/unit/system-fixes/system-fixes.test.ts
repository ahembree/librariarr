import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockExecute, mockInvalidate, mockEmit, mockFindServers, mockRestart, mockEnqueue, mockIsRetrying, mockWarn } =
  vi.hoisted(() => ({
    mockExecute: vi.fn(),
    mockInvalidate: vi.fn(),
    mockEmit: vi.fn(),
    mockFindServers: vi.fn(),
    mockRestart: vi.fn(),
    mockEnqueue: vi.fn(),
    mockIsRetrying: vi.fn(),
    mockWarn: vi.fn(),
  }));

vi.mock("@/lib/db", () => ({
  prisma: { $executeRawUnsafe: mockExecute, mediaServer: { findMany: mockFindServers } },
}));
vi.mock("@/lib/media/watch-evidence", () => ({ restartTracearrBackfill: mockRestart }));
vi.mock("@/lib/jobs/client", () => ({ enqueueJob: mockEnqueue, isJobRetrying: mockIsRetrying }));
vi.mock("@/lib/logger", () => ({ logger: { warn: mockWarn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("@/lib/cache/invalidate", () => ({ invalidateMediaCaches: mockInvalidate }));
vi.mock("@/lib/events/event-bus", () => ({ eventBus: { emit: mockEmit } }));

import { SYSTEM_FIXES, isSystemFixId } from "@/lib/system-fixes/catalog";
import { runSystemFix } from "@/lib/system-fixes/run";

describe("SYSTEM_FIXES", () => {
  it("has unique ids, titles and descriptions", () => {
    const ids = SYSTEM_FIXES.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const fix of SYSTEM_FIXES) {
      expect(fix.title.trim()).not.toBe("");
      expect(fix.description.trim()).not.toBe("");
    }
  });

  it("recognises only listed ids", () => {
    expect(isSystemFixId("resolution-aspect-ratio")).toBe(true);
    expect(isSystemFixId("tracearr-reread-history")).toBe(true);
    expect(isSystemFixId("unknown")).toBe(false);
    expect(isSystemFixId("")).toBe(false);
  });
});

describe("runSystemFix", () => {
  beforeEach(() => {
    mockExecute.mockReset();
  });

  it("scopes the update to the user and invalidates caches when rows changed", async () => {
    mockExecute.mockResolvedValue(4);
    await expect(runSystemFix("resolution-aspect-ratio", "u1")).resolves.toEqual({ changed: 4 });
    expect(mockExecute).toHaveBeenCalledWith(expect.stringContaining('UPDATE "MediaItem"'), "u1");
    expect(mockInvalidate).toHaveBeenCalledOnce();
    expect(mockEmit).toHaveBeenCalledWith({
      type: "sync:completed",
      userId: "u1",
      meta: { systemFix: "resolution-aspect-ratio", libraryTypes: ["MOVIE", "SERIES"] },
    });
  });

  it("leaves caches alone when nothing changed", async () => {
    mockExecute.mockResolvedValue(0);
    await expect(runSystemFix("resolution-aspect-ratio", "u1")).resolves.toEqual({ changed: 0 });
    expect(mockInvalidate).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it("propagates a database failure", async () => {
    mockExecute.mockRejectedValue(new Error("boom"));
    await expect(runSystemFix("resolution-aspect-ratio", "u1")).rejects.toThrow("boom");
    expect(mockInvalidate).not.toHaveBeenCalled();
  });
});

describe("runSystemFix: tracearr-reread-history", () => {
  beforeEach(() => {
    mockFindServers.mockReset();
    mockRestart.mockReset();
    mockEnqueue.mockReset().mockResolvedValue(true);
    mockIsRetrying.mockReset().mockResolvedValue(false);
  });

  it("restarts only finished walks of mapped servers and starts each one's first slice", async () => {
    mockFindServers.mockResolvedValue([{ id: "s1" }, { id: "s2" }]);
    mockRestart.mockResolvedValue(2);

    await expect(runSystemFix("tracearr-reread-history", "u1")).resolves.toEqual({ changed: 2 });
    expect(mockFindServers).toHaveBeenCalledWith({
      where: { userId: "u1", tracearrServerId: { not: null }, tracearrBackfillComplete: true },
      select: { id: true },
    });
    expect(mockRestart).toHaveBeenCalledWith(["s1", "s2"]);
    expect(mockEnqueue).toHaveBeenCalledTimes(2);
    expect(mockEnqueue).toHaveBeenCalledWith(
      "tracearr-backfill",
      { serverId: "s1" },
      expect.objectContaining({ jobKey: "tracearr-backfill:s1", maxAttempts: 3 }),
    );
    expect(mockEmit).toHaveBeenCalledWith({ type: "tracearr:import-progress", userId: "u1", meta: { serverId: "s2" } });
    // It changes no listing: no cache drop, no sync event.
    expect(mockInvalidate).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalledWith(expect.objectContaining({ type: "sync:completed" }));
  });

  it("leaves a backing-off slice to its retry and logs when the enqueue fails", async () => {
    mockFindServers.mockResolvedValue([{ id: "s1" }, { id: "s2" }]);
    mockRestart.mockResolvedValue(2);
    mockIsRetrying.mockImplementation(async (key: string) => key === "tracearr-backfill:s1");
    mockEnqueue.mockResolvedValue(false);

    await runSystemFix("tracearr-reread-history", "u1");
    expect(mockEnqueue).toHaveBeenCalledOnce();
    expect(mockEnqueue).toHaveBeenCalledWith("tracearr-backfill", { serverId: "s2" }, expect.anything());
    expect(mockWarn).toHaveBeenCalledWith("System", expect.stringContaining("s2"));
  });

  it("does nothing when no finished walk is left", async () => {
    mockFindServers.mockResolvedValue([]);
    mockRestart.mockResolvedValue(0);
    await expect(runSystemFix("tracearr-reread-history", "u1")).resolves.toEqual({ changed: 0 });
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });
});
