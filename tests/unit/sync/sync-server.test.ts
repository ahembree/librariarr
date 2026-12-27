import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Mocks

const { mockPrisma, mockClient, mockEmit, cancelWatch } = vi.hoisted(() => ({
  mockEmit: vi.fn(),
  // The watch-history phase's cancel watch, replaced by one each test drives
  // directly (the real poller is covered in cancel-watch.test.ts).
  cancelWatch: {
    controller: null as AbortController | null,
    stopped: false,
  },
  mockPrisma: {
    $queryRawUnsafe: vi.fn(),
    $executeRawUnsafe: vi.fn().mockResolvedValue(0),
    lifecycleException: { count: vi.fn() },
    // Original date added stays off (`original-added-at.ts`).
    appSettings: { findUnique: vi.fn().mockResolvedValue(null) },
  },
  mockClient: {
    bulkListingIncomplete: false,
    testConnection: vi.fn(),
    getLibraries: vi.fn(),
    getLibraryItems: vi.fn(),
    getLibraryShows: vi.fn(),
    getLibraryEpisodes: vi.fn(),
    getLibraryTracks: vi.fn(),
    getLibraryItemsPage: vi.fn(),
    getItemMetadata: vi.fn(),
    getWatchHistory: vi.fn(),
    getDetailedWatchHistory: vi.fn(),
    getSessions: vi.fn(),
    terminateSession: vi.fn(),
    fetchImage: vi.fn(),
    getWatchlistGuids: vi.fn(),
  },
}));

vi.mock("@/lib/db", () => ({
  // An item and its versions are written in one interactive transaction.
  prisma: Object.assign(mockPrisma, { $transaction: (fn: (tx: typeof mockPrisma) => unknown) => fn(mockPrisma) }),
}));

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/media-server/factory", () => ({
  createMediaServerClient: vi.fn(() => mockClient),
}));

vi.mock("@/lib/image-cache/image-cache", () => ({
  invalidateCachedUrls: vi.fn(),
  normalizeCacheUrl: vi.fn((url: string) => url),
}));

vi.mock("@/lib/dedup/compute-dedup-key", () => ({
  computeDedupKey: vi.fn(() => "dedup-key-mock"),
}));

vi.mock("@/lib/dedup/recompute-canonical", () => ({
  recomputeCanonical: vi.fn(),
}));

// Cast and crew are written and linked against the real database in
// tests/integration/sync/credits.test.ts; here the writers are stubs.
vi.mock("@/lib/people/credits", () => ({
  alignSeriesCastKeys: vi.fn(async () => 0),
  loadSeriesCastVersions: vi.fn(async () => new Map()),
  pruneOrphanPeople: vi.fn(async () => ({ sources: 0, people: 0 })),
  pruneSeriesCast: vi.fn(async () => 0),
  seriesKeyOfShow: vi.fn(() => "series-key-mock"),
  writeItemCredits: vi.fn(async () => []),
  writeSeriesCast: vi.fn(async () => []),
}));
vi.mock("@/lib/people/person-links", () => ({ recomputePersonLinks: vi.fn(async () => ({ merged: 0 })) }));
vi.mock("@/lib/people/external-ids", () => ({ fillPersonExternalIds: vi.fn(async () => ({ checked: 0, failed: 0 })) }));

vi.mock("@/lib/db-retry", () => ({
  withDeadlockRetry: vi.fn((_label: string, fn: () => Promise<unknown>) => fn()),
}));

vi.mock("@/lib/cache/memory-cache", () => ({
  appCache: { invalidate: vi.fn(), invalidatePrefix: vi.fn(), clear: vi.fn() },
}));

vi.mock("@/lib/resolution", () => ({
  resolveMediaResolution: vi.fn(() => undefined),
}));

vi.mock("@/lib/sync/sync-semaphore", () => ({
  acquireSyncSlot: vi.fn(),
  releaseSyncSlot: vi.fn(),
}));

vi.mock("@/lib/sync/sync-watch-history", () => ({
  syncWatchHistory: vi.fn().mockResolvedValue({ count: 0 }),
}));

vi.mock("@/lib/sync/watch-reconcile", () => ({
  reconcileWatchStateFromHistory: vi.fn().mockResolvedValue(0),
  loadWatchCountsFromHistory: vi.fn().mockResolvedValue(new Map()),
  loadLibraryWatchCountsFromHistory: vi.fn(async () => new Map()),
}));

vi.mock("@/lib/http-retry", () => ({
  configureRetry: vi.fn(),
  NO_RETRY: { __noRetry: true },
  NO_BREAKER_MARK: { __noBreakerMark: true },
}));

vi.mock("@/lib/events/event-bus", () => ({
  eventBus: { emit: mockEmit },
}));

vi.mock("@/lib/sync/cancel-watch", () => ({
  watchForCancel: () => {
    const controller = new AbortController();
    cancelWatch.controller = controller;
    cancelWatch.stopped = false;
    return { signal: controller.signal, stop: () => { cancelWatch.stopped = true; } };
  },
}));

import {
  detectDynamicRange,
  detectAudioProfile,
  syncMediaServer,
  processBatch,
} from "@/lib/sync/sync-server";
import { createMediaServerClient } from "@/lib/media-server/factory";
import { PlexClient } from "@/lib/plex/client";
import { MediaItemNotFoundError } from "@/lib/media-server/client";
import type { MediaStream, MediaPart } from "@/lib/media-server/types";

// Note: detectDynamicRangeFromFilename and detectAudioProfileFromFilename
// are already thoroughly tested in tests/unit/sync/detection.test.ts.
// Here we focus on detectDynamicRange, detectAudioProfile (with stream metadata),
// and the main syncMediaServer orchestrator.

// Helper to search through raw SQL calls by SQL pattern and optional parameter value
function findDbCalls(sqlPattern: string, paramValue?: string): unknown[][] {
  return mockPrisma.$queryRawUnsafe.mock.calls.filter(
    (args: unknown[]) => {
      const sql = String(args[0]);
      if (!sql.includes(sqlPattern)) return false;
      if (paramValue === undefined) return true;
      return args.includes(paramValue);
    },
  );
}

describe("detectDynamicRange (stream-based)", () => {
  it("returns Dolby Vision for DOVI rangeType", () => {
    const stream = { videoRangeType: "DOVIWithHDR10" } as MediaStream;
    expect(detectDynamicRange(stream, null)).toBe("Dolby Vision");
  });

  it("returns HDR10+ for HDR10Plus rangeType", () => {
    const stream = { videoRangeType: "HDR10Plus" } as MediaStream;
    expect(detectDynamicRange(stream, null)).toBe("HDR10+");
  });

  it("returns HDR10 for HDR10 rangeType", () => {
    const stream = { videoRangeType: "HDR10" } as MediaStream;
    expect(detectDynamicRange(stream, null)).toBe("HDR10");
  });

  it("returns HLG for HLG rangeType", () => {
    const stream = { videoRangeType: "HLG" } as MediaStream;
    expect(detectDynamicRange(stream, null)).toBe("HLG");
  });

  it("returns HDR10 for PQ rangeType", () => {
    const stream = { videoRangeType: "PQ" } as MediaStream;
    expect(detectDynamicRange(stream, null)).toBe("HDR10");
  });

  it("returns SDR for SDR rangeType", () => {
    const stream = { videoRangeType: "SDR" } as MediaStream;
    expect(detectDynamicRange(stream, null)).toBe("SDR");
  });

  it("returns Dolby Vision for DOVIPresent flag", () => {
    const stream = { DOVIPresent: true } as MediaStream;
    expect(detectDynamicRange(stream, null)).toBe("Dolby Vision");
  });

  it("returns HDR10+ for HDR10PlusPresent flag", () => {
    const stream = { HDR10PlusPresent: true } as MediaStream;
    expect(detectDynamicRange(stream, null)).toBe("HDR10+");
  });

  it("falls back to filename when no stream data", () => {
    expect(detectDynamicRange(undefined, "/movies/Movie.DV.mkv")).toBe("Dolby Vision");
    expect(detectDynamicRange(undefined, null)).toBe("SDR");
  });

  it("returns HDR for generic HDR rangeType", () => {
    const stream = { videoRangeType: "HDR" } as MediaStream;
    expect(detectDynamicRange(stream, null)).toBe("HDR");
  });
});

describe("detectAudioProfile (stream-based)", () => {
  it("returns Dolby Atmos from audioSpatialFormat", () => {
    const stream = { audioSpatialFormat: "DolbyAtmos" } as MediaStream;
    expect(detectAudioProfile(stream, undefined, null)).toBe("Dolby Atmos");
  });

  it("returns DTS:X from audioSpatialFormat", () => {
    const stream = { audioSpatialFormat: "DTSX" } as MediaStream;
    expect(detectAudioProfile(stream, undefined, null)).toBe("DTS:X");
  });

  it("returns Dolby Atmos from display title", () => {
    const stream = { extendedDisplayTitle: "English (TrueHD 7.1 Atmos)" } as MediaStream;
    expect(detectAudioProfile(stream, undefined, null)).toBe("Dolby Atmos");
  });

  it("returns DTS:X from display title", () => {
    const stream = { displayTitle: "English (DTS:X 7.1)" } as MediaStream;
    expect(detectAudioProfile(stream, undefined, null)).toBe("DTS:X");
  });

  it("returns DTS-HD MA from display title", () => {
    const stream = { displayTitle: "English (DTS-HD MA 5.1)" } as MediaStream;
    expect(detectAudioProfile(stream, undefined, null)).toBe("DTS-HD MA");
  });

  it("returns Dolby TrueHD from display title", () => {
    const stream = { displayTitle: "English (TrueHD 7.1)" } as MediaStream;
    expect(detectAudioProfile(stream, undefined, null)).toBe("Dolby TrueHD");
  });

  it("returns Dolby TrueHD from stream profile field", () => {
    const stream = { profile: "truehd" } as MediaStream;
    expect(detectAudioProfile(stream, undefined, null)).toBe("Dolby TrueHD");
  });

  it("returns DTS-HD MA from part audioProfile", () => {
    const part = { audioProfile: "ma" } as MediaPart;
    expect(detectAudioProfile(undefined as unknown as MediaStream, part, null)).toBe("DTS-HD MA");
  });

  it("falls back to filename when no stream/part data", () => {
    expect(detectAudioProfile(undefined, undefined, "/movies/Movie.TrueHD.Atmos.mkv")).toBe("Dolby Atmos");
    expect(detectAudioProfile(undefined, undefined, null)).toBeNull();
  });
});

describe("syncMediaServer", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Default: sync job creation
    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO "SyncJob"')) {
        return [{ id: "sync-job-id" }];
      }
      if (sql.includes('SELECT "cancelRequested"')) {
        return [{ cancelRequested: false }];
      }
      if (sql.includes('UPDATE "SyncJob"')) {
        // The PENDING → RUNNING flip is conditional and reads its RETURNING row.
        return [{ id: "sync-job-id" }];
      }
      if (sql.includes('SELECT') && sql.includes('"MediaServer"')) {
        return [{
          id: "server-1",
          name: "Test Plex",
          url: "http://plex:32400",
          accessToken: "token",
          type: "PLEX",
          userId: "user-1",
          tlsSkipVerify: false,
          enabled: true,
        }];
      }
      if (sql.includes('SELECT') && sql.includes('"Library"') && sql.includes('enabled')) {
        return [];
      }
      if (sql.includes('DELETE FROM "MediaItem"')) {
        return [];
      }
      if (sql.includes('SELECT') && sql.includes('"MediaItem"') && sql.includes('thumbUrl')) {
        return [];
      }
      if (sql.includes('INSERT INTO "MediaItem"')) {
        return [];
      }
      if (sql.includes('SELECT') && sql.includes('"Library"') && sql.includes('"key"')) {
        return [];
      }
      return [];
    });

    mockClient.testConnection.mockResolvedValue({ ok: true, serverName: "Test Plex" });
    mockClient.getLibraries.mockResolvedValue([]);
  });

  it("syncs watch history (which reconciles play state) by default", async () => {
    const { syncWatchHistory } = await import("@/lib/sync/sync-watch-history");
    const { reconcileWatchStateFromHistory } = await import("@/lib/sync/watch-reconcile");

    await syncMediaServer("server-1");

    // `reconcileAll`: after a full item sync the whole server is reconciled,
    // inside syncWatchHistory — so the sync must not do it twice itself.
    expect(syncWatchHistory).toHaveBeenCalledWith("server-1", undefined, expect.any(AbortSignal), { reconcileAll: true });
    expect(reconcileWatchStateFromHistory).not.toHaveBeenCalled();
  });

  it("reconciles play state from stored history when the watch-history scan is skipped", async () => {
    const { syncWatchHistory } = await import("@/lib/sync/sync-watch-history");
    const { reconcileWatchStateFromHistory } = await import("@/lib/sync/watch-reconcile");

    await syncMediaServer("server-1", undefined, { skipWatchHistory: true });

    expect(syncWatchHistory).not.toHaveBeenCalled();
    // The item upserts wrote account-scoped playCount/lastPlayedAt (the admin's
    // own views on Plex, nothing at all on Jellyfin/Emby). Without this the
    // per-library fan-out from /api/sync/by-type would leave every item it
    // touched reporting the owner's last play instead of the household's.
    expect(reconcileWatchStateFromHistory).toHaveBeenCalledWith("server-1");
  });

  it("does not fail the sync when reconciling stored play state throws", async () => {
    const { reconcileWatchStateFromHistory } = await import("@/lib/sync/watch-reconcile");
    vi.mocked(reconcileWatchStateFromHistory).mockRejectedValueOnce(new Error("db down"));

    await syncMediaServer("server-1", undefined, { skipWatchHistory: true });

    const completedCalls = findDbCalls('UPDATE "SyncJob"', "COMPLETED");
    expect(completedCalls.length).toBeGreaterThan(0);
  });

  it("logs what triggered the sync on the start line", async () => {
    const { logger } = await import("@/lib/logger");
    await syncMediaServer("server-1", undefined, { trigger: "scheduled sync" });
    expect(logger.info).toHaveBeenCalledWith(
      "Sync",
      'Starting sync for server "Test Plex" — triggered by scheduled sync',
    );
  });

  it("names the library scope and flags a caller that gave no trigger", async () => {
    // An unexplained sync must be visible as such, not silent: the whole point
    // is that an off-schedule sync with no stated cause reads as a bug.
    const { logger } = await import("@/lib/logger");
    await syncMediaServer("server-1", "3");
    expect(logger.info).toHaveBeenCalledWith(
      "Sync",
      'Starting sync for server "Test Plex" (library key 3) — triggered by an unrecorded caller',
    );
  });

  it("creates a sync job and acquires semaphore", async () => {
    const { acquireSyncSlot, releaseSyncSlot } = await import("@/lib/sync/sync-semaphore");
    await syncMediaServer("server-1");
    // No requested row and none queued: the run inserts its own PENDING row.
    const inserts = findDbCalls('INSERT INTO "SyncJob"');
    expect(inserts).toHaveLength(1);
    expect(inserts[0].slice(2, 4)).toEqual(["server-1", "PENDING"]);
    expect(acquireSyncSlot).toHaveBeenCalledTimes(1);
    expect(releaseSyncSlot).toHaveBeenCalledTimes(1);
    expect(vi.mocked(acquireSyncSlot).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(releaseSyncSlot).mock.invocationCallOrder[0],
    );
  });

  it("throws when server not found", async () => {
    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO "SyncJob"')) return [{ id: "sync-job-id" }];
      if (sql.includes('UPDATE "SyncJob"')) return [{ id: "sync-job-id" }];
      if (sql.includes('SELECT') && sql.includes('"MediaServer"')) return [];
      return [];
    });

    await expect(syncMediaServer("nonexistent")).rejects.toThrow("MediaServer not found");
    // The row it claimed is closed rather than left RUNNING.
    expect(findDbCalls('UPDATE "SyncJob"', "FAILED")).toHaveLength(1);
  });

  it("cancels sync for disabled server", async () => {
    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO "SyncJob"')) return [{ id: "sync-job-id" }];
      if (sql.includes('UPDATE "SyncJob"')) return [{ id: "sync-job-id" }];
      if (sql.includes('SELECT') && sql.includes('"MediaServer"')) {
        return [{
          id: "server-1",
          name: "Disabled Server",
          url: "http://plex:32400",
          accessToken: "token",
          type: "PLEX",
          userId: "user-1",
          tlsSkipVerify: false,
          enabled: false,
        }];
      }
      return [];
    });

    await syncMediaServer("server-1");

    // Should have updated job status to CANCELLED (passed as $1 param)
    const cancelCalls = findDbCalls('UPDATE "SyncJob"', "CANCELLED");
    expect(cancelCalls.length).toBeGreaterThan(0);
  });

  it("syncs empty library list successfully", async () => {
    mockClient.getLibraries.mockResolvedValue([]);

    await syncMediaServer("server-1");

    // Should complete without error — sync job should be COMPLETED
    const completedCalls = findDbCalls('UPDATE "SyncJob"', "COMPLETED");
    expect(completedCalls.length).toBeGreaterThan(0);
  });

  it("skips disabled libraries", async () => {
    mockClient.getLibraries.mockResolvedValue([
      { key: "1", title: "Movies", type: "movie", agent: "", scanner: "" },
      { key: "2", title: "TV Shows", type: "show", agent: "", scanner: "" },
    ]);

    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO "SyncJob"')) return [{ id: "sync-job-id" }];
      // A missing row reads as cancelled, so the flag must be answered for
      // the run to reach the libraries at all.
      if (sql.includes('SELECT "cancelRequested"')) return [{ cancelRequested: false }];
      if (sql.includes('UPDATE "SyncJob"')) return [{ id: "sync-job-id" }];
      if (sql.includes('SELECT') && sql.includes('"MediaServer"')) {
        return [{
          id: "server-1",
          name: "Test Plex",
          url: "http://plex:32400",
          accessToken: "token",
          type: "PLEX",
          userId: "user-1",
          tlsSkipVerify: false,
          enabled: true,
        }];
      }
      if (sql.includes('SELECT') && sql.includes('"Library"') && sql.includes('enabled')) {
        return [{ key: "2" }]; // Library 2 is disabled
      }
      // Library upsert (RETURNING "id","enabled") for the enabled library
      if (sql.includes('INSERT INTO "Library"')) {
        return [{ id: "lib-1", enabled: true }];
      }
      if (sql.includes('SELECT') && sql.includes('"MediaItem"') && sql.includes('thumbUrl')) {
        return [];
      }
      if (sql.includes('DELETE FROM "MediaItem"')) {
        return [];
      }
      if (sql.includes('SELECT') && sql.includes('"Library"') && sql.includes('"key"')) {
        return [];
      }
      return [];
    });

    // Mock getLibraryItemsPage for the movie library sync
    mockClient.getLibraryItemsPage.mockResolvedValue({ items: [], total: 0 });

    await syncMediaServer("server-1");

    // Only the enabled library is listed; the disabled one is never touched.
    expect(mockClient.getLibraryItemsPage).toHaveBeenCalledWith("1", "movie", 0, expect.any(Number));
    expect(mockClient.getLibraryItemsPage).not.toHaveBeenCalledWith("2", expect.anything(), expect.anything(), expect.anything());
    expect(mockClient.getLibraryShows).not.toHaveBeenCalled();
    expect(findDbCalls('INSERT INTO "Library"', "2")).toHaveLength(0);
    expect(findDbCalls('UPDATE "SyncJob"', "COMPLETED").length).toBeGreaterThan(0);
  });

  it("releases semaphore even on error", async () => {
    const { releaseSyncSlot } = await import("@/lib/sync/sync-semaphore");

    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO "SyncJob"')) return [{ id: "sync-job-id" }];
      if (sql.includes('UPDATE "SyncJob"')) return [{ id: "sync-job-id" }];
      if (sql.includes('SELECT') && sql.includes('"MediaServer"')) {
        throw new Error("DB error");
      }
      return [];
    });

    await expect(syncMediaServer("server-1")).rejects.toThrow();
    expect(releaseSyncSlot).toHaveBeenCalledOnce();
  });

  it("updates server name if changed", async () => {
    mockClient.testConnection.mockResolvedValue({ ok: true, serverName: "New Name" });
    mockClient.getLibraries.mockResolvedValue([]);

    await syncMediaServer("server-1");

    const nameUpdateCalls = findDbCalls('UPDATE "MediaServer"', "New Name");
    expect(nameUpdateCalls.length).toBeGreaterThan(0);
  });
});

// The stale purge cascades RuleMatch AND LifecycleException rows away with the
// MediaItems it deletes, so a spurious purge silently strips "never delete
// this" lifecycle protection. These tests pin the guard conditions.
describe("syncMediaServer stale-item purge guard", () => {
  const STALE_ROW = { id: "stale-1", ratingKey: "rk-stale", thumbUrl: null, parentThumbUrl: null, seasonThumbUrl: null };

  function mockSyncDb(opts: { staleRows?: (typeof STALE_ROW)[]; existingCount?: bigint }) {
    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO "SyncJob"')) return [{ id: "sync-job-id" }];
      if (sql.includes('SELECT "cancelRequested"')) return [{ cancelRequested: false }];
      if (sql.includes('SELECT "id" FROM "SyncJob"')) return [{ id: "sync-job-id" }];
      if (sql.includes('UPDATE "SyncJob"')) return [{ id: "sync-job-id" }];
      if (sql.includes('SELECT') && sql.includes('"MediaServer"')) {
        return [{
          id: "server-1", name: "Test Plex", url: "http://plex:32400",
          accessToken: "token", type: "PLEX", userId: "user-1",
          tlsSkipVerify: false, enabled: true,
        }];
      }
      if (sql.includes('INSERT INTO "Library"')) return [{ id: "lib-1", enabled: true }];
      if (sql.includes('SELECT') && sql.includes('"Library"') && sql.includes('enabled')) return [];
      if (sql.includes('COUNT(*)') && sql.includes('"MediaItem"')) {
        return [{ count: opts.existingCount ?? BigInt(0) }];
      }
      // Stale-item candidate select (updatedAt < librarySyncStart)
      if (sql.includes('"updatedAt"<$2')) return opts.staleRows ?? [];
      // Existing-thumbs page prefetch
      if (sql.includes('"ratingKey" = ANY')) return [];
      if (sql.includes('INSERT INTO "MediaItem"')) return [];
      return [];
    });
    mockClient.getLibraries.mockResolvedValue([
      { key: "1", title: "Movies", type: "movie", agent: "", scanner: "" },
    ]);
    mockPrisma.lifecycleException.count.mockResolvedValue(0);
  }

  const staleDelete = () => findDbCalls('DELETE FROM "MediaItem" WHERE "id" = ANY');

  beforeEach(() => {
    vi.clearAllMocks();
    mockClient.testConnection.mockResolvedValue({ ok: true, serverName: "Test Plex" });
    // Each stale candidate is confirmed with the server before it is deleted.
    // By default the server answers "gone" — the purge-path tests below are
    // about the traversal guards; the confirmation has its own tests.
    mockClient.getItemMetadata.mockReset();
    mockClient.getItemMetadata.mockImplementation(async (key: string) => {
      throw new MediaItemNotFoundError(key);
    });
  });

  it("refuses to wipe a previously populated library when the server returns zero items", async () => {
    // A flaky "HTTP 200 + empty list + total=0" response must NOT purge —
    // the wipe would cascade away every lifecycle exception in the library.
    mockSyncDb({ staleRows: [STALE_ROW], existingCount: BigInt(42) });
    mockClient.getLibraryItemsPage.mockResolvedValue({ items: [], total: 0 });

    await syncMediaServer("server-1");

    expect(staleDelete().length).toBe(0);
    // The stale-candidate select must not even run
    expect(findDbCalls('"updatedAt"<$2').length).toBe(0);
    expect(findDbCalls('UPDATE "SyncJob"', "COMPLETED").length).toBeGreaterThan(0);
  });

  it("skips the purge when a silently truncated page yields fewer items than the reported total", async () => {
    // Server reports 10 items but returns a single short page of 1 (silent
    // truncation) — previously the short page counted as "reached the end"
    // and the untouched remainder was wiped.
    mockSyncDb({ staleRows: [STALE_ROW] });
    mockClient.getLibraryItemsPage.mockResolvedValue({
      items: [{ ratingKey: "rk1", title: "Movie A", type: "movie" }],
      total: 10,
    });

    await syncMediaServer("server-1");

    expect(staleDelete().length).toBe(0);
    expect(findDbCalls('"updatedAt"<$2').length).toBe(0);
    expect(findDbCalls('UPDATE "SyncJob"', "COMPLETED").length).toBeGreaterThan(0);
  });

  it("purges stale rows after a complete traversal and surfaces cascaded exceptions", async () => {
    mockSyncDb({ staleRows: [STALE_ROW] });
    mockClient.getLibraryItemsPage.mockResolvedValue({
      items: [{ ratingKey: "rk1", title: "Movie A", type: "movie" }],
      total: 1,
    });
    mockPrisma.lifecycleException.count.mockResolvedValue(2);

    await syncMediaServer("server-1");

    expect(staleDelete().length).toBe(1);
    expect(staleDelete()[0][1]).toEqual(["stale-1"]);
    // The purge checks how many lifecycle exceptions it is about to cascade away
    expect(mockPrisma.lifecycleException.count).toHaveBeenCalledWith({
      where: { mediaItemId: { in: ["stale-1"] } },
    });
    // ...and says so, since the exceptions do not come back with the item.
    const { logger } = await import("@/lib/logger");
    expect(logger.warn).toHaveBeenCalledWith(
      "Sync",
      'Removing 1 stale item(s) from library "Movies" deletes 2 lifecycle exception(s) attached to them — re-create the exception(s) if the item(s) reappear',
    );
    expect(findDbCalls('UPDATE "SyncJob"', "COMPLETED").length).toBeGreaterThan(0);
  });

  it("runs the stale check for an empty listing when the library holds no rows either", async () => {
    // Zero items fetched but the library had no rows either — nothing to
    // protect, the (empty) purge path is allowed through.
    mockSyncDb({ staleRows: [], existingCount: BigInt(0) });
    mockClient.getLibraryItemsPage.mockResolvedValue({ items: [], total: 0 });

    await syncMediaServer("server-1");

    // Stale select ran (guard not tripped), found nothing, deleted nothing.
    expect(findDbCalls('"updatedAt"<$2').length).toBe(1);
    expect(staleDelete().length).toBe(0);
  });

  it("skips non-media containers without disabling the stale-item purge", async () => {
    // A collection is not a media item: it has no file, no streams and no
    // size, so storing it produces a phantom row in the library listing.
    // It must NOT be upserted — but it DOES still count toward the traversal
    // totals, because the server counted it in the total it reported. Dropping
    // it silently would leave libraryItemCount(2) < total(3) and permanently
    // disable the purge for every library that contains a collection.
    mockSyncDb({ staleRows: [STALE_ROW] });
    mockClient.getLibraryItemsPage.mockResolvedValue({
      items: [
        { ratingKey: "rk1", title: "Movie A", type: "movie" },
        { ratingKey: "coll-1", title: "Leaving Soon", type: "collection" },
        { ratingKey: "rk2", title: "Movie B", type: "movie" },
      ],
      total: 3,
    });

    await syncMediaServer("server-1");

    const inserts = findDbCalls('INSERT INTO "MediaItem"');
    expect(inserts.length).toBe(1);
    expect(inserts[0]).toContain("rk1");
    expect(inserts[0]).toContain("rk2");
    expect(inserts[0]).not.toContain("coll-1");

    // Traversal still counted 3/3, so the purge ran normally.
    expect(staleDelete().length).toBe(1);
    expect(findDbCalls('UPDATE "SyncJob"', "COMPLETED").length).toBeGreaterThan(0);
  });

  it("refuses to wipe a populated library when every item the server returned was a container", async () => {
    // The zero-item guard asks "did we store any real media?", NOT "did we see
    // any rows?". A listing of nothing but collections resolves to zero real
    // items, so it must be treated exactly like an empty listing — otherwise
    // the purge wipes the library and cascades away its lifecycle exceptions.
    mockSyncDb({ staleRows: [STALE_ROW], existingCount: BigInt(42) });
    mockClient.getLibraryItemsPage.mockResolvedValue({
      items: [
        { ratingKey: "coll-1", title: "Leaving Soon", type: "collection" },
        { ratingKey: "coll-2", title: "Oscar Winners", type: "collection" },
      ],
      total: 2,
    });

    await syncMediaServer("server-1");

    expect(staleDelete().length).toBe(0);
    expect(findDbCalls('"updatedAt"<$2').length).toBe(0);
  });

  it("keeps paging past an all-container page instead of ending the traversal early", async () => {
    // A page that filters down to nothing must not look like the end of the
    // library — the page offset advances by the RAW page size, so the next
    // window still starts in the right place and the purge accounting holds.
    mockSyncDb({ staleRows: [STALE_ROW] });
    const containerPage = Array.from({ length: 500 }, (_, i) => ({
      ratingKey: `coll-${i}`,
      title: `Collection ${i}`,
      type: "collection",
    }));
    mockClient.getLibraryItemsPage
      .mockResolvedValueOnce({ items: containerPage, total: 501 })
      .mockResolvedValueOnce({
        items: [{ ratingKey: "rk1", title: "Movie A", type: "movie" }],
        total: 501,
      });

    await syncMediaServer("server-1");

    // Second page was requested at offset 500 (raw size), not 0.
    expect(mockClient.getLibraryItemsPage).toHaveBeenNthCalledWith(2, "1", "movie", 500, 500);
    const inserts = findDbCalls('INSERT INTO "MediaItem"');
    expect(inserts.length).toBe(1);
    expect(inserts[0]).toContain("rk1");
    // 500 skipped + 1 upserted == the reported total, so the purge still runs.
    expect(staleDelete().length).toBe(1);
  });

  // "The traversal did not touch it" is not "the server deleted it". The listing
  // is read by offset, so a library that changes while it is read shifts under
  // the pager — one item removed before the current offset and one added after
  // it, and the item that slid into the window already read is never seen while
  // the counts still add up. Only the server's own "gone" may delete a row.
  describe("stale candidates are confirmed with the server first", () => {
    const completeTraversal = () =>
      mockClient.getLibraryItemsPage.mockResolvedValue({
        items: [{ ratingKey: "rk1", title: "Movie A", type: "movie" }],
        total: 1,
      });

    it("asks the server about each candidate by its rating key", async () => {
      mockSyncDb({ staleRows: [STALE_ROW] });
      completeTraversal();

      await syncMediaServer("server-1");

      expect(mockClient.getItemMetadata).toHaveBeenCalledWith("rk-stale");
      expect(staleDelete().length).toBe(1);
    });

    it("keeps a candidate the server still has in this library", async () => {
      mockSyncDb({ staleRows: [STALE_ROW] });
      completeTraversal();
      mockClient.getItemMetadata.mockResolvedValue({
        ratingKey: "rk-stale", title: "Still Here", type: "movie", librarySectionID: 1,
      });

      await syncMediaServer("server-1");

      expect(staleDelete().length).toBe(0);
      expect(findDbCalls('UPDATE "SyncJob"', "COMPLETED").length).toBeGreaterThan(0);
    });

    it("keeps a candidate when the server cannot answer for it", async () => {
      // A timeout, a 5xx or the circuit breaker is not evidence of deletion.
      mockSyncDb({ staleRows: [STALE_ROW] });
      completeTraversal();
      mockClient.getItemMetadata.mockRejectedValue(new Error("timeout of 30000ms exceeded"));

      await syncMediaServer("server-1");

      expect(staleDelete().length).toBe(0);
    });

    it("keeps a candidate when a client resolves nothing", async () => {
      // Contracted to throw instead, so nothing here proves the item is gone.
      mockSyncDb({ staleRows: [STALE_ROW] });
      completeTraversal();
      mockClient.getItemMetadata.mockResolvedValue(undefined);

      await syncMediaServer("server-1");

      expect(staleDelete().length).toBe(0);
    });

    it("deletes a candidate answered with a bare HTTP 404", async () => {
      mockSyncDb({ staleRows: [STALE_ROW] });
      completeTraversal();
      mockClient.getItemMetadata.mockRejectedValue(
        Object.assign(new Error("Request failed with status code 404"), { response: { status: 404 } }),
      );

      await syncMediaServer("server-1");

      expect(staleDelete().length).toBe(1);
    });

    it("deletes a candidate that now belongs to another library section", async () => {
      mockSyncDb({ staleRows: [STALE_ROW] });
      completeTraversal();
      mockClient.getItemMetadata.mockResolvedValue({
        ratingKey: "rk-stale", title: "Moved", type: "movie", librarySectionID: 7,
      });

      await syncMediaServer("server-1");

      expect(staleDelete().length).toBe(1);
    });

    // A rating key is a row id the server may hand to a different item. One
    // that now names something this library never stores — another type, or a
    // collection/playlist — in this very section is not the stored movie, so
    // the section match alone must not keep the row alive forever.
    it("deletes a candidate whose rating key now names another type of item in this section", async () => {
      mockSyncDb({ staleRows: [STALE_ROW] });
      completeTraversal();
      mockClient.getItemMetadata.mockResolvedValue({
        ratingKey: "rk-stale", title: "Season 1", type: "season", librarySectionID: 1,
      });

      await syncMediaServer("server-1");

      expect(staleDelete().length).toBe(1);
    });

    it("deletes a candidate whose rating key now names a collection in this section", async () => {
      mockSyncDb({ staleRows: [STALE_ROW] });
      completeTraversal();
      mockClient.getItemMetadata.mockResolvedValue({
        ratingKey: "rk-stale", title: "Leaving Soon", type: "collection", librarySectionID: 1,
      });

      await syncMediaServer("server-1");

      expect(staleDelete().length).toBe(1);
    });

    describe("on a server whose items name no library (Jellyfin/Emby)", () => {
      const client = mockClient as typeof mockClient & { resolveLibraryKey?: ReturnType<typeof vi.fn> };
      afterEach(() => {
        delete client.resolveLibraryKey;
      });

      it("asks which library holds the item and keeps it when it is this one", async () => {
        mockSyncDb({ staleRows: [STALE_ROW] });
        completeTraversal();
        mockClient.getItemMetadata.mockResolvedValue({ ratingKey: "rk-stale", title: "Here", type: "movie" });
        client.resolveLibraryKey = vi.fn().mockResolvedValue("1");

        await syncMediaServer("server-1");

        expect(client.resolveLibraryKey).toHaveBeenCalledWith("rk-stale");
        expect(staleDelete().length).toBe(0);
      });

      it("deletes it when another library holds it", async () => {
        mockSyncDb({ staleRows: [STALE_ROW] });
        completeTraversal();
        mockClient.getItemMetadata.mockResolvedValue({ ratingKey: "rk-stale", title: "Moved", type: "movie" });
        client.resolveLibraryKey = vi.fn().mockResolvedValue("other-library");

        await syncMediaServer("server-1");

        expect(staleDelete().length).toBe(1);
      });

      it("keeps it when the library lookup fails or finds none", async () => {
        mockSyncDb({ staleRows: [STALE_ROW, { ...STALE_ROW, id: "stale-2", ratingKey: "rk-2" }] });
        completeTraversal();
        mockClient.getItemMetadata.mockImplementation(async (key: string) => ({ ratingKey: key, title: "?", type: "movie" }));
        client.resolveLibraryKey = vi.fn(async (key: string) => {
          if (key === "rk-2") throw new Error("timeout");
          return null;
        });

        await syncMediaServer("server-1");

        expect(staleDelete().length).toBe(0);
      });
    });

    it("deletes only the confirmed ones out of a mixed set", async () => {
      const gone = { ...STALE_ROW, id: "stale-gone", ratingKey: "rk-gone" };
      const kept = { ...STALE_ROW, id: "stale-kept", ratingKey: "rk-kept" };
      mockSyncDb({ staleRows: [gone, kept] });
      completeTraversal();
      mockClient.getItemMetadata.mockImplementation(async (key: string) => {
        if (key === "rk-gone") throw new MediaItemNotFoundError(key);
        return { ratingKey: key, title: "Kept", type: "movie", librarySectionID: 1 };
      });

      await syncMediaServer("server-1");

      const deletes = staleDelete();
      expect(deletes.length).toBe(1);
      expect(deletes[0][1]).toEqual(["stale-gone"]);
    });
  });
});

describe("MediaItem upsert: non-regressive play state", () => {
  // `playCount`/`lastPlayedAt` are the two columns destructive lifecycle rules
  // read ("not played in N months", `playCount = 0`), and every OTHER writer of
  // them is monotonic — both `watch-reconcile.ts` helpers use GREATEST /
  // Math.max, and the Tracearr importer's ON CONFLICT merge does too. The item
  // upsert was the one that was not, which made that stated invariant false.
  //
  // Both of `buildItemData`'s inputs can legitimately read zero for an item
  // somebody else watched: Plex metadata carries only the admin token's own
  // `viewCount`, Jellyfin/Emby `UserData` only the admin user's plays,
  // and `loadWatchCountsFromHistory` returns nothing while `WatchHistory` is
  // empty. `WatchHistory` IS empty, deliberately, from the moment a server's
  // watch-history source is switched until the newest-first Tracearr re-import
  // reaches back — hours. Any sync landing in that window wrote
  // `playCount = 0, lastPlayedAt = null` over the real values for every item
  // only another household member had watched, and the trailing reconcile could
  // not undo it: it is monotonic over a table that is, at that moment, empty.
  //
  // Unlike `watchedByUser`, these two are NOT gated by the evaluability guard,
  // so nothing else stands between that and a whole-library DELETE.
  function upsertSql(): string {
    const call = mockPrisma.$queryRawUnsafe.mock.calls.find((args: unknown[]) =>
      String(args[0]).includes('INSERT INTO "MediaItem"'),
    );
    if (!call) throw new Error("no MediaItem upsert was issued");
    return String(call[0]);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.$queryRawUnsafe.mockResolvedValue([]);
  });

  it("merges playCount and lastPlayedAt with GREATEST, never a bare overwrite", async () => {
    await processBatch(
      [{ ratingKey: "100", title: "A Movie", type: "movie" } as never],
      "lib-1",
      "MOVIE",
      new Map(),
      new Map(),
    );

    const sql = upsertSql();
    expect(sql).toContain('"playCount"=GREATEST(EXCLUDED."playCount","MediaItem"."playCount")');
    expect(sql).toContain(
      '"lastPlayedAt"=GREATEST(EXCLUDED."lastPlayedAt","MediaItem"."lastPlayedAt")',
    );
    // The exact forms that regress, spelled out so a refactor back to them fails
    // here rather than in someone's library.
    expect(sql).not.toContain('"playCount"=EXCLUDED."playCount"');
    expect(sql).not.toContain('"lastPlayedAt"=EXCLUDED."lastPlayedAt"');
  });

  it("stores the batch and marks its items unread when their cast and crew cannot be written", async () => {
    const { writeItemCredits } = await import("@/lib/people/credits");
    const { logger } = await import("@/lib/logger");
    vi.mocked(writeItemCredits).mockRejectedValueOnce(new Error("credit write failed"));
    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: unknown) =>
      String(sql).includes('INSERT INTO "MediaItem"') ? [{ id: "item-1", ratingKey: "100", dedupKey: "k1" }] : [],
    );
    mockPrisma.$executeRawUnsafe.mockResolvedValue(0);

    const result = await processBatch(
      [{ ratingKey: "100", title: "A Movie", type: "movie" } as never],
      "lib-1",
      "MOVIE",
      new Map(),
      new Map(),
      undefined, undefined, undefined, undefined,
      { people: { id: "server-1", type: "PLEX" } },
    );

    expect(result.personSourceIds).toEqual([]);
    expect(result.dedupKeys).toEqual(["k1"]);
    expect(logger.error).toHaveBeenCalledWith("Sync", expect.stringContaining("cast and crew of 1 item(s) failed"), expect.anything());
    const unread = mockPrisma.$executeRawUnsafe.mock.calls.find((args: unknown[]) =>
      String(args[0]).includes('"creditsSyncedAt" = NULL'),
    );
    expect(unread?.[1]).toEqual(["item-1"]);
    mockPrisma.$queryRawUnsafe.mockReset();
  });

  it("still overwrites columns the server is authoritative for", async () => {
    // The guarantee is scoped to play state. Making everything monotonic would
    // freeze titles, file sizes and resolutions at their first-seen values.
    await processBatch(
      [{ ratingKey: "100", title: "A Movie", type: "movie" } as never],
      "lib-1",
      "MOVIE",
      new Map(),
      new Map(),
    );

    const sql = upsertSql();
    expect(sql).toContain('"title"=EXCLUDED."title"');
    expect(sql).toContain('"fileSize"=EXCLUDED."fileSize"');
  });
});

describe("syncMediaServer per-item enrichment resilience", () => {
  function mockSyncDb() {
    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO "SyncJob"')) return [{ id: "sync-job-id" }];
      if (sql.includes('SELECT "cancelRequested"')) return [{ cancelRequested: false }];
      if (sql.includes('SELECT "id" FROM "SyncJob"')) return [{ id: "sync-job-id" }];
      if (sql.includes('UPDATE "SyncJob"')) return [{ id: "sync-job-id" }];
      if (sql.includes("SELECT") && sql.includes('"MediaServer"')) {
        return [{
          id: "server-1", name: "Test Plex", url: "http://plex:32400",
          accessToken: "token", type: "PLEX", userId: "user-1",
          tlsSkipVerify: false, enabled: true,
        }];
      }
      if (sql.includes('INSERT INTO "Library"')) return [{ id: "lib-1", enabled: true }];
      if (sql.includes("SELECT") && sql.includes('"Library"') && sql.includes("enabled")) return [];
      if (sql.includes("COUNT(*)") && sql.includes('"MediaItem"')) return [{ count: BigInt(0) }];
      if (sql.includes('"updatedAt"<$2')) return [];
      if (sql.includes('"ratingKey" = ANY')) return [];
      if (sql.includes('INSERT INTO "MediaItem"')) return [];
      return [];
    });
    mockClient.getLibraries.mockResolvedValue([
      { key: "1", title: "Movies", type: "movie", agent: "", scanner: "" },
    ]);
    mockPrisma.lifecycleException.count.mockResolvedValue(0);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockClient.testConnection.mockResolvedValue({ ok: true, serverName: "Test Plex" });
    mockClient.bulkListingIncomplete = true; // Plex: per-item enrichment runs
  });
  afterEach(() => {
    // The client mock is shared by every describe: leave enrichment off.
    mockClient.bulkListingIncomplete = false;
  });

  it("keeps the bulk-listing item when its per-item fetch REJECTS", async () => {
    // `enrichBatch` uses Promise.allSettled precisely so a failed per-item fetch
    // leaves the (less detailed but valid) listing row in place. This is why
    // `getItemMetadata` must reject rather than resolve `undefined`: a resolved
    // undefined counts as "fulfilled" and would be written OVER the good row,
    // then dereferenced by buildItemData — aborting the whole library sync.
    mockSyncDb();
    mockClient.getLibraryItemsPage.mockResolvedValue({
      items: [{ ratingKey: "rk1", title: "Movie A", type: "movie" }],
      total: 1,
    });
    mockClient.getItemMetadata.mockRejectedValue(new Error("gone mid-sync"));

    await syncMediaServer("server-1");

    // The sync COMPLETED rather than dying, and the row was still written.
    expect(findDbCalls('UPDATE "SyncJob"', "COMPLETED").length).toBeGreaterThan(0);
    const inserts = findDbCalls('INSERT INTO "MediaItem"');
    expect(inserts.length).toBeGreaterThan(0);
    expect(inserts.some((args) => args.includes("Movie A"))).toBe(true);
  });

  it("keeps the bulk-listing item when a client RESOLVES nothing", async () => {
    // Defense in depth for the same failure: `getItemMetadata` is contracted to
    // throw rather than resolve undefined, but allSettled counts a resolved
    // undefined as "fulfilled", so the batch must not take it on faith.
    mockSyncDb();
    mockClient.getLibraryItemsPage.mockResolvedValue({
      items: [{ ratingKey: "rk1", title: "Movie A", type: "movie" }],
      total: 1,
    });
    mockClient.getItemMetadata.mockResolvedValue(undefined);

    await syncMediaServer("server-1");

    expect(findDbCalls('UPDATE "SyncJob"', "COMPLETED").length).toBeGreaterThan(0);
    expect(findDbCalls('INSERT INTO "MediaItem"').some((args) => args.includes("Movie A"))).toBe(true);
  });

  // A failed fetch leaves the BULK listing item, which carries no stream
  // detail. Upserting it over a stored row degraded every stream-derived column
  // (a Dolby Vision film read as SDR) and recorded the item's `serverUpdatedAt`,
  // so every later sync called it unchanged and never enriched it again.
  it("leaves a STORED row untouched when its per-item fetch fails, so the next sync retries", async () => {
    mockSyncDb();
    const base = mockPrisma.$queryRawUnsafe.getMockImplementation()!;
    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string, ...params: unknown[]) => {
      if (sql.startsWith('SELECT "ratingKey","thumbUrl"')) {
        return [{
          ratingKey: "rk1", thumbUrl: null, parentThumbUrl: null, seasonThumbUrl: null,
          // Stored at an older server timestamp: the item changed, so it is enriched.
          serverUpdatedAt: new Date(1_600_000_000_000), isWatchlisted: false,
        }];
      }
      return base(sql, ...params);
    });
    mockClient.getLibraryItemsPage.mockResolvedValue({
      items: [{ ratingKey: "rk1", title: "Movie A", type: "movie", updatedAt: 1_700_000_000 }],
      total: 1,
    });
    mockClient.getItemMetadata.mockRejectedValue(new Error("timeout of 30000ms exceeded"));

    await syncMediaServer("server-1");

    // Not upserted from the listing...
    expect(findDbCalls('INSERT INTO "MediaItem"').length).toBe(0);
    // ...but touched, so the stale purge does not take it for removed.
    const touches = findDbCalls('UPDATE "MediaItem" SET "updatedAt"=$1');
    expect(touches.some((args) => (args[3] as string[]).includes("rk1"))).toBe(true);
    expect(findDbCalls('UPDATE "SyncJob"', "COMPLETED").length).toBeGreaterThan(0);
  });

  it("stores a NEW item from the listing without its server timestamp when its fetch fails", async () => {
    // It has to exist, so the listing version is stored — but with no
    // `serverUpdatedAt`, which the next sync reads as "changed" and enriches.
    mockSyncDb();
    mockClient.getLibraryItemsPage.mockResolvedValue({
      items: [{ ratingKey: "rk1", title: "Movie A", type: "movie", updatedAt: 1_700_000_000 }],
      total: 1,
    });
    mockClient.getItemMetadata.mockRejectedValue(new Error("timeout of 30000ms exceeded"));

    await syncMediaServer("server-1");

    const inserts = findDbCalls('INSERT INTO "MediaItem"');
    expect(inserts.length).toBe(1);
    expect(inserts[0]).toContain("Movie A");
    expect(
      inserts[0].some((param) => param instanceof Date && param.getTime() === 1_700_000_000_000),
    ).toBe(false);
  });

  it("records the server timestamp of an item it did enrich", async () => {
    mockSyncDb();
    mockClient.getLibraryItemsPage.mockResolvedValue({
      items: [{ ratingKey: "rk1", title: "Movie A", type: "movie", updatedAt: 1_700_000_000 }],
      total: 1,
    });
    mockClient.getItemMetadata.mockResolvedValue({
      ratingKey: "rk1", title: "Movie A", type: "movie", updatedAt: 1_700_000_000,
    });

    await syncMediaServer("server-1");

    const inserts = findDbCalls('INSERT INTO "MediaItem"');
    expect(
      inserts[0].some((param) => param instanceof Date && param.getTime() === 1_700_000_000_000),
    ).toBe(true);
  });

  it("uses the enriched item when the per-item fetch succeeds", async () => {
    mockSyncDb();
    mockClient.getLibraryItemsPage.mockResolvedValue({
      items: [{ ratingKey: "rk1", title: "Stale Title", type: "movie" }],
      total: 1,
    });
    mockClient.getItemMetadata.mockResolvedValue({
      ratingKey: "rk1", title: "Enriched Title", type: "movie",
    });

    await syncMediaServer("server-1");

    const inserts = findDbCalls('INSERT INTO "MediaItem"');
    expect(inserts.some((args) => args.includes("Enriched Title"))).toBe(true);
  });
});

// Two reconciliations the full sync performs against the server's own view of
// its libraries: purging libraries the server no longer lists, and setting the
// Plex watchlist flag on rows the per-item upsert never revisits.
describe("syncMediaServer library and watchlist reconciliation", () => {
  const SERVER_ROW = {
    id: "server-1", name: "Test Plex", url: "http://plex:32400",
    accessToken: "token", type: "PLEX", userId: "user-1",
    tlsSkipVerify: false, enabled: true,
  };
  const MOVIES = { key: "1", title: "Movies", type: "movie", agent: "", scanner: "" };

  interface DbOpts {
    vanished?: Array<{ id: string; key: string; title: string }>;
    vanishedItems?: Array<{ id: string; thumbUrl: null; parentThumbUrl: null; seasonThumbUrl: null }>;
    exceptionCount?: bigint;
    existingRows?: Array<Record<string, unknown>>;
    watchlistChanged?: Array<{ id: string }>;
  }

  function mockDb(opts: DbOpts = {}) {
    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO "SyncJob"')) return [{ id: "sync-job-id" }];
      if (sql.includes('SELECT "cancelRequested"')) return [{ cancelRequested: false }];
      if (sql.includes('SELECT "id" FROM "SyncJob"')) return [{ id: "sync-job-id" }];
      if (sql.includes('UPDATE "SyncJob"')) return [{ id: "sync-job-id" }];
      if (sql.includes('SELECT') && sql.includes('"MediaServer"')) return [SERVER_ROW];
      // Vanished-library purge: the libraries, their items, their exceptions.
      if (sql.includes('NOT ("key" = ANY')) return opts.vanished ?? [];
      if (sql.includes('FROM "LifecycleException" le')) return [{ count: opts.exceptionCount ?? BigInt(0) }];
      // Stale-item candidate select must be matched BEFORE the vanished-items
      // select — both read thumb columns from "MediaItem" by libraryId.
      if (sql.includes('"updatedAt"<$2')) return [];
      if (
        sql.includes('FROM "MediaItem" WHERE "libraryId"=$1') &&
        sql.includes('"thumbUrl"') &&
        !sql.includes('"ratingKey" = ANY') // not the per-page existing-row prefetch
      ) {
        return opts.vanishedItems ?? [];
      }
      if (sql.includes('INSERT INTO "Library"')) return [{ id: "lib-1", enabled: true }];
      if (sql.includes('SELECT') && sql.includes('"Library"') && sql.includes('enabled')) return [];
      if (sql.includes('COUNT(*)') && sql.includes('"MediaItem"')) return [{ count: BigInt(0) }];
      if (sql.includes('SET "isWatchlisted" = w."listed"')) return opts.watchlistChanged ?? [];
      // Existing-row page prefetch
      if (sql.includes('"ratingKey" = ANY')) return opts.existingRows ?? [];
      if (sql.includes('INSERT INTO "MediaItem"')) return [{ id: "mi-1", ratingKey: "rk1" }];
      return [];
    });
    mockClient.getLibraries.mockResolvedValue([MOVIES]);
    mockClient.getLibraryItemsPage.mockResolvedValue({ items: [], total: 0 });
    mockPrisma.lifecycleException.count.mockResolvedValue(0);
  }

  /** The value written to `isWatchlisted` by the first row of the first upsert. */
  function upsertedWatchlistFlag(): unknown {
    const call = findDbCalls('INSERT INTO "MediaItem"')[0];
    expect(call).toBeDefined();
    const sql = String(call[0]);
    const columns = sql.slice(sql.indexOf("(") + 1, sql.indexOf(")")).split(",").map((c) => c.trim().replace(/"/g, ""));
    const idx = columns.indexOf("isWatchlisted");
    expect(idx).toBeGreaterThan(-1);
    return call[1 + idx];
  }

  /**
   * A client the sync recognises as Plex. `instanceof PlexClient` gates the
   * watchlist handling, and the shared `mockClient` is a plain object.
   */
  function plexLikeClient(watchlist: Set<string> | null) {
    return Object.assign(Object.create(PlexClient.prototype), mockClient, {
      bulkListingIncomplete: false,
      getWatchlistGuids: vi.fn().mockResolvedValue(watchlist),
    }) as unknown as PlexClient;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockClient.testConnection.mockResolvedValue({ ok: true, serverName: "Test Plex" });
  });

  afterEach(() => {
    vi.mocked(createMediaServerClient).mockImplementation(() => mockClient as never);
  });

  // Libraries the server no longer lists

  it("removes a library the server no longer reports, with its items", async () => {
    // Nothing else ever removed it: the stale-item purge only visits libraries
    // the server reported, so its rows lived on — listed, and evaluated by
    // lifecycle rules with a lastPlayedAt that could never advance again.
    mockDb({
      vanished: [{ id: "lib-gone", key: "9", title: "Old Movies" }],
      vanishedItems: [
        { id: "gone-1", thumbUrl: null, parentThumbUrl: null, seasonThumbUrl: null },
        { id: "gone-2", thumbUrl: null, parentThumbUrl: null, seasonThumbUrl: null },
      ],
      exceptionCount: BigInt(1),
    });
    const { logger } = await import("@/lib/logger");

    await syncMediaServer("server-1");

    const purge = findDbCalls('DELETE FROM "Library" WHERE "id"=$1');
    expect(purge).toHaveLength(1);
    expect(purge[0][1]).toBe("lib-gone");
    // The server's own list is what decides: only key "1" survives.
    const select = findDbCalls('NOT ("key" = ANY');
    expect(select[0][2]).toEqual(["1"]);
    expect(logger.warn).toHaveBeenCalledWith(
      "Sync",
      expect.stringMatching(/"Old Movies" \(key 9\) is no longer on the server — removed it and its 2 item\(s\), deleting 1 lifecycle exception/),
    );
  });

  it("leaves every library alone when the server reports none at all", async () => {
    // An empty list is far more likely a bad answer than "delete everything" —
    // the same fail-toward-keeping stance as the item purge.
    mockDb({ vanished: [{ id: "lib-gone", key: "9", title: "Old Movies" }] });
    mockClient.getLibraries.mockResolvedValue([]);

    await syncMediaServer("server-1");

    expect(findDbCalls('NOT ("key" = ANY')).toHaveLength(0);
    expect(findDbCalls('DELETE FROM "Library"')).toHaveLength(0);
  });

  it("does not purge libraries during a library-scoped sync", async () => {
    // A one-library sync says nothing about the others.
    mockDb({ vanished: [{ id: "lib-gone", key: "9", title: "Old Movies" }] });

    await syncMediaServer("server-1", "1");

    expect(findDbCalls('NOT ("key" = ANY')).toHaveLength(0);
    expect(findDbCalls('DELETE FROM "Library"')).toHaveLength(0);
  });

  // Plex watchlist

  it("reconciles the watchlist flag across the whole library from the fetched watchlist", async () => {
    // Adding a movie to the plex.tv watchlist changes nothing on the item, so
    // an unchanged item skipped the upsert and kept whatever flag it was first
    // stored with. The set-based pass covers every row, both directions.
    mockDb({ watchlistChanged: [{ id: "a" }, { id: "b" }] });
    vi.mocked(createMediaServerClient).mockImplementation(
      () => plexLikeClient(new Set(["tmdb://1", "imdb://tt2"])) as never,
    );
    const { logger } = await import("@/lib/logger");

    await syncMediaServer("server-1");

    const reconcile = findDbCalls('SET "isWatchlisted" = w."listed"');
    expect(reconcile).toHaveLength(1);
    expect(reconcile[0][1]).toBe("lib-1");
    expect(reconcile[0][2]).toEqual(["tmdb://1", "imdb://tt2"]);
    expect(logger.info).toHaveBeenCalledWith("Sync", expect.stringContaining("watchlist flag updated on 2 item(s)"));
  });

  it("clears every flag when the watchlist is genuinely empty", async () => {
    // An empty set is a real answer — "nothing is watchlisted" — and must
    // still run: the pass with an empty list clears stale flags.
    mockDb();
    vi.mocked(createMediaServerClient).mockImplementation(() => plexLikeClient(new Set()) as never);

    await syncMediaServer("server-1");

    const reconcile = findDbCalls('SET "isWatchlisted" = w."listed"');
    expect(reconcile).toHaveLength(1);
    expect(reconcile[0][2]).toEqual([]);
  });

  it("keeps stored flags when the watchlist could not be fetched", async () => {
    // Plex item metadata carries no watchlist flag, so `false` from the upsert
    // would be the absence of an answer written over a stored `true`. The
    // stored flag rides along on the upsert and the set-based pass is skipped.
    mockDb({
      existingRows: [{
        ratingKey: "rk1", thumbUrl: null, parentThumbUrl: null, seasonThumbUrl: null,
        serverUpdatedAt: null, isWatchlisted: true,
      }],
    });
    mockClient.getLibraryItemsPage.mockResolvedValue({
      items: [{ ratingKey: "rk1", title: "Movie A", type: "movie" }],
      total: 1,
    });
    vi.mocked(createMediaServerClient).mockImplementation(() => plexLikeClient(null) as never);
    const { logger } = await import("@/lib/logger");

    await syncMediaServer("server-1");

    expect(upsertedWatchlistFlag()).toBe(true);
    expect(findDbCalls('SET "isWatchlisted" = w."listed"')).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith("Sync", expect.stringContaining("Plex watchlist unavailable"));
  });

  it("writes the fetched answer, not the stored flag, when the watchlist is known", async () => {
    // The carry-forward is for an UNKNOWN watchlist only: with a fetched one,
    // an item no longer on it must come back false.
    mockDb({
      existingRows: [{
        ratingKey: "rk1", thumbUrl: null, parentThumbUrl: null, seasonThumbUrl: null,
        serverUpdatedAt: null, isWatchlisted: true,
      }],
    });
    mockClient.getLibraryItemsPage.mockResolvedValue({
      items: [{ ratingKey: "rk1", title: "Movie A", type: "movie", Guid: [{ id: "tmdb://999" }] }],
      total: 1,
    });
    vi.mocked(createMediaServerClient).mockImplementation(() => plexLikeClient(new Set(["tmdb://1"])) as never);

    await syncMediaServer("server-1");

    expect(upsertedWatchlistFlag()).toBe(false);
  });
});

describe("syncMediaServer job lifecycle events", () => {
  // Every exit from a sync has to announce itself, and only AFTER the dataset
  // is settled: an announcement is a refetch trigger for every open tab, so
  // announcing early hands the listings stale caches, and not announcing leaves
  // the progress card up until a fallback poll.

  interface DbOpts {
    enabled?: boolean;
    /** Answer for the cancel flag; may depend on whether an item was written. */
    cancel?: (state: { wroteItem: boolean }) => boolean;
    /** Libraries in the DB that the server no longer lists. */
    vanished?: { id: string; key: string; title: string }[];
    disabledKeys?: string[];
    failRunningUpdate?: boolean;
  }

  function mockSyncDb(opts: DbOpts = {}) {
    const state = { wroteItem: false };
    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string, ...params: unknown[]) => {
      // Carries the owner too, so a reintroduced announcement at the PENDING
      // insert (which read it from here) would be caught by the tests below.
      if (sql.includes('INSERT INTO "SyncJob"')) return [{ id: "sync-job-id", userId: "user-1" }];
      if (sql.includes('SELECT "cancelRequested"')) {
        return [{ cancelRequested: opts.cancel?.(state) ?? false }];
      }
      if (sql.includes('UPDATE "SyncJob"') && params.includes("RUNNING") && opts.failRunningUpdate) {
        throw new Error("connection reset");
      }
      if (sql.includes('UPDATE "SyncJob"')) return [{ id: "sync-job-id" }];
      if (sql.includes("SELECT") && sql.includes('"MediaServer"')) {
        return [{
          id: "server-1", name: "Test Plex", url: "http://plex:32400",
          accessToken: "token", type: "PLEX", userId: "user-1",
          tlsSkipVerify: false, enabled: opts.enabled ?? true,
        }];
      }
      if (sql.includes('NOT ("key" = ANY')) return opts.vanished ?? [];
      if (sql.includes('FROM "LifecycleException"')) return [{ count: BigInt(0) }];
      if (sql.includes('"enabled"=false')) return (opts.disabledKeys ?? []).map((key) => ({ key }));
      if (sql.includes('INSERT INTO "Library"')) return [{ id: "lib-1", enabled: true }];
      if (sql.includes('INSERT INTO "MediaItem"')) {
        state.wroteItem = true;
        return [];
      }
      return [];
    });
  }

  const MOVIES = { key: "1", title: "Movies", type: "movie", agent: "", scanner: "" };

  const emitsOfType = (type: string) =>
    mockEmit.mock.calls.filter((args: unknown[]) => (args[0] as { type: string }).type === type);
  const emitOrder = (type: string) => {
    const index = mockEmit.mock.calls.findIndex(
      (args: unknown[]) => (args[0] as { type: string }).type === type,
    );
    return mockEmit.mock.invocationCallOrder[index];
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockSyncDb();
    mockClient.testConnection.mockResolvedValue({ ok: true, serverName: "Test Plex" });
    mockClient.getLibraries.mockResolvedValue([]);
    mockClient.getLibraryItemsPage.mockResolvedValue({
      items: [{ ratingKey: "rk1", title: "Movie A", type: "movie" }],
      total: 1,
    });
    mockPrisma.lifecycleException.count.mockResolvedValue(0);
  });

  it("announces the start exactly once, after acquiring the sync slot", async () => {
    const { acquireSyncSlot } = await import("@/lib/sync/sync-semaphore");

    await syncMediaServer("server-1");

    // Every caller runs inside a serial MAIN_QUEUE job, so the slot never
    // waits: a second, pre-slot announcement was pure duplicate refetching.
    expect(emitsOfType("sync:started")).toEqual([
      [{ type: "sync:started", userId: "user-1", meta: { serverId: "server-1" } }],
    ]);
    expect(emitOrder("sync:started")).toBeGreaterThan(
      vi.mocked(acquireSyncSlot).mock.invocationCallOrder[0],
    );
  });

  it("settles the dataset before announcing completion", async () => {
    const { recomputeCanonical } = await import("@/lib/dedup/recompute-canonical");
    const { appCache } = await import("@/lib/cache/memory-cache");
    mockClient.getLibraries.mockResolvedValue([MOVIES]);

    await syncMediaServer("server-1");

    // The listing subscribers refetch the moment sync:completed lands; if the
    // canonical flags and caches are still the old ones, that refetch is wasted
    // and nothing corrects it.
    expect(emitsOfType("sync:completed").length).toBe(1);
    expect(vi.mocked(recomputeCanonical).mock.invocationCallOrder[0]).toBeLessThan(emitOrder("sync:completed"));
    expect(vi.mocked(appCache.invalidatePrefix).mock.invocationCallOrder[0]).toBeLessThan(emitOrder("sync:completed"));
    // ...and exactly once: the `finally` backstop must not repeat it.
    expect(recomputeCanonical).toHaveBeenCalledTimes(1);
  });

  it("announces a terminal event when the server turns out to be disabled", async () => {
    mockSyncDb({ enabled: false });

    await syncMediaServer("server-1");

    // sync:failed rather than sync:completed — no items were touched, so
    // nothing that re-pulls a listing should wake up.
    expect(emitsOfType("sync:failed")).toEqual([
      [{ type: "sync:failed", userId: "user-1", meta: { serverId: "server-1" } }],
    ]);
    expect(emitsOfType("sync:started").length).toBe(0);
    expect(emitsOfType("sync:completed").length).toBe(0);
  });

  it("honours a Stop before the libraries and announces sync:failed when nothing changed", async () => {
    const { loadLibraryWatchCountsFromHistory } = await import("@/lib/sync/watch-reconcile");
    mockSyncDb({ cancel: () => true });
    mockClient.getLibraries.mockResolvedValue([MOVIES]);

    await syncMediaServer("server-1");

    // A Stop pressed before the library loop must not start it.
    expect(mockClient.getWatchlistGuids).not.toHaveBeenCalled();
    expect(loadLibraryWatchCountsFromHistory).not.toHaveBeenCalled();
    expect(findDbCalls('UPDATE "SyncJob"', "CANCELLED").length).toBe(1);
    // Nothing was written, so no listing should re-pull its whole list.
    expect(emitsOfType("sync:failed").length).toBe(1);
    expect(emitsOfType("sync:completed").length).toBe(0);
  });

  it("settles and announces sync:completed when a Stop lands after items were written", async () => {
    const { recomputeCanonical } = await import("@/lib/dedup/recompute-canonical");
    mockSyncDb({ cancel: (state) => state.wroteItem });
    mockClient.getLibraries.mockResolvedValue([MOVIES]);

    await syncMediaServer("server-1");

    // Caught by the check after the library loop, before watch history.
    const { syncWatchHistory } = await import("@/lib/sync/sync-watch-history");
    expect(syncWatchHistory).not.toHaveBeenCalled();
    expect(findDbCalls('UPDATE "SyncJob"', "CANCELLED").length).toBe(1);
    expect(findDbCalls('UPDATE "SyncJob"', "COMPLETED").length).toBe(0);
    expect(emitsOfType("sync:completed").length).toBe(1);
    expect(vi.mocked(recomputeCanonical).mock.invocationCallOrder[0]).toBeLessThan(emitOrder("sync:completed"));
  });

  it("checks for a Stop even when there is no library to sync", async () => {
    // No target library means the per-library check never runs; the check
    // after the loop is the only one that can see this Stop.
    let calls = 0;
    mockSyncDb({ cancel: () => ++calls > 1 });

    await syncMediaServer("server-1");

    expect(findDbCalls('UPDATE "SyncJob"', "CANCELLED").length).toBe(1);
    expect(findDbCalls('UPDATE "SyncJob"', "COMPLETED").length).toBe(0);
  });

  it("aborts the watch-history phase on a Stop and ends the run CANCELLED", async () => {
    const { syncWatchHistory } = await import("@/lib/sync/sync-watch-history");
    const { logger } = await import("@/lib/logger");
    let signalAbortedInPhase: boolean | undefined;
    vi.mocked(syncWatchHistory).mockImplementationOnce(async (_serverId, _onProgress, signal) => {
      // What the native path does on abort: roll back and throw.
      cancelWatch.controller!.abort();
      signalAbortedInPhase = signal?.aborted;
      throw new Error("Watch history sync cancelled");
    });

    await syncMediaServer("server-1");

    // The phase was handed the cancel watch's signal.
    expect(signalAbortedInPhase).toBe(true);

    // A Stop here used to be ignored: the run finished COMPLETED.
    expect(findDbCalls('UPDATE "SyncJob"', "CANCELLED").length).toBe(1);
    expect(findDbCalls('UPDATE "SyncJob"', "COMPLETED").length).toBe(0);
    // A requested stop is not a failure worth an ERROR line.
    expect(logger.error).not.toHaveBeenCalledWith("Sync", "Watch history sync failed", expect.anything());
    expect(cancelWatch.stopped).toBe(true);
  });

  it("stops the cancel watch when the watch-history phase completes normally", async () => {
    await syncMediaServer("server-1");

    expect(cancelWatch.stopped).toBe(true);
    expect(findDbCalls('UPDATE "SyncJob"', "COMPLETED").length).toBe(1);
  });

  it("settles the dataset for a run that only purged a vanished library", async () => {
    const { recomputeCanonical } = await import("@/lib/dedup/recompute-canonical");
    const { appCache } = await import("@/lib/cache/memory-cache");
    // The server still lists one library (so the purge runs) but it is disabled
    // here, so no item is processed — only the purge changed anything.
    mockSyncDb({
      vanished: [{ id: "lib-old", key: "9", title: "Old Movies" }],
      disabledKeys: ["1"],
    });
    mockClient.getLibraries.mockResolvedValue([MOVIES]);

    await syncMediaServer("server-1");

    expect(findDbCalls('DELETE FROM "Library"').length).toBe(1);
    // Gating on processedItems alone skipped both, leaving listings showing the
    // deleted items and, across servers, the surviving copies non-canonical.
    expect(recomputeCanonical).toHaveBeenCalledWith("user-1");
    expect(appCache.invalidatePrefix).toHaveBeenCalledWith("media-list:");
  });

  it("marks the job FAILED when the PENDING → RUNNING update fails, instead of stranding it PENDING", async () => {
    mockSyncDb({ failRunningUpdate: true });

    await expect(syncMediaServer("server-1")).rejects.toThrow("connection reset");

    // A row left PENDING made the sync route answer 409 and the settings page
    // disable every Sync button until a restart.
    expect(findDbCalls('UPDATE "SyncJob"', "FAILED").length).toBe(1);
    // Nothing was announced yet, so there is nothing to end.
    expect(mockEmit).not.toHaveBeenCalled();
  });
});

describe("syncMediaServer claims the row created at request time", () => {
  // The sync route creates a PENDING row the moment Sync is pressed so a job
  // waiting on the serial MAIN_QUEUE is visible. The run must report into that
  // row — a second PENDING row would sit unclaimed and make the route answer
  // 409 forever — and must not run at all if Stop ended it while queued.

  interface ClaimOpts {
    requested?: { id: string; status: string } | null;
    unclaimed?: { id: string; status: string } | null;
    runningFlipSucceeds?: boolean;
  }

  function mockClaimDb(opts: ClaimOpts) {
    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string, ...params: unknown[]) => {
      if (sql.includes('FROM "SyncJob" WHERE "id"=$1')) return opts.requested ? [opts.requested] : [];
      if (sql.includes('"status"=\'PENDING\' ORDER BY')) return opts.unclaimed ? [opts.unclaimed] : [];
      if (sql.includes('INSERT INTO "SyncJob"')) return [{ id: "inserted-job" }];
      if (sql.includes('SELECT "cancelRequested"')) return [{ cancelRequested: false }];
      if (sql.includes('UPDATE "SyncJob"') && params.includes("RUNNING")) {
        return opts.runningFlipSucceeds === false ? [] : [{ id: params[2] }];
      }
      if (sql.includes('UPDATE "SyncJob"')) return [{ id: "any" }];
      if (sql.includes("SELECT") && sql.includes('"MediaServer"')) {
        return [{
          id: "server-1", name: "Test Plex", url: "http://plex:32400",
          accessToken: "token", type: "PLEX", userId: "user-1",
          tlsSkipVerify: false, enabled: true,
        }];
      }
      return [];
    });
  }

  const runningFlip = () =>
    mockPrisma.$queryRawUnsafe.mock.calls.find(
      (args: unknown[]) => String(args[0]).includes('UPDATE "SyncJob"') && args.includes("RUNNING"),
    );

  beforeEach(() => {
    vi.clearAllMocks();
    mockClient.testConnection.mockResolvedValue({ ok: true, serverName: "Test Plex" });
    mockClient.getLibraries.mockResolvedValue([]);
  });

  it("reports into the requested row while it is still PENDING", async () => {
    mockClaimDb({ requested: { id: "route-row", status: "PENDING" } });

    await syncMediaServer("server-1", undefined, { syncJobId: "route-row" });

    expect(findDbCalls('INSERT INTO "SyncJob"').length).toBe(0);
    expect(runningFlip()?.[3]).toBe("route-row");
    expect(findDbCalls('UPDATE "SyncJob"', "COMPLETED").length).toBe(1);
  });

  it("does nothing when the requested row was stopped while queued", async () => {
    mockClaimDb({ requested: { id: "route-row", status: "CANCELLED" } });

    await syncMediaServer("server-1", undefined, { syncJobId: "route-row" });

    expect(findDbCalls('INSERT INTO "SyncJob"').length).toBe(0);
    expect(runningFlip()).toBeUndefined();
    expect(mockClient.testConnection).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it("adopts the server's unclaimed PENDING row when the payload lost its id", async () => {
    // A jobKey collision (dispatcher or realtime enqueuing `sync:<id>` while a
    // manual sync waits) replaces the payload; this run is the one the row
    // was waiting for.
    mockClaimDb({ unclaimed: { id: "route-row", status: "PENDING" } });

    await syncMediaServer("server-1", undefined, { adoptUnclaimedRow: true });

    expect(findDbCalls('INSERT INTO "SyncJob"').length).toBe(0);
    expect(runningFlip()?.[3]).toBe("route-row");
  });

  it("never adopts another request's PENDING row for an inline caller", async () => {
    // The post-delete re-check calls the sync inline. Taking the user's
    // Settings Sync row (or a library job's) completed that request before
    // its own job ran.
    mockClaimDb({ unclaimed: { id: "route-row", status: "PENDING" } });

    await syncMediaServer("server-1", "1", { trigger: "post-delete" });

    expect(findDbCalls('"status"=\'PENDING\' ORDER BY').length).toBe(0);
    expect(findDbCalls('INSERT INTO "SyncJob"').length).toBe(1);
    expect(runningFlip()?.[3]).toBe("inserted-job");
  });

  it("still runs a retry whose requested row a previous attempt marked FAILED", async () => {
    mockClaimDb({ requested: { id: "route-row", status: "FAILED" } });

    await syncMediaServer("server-1", undefined, { syncJobId: "route-row" });

    expect(findDbCalls('INSERT INTO "SyncJob"').length).toBe(1);
    expect(runningFlip()?.[3]).toBe("inserted-job");
    expect(findDbCalls('UPDATE "SyncJob"', "COMPLETED").length).toBe(1);
  });

  it("gives a retry of a FAILED requested row a fresh row even when another is unclaimed", async () => {
    // The unclaimed row belongs to another job still queued (a library page's
    // Sync queues one per library); the retry taking it shifted every job's row.
    mockClaimDb({
      requested: { id: "route-row", status: "FAILED" },
      unclaimed: { id: "other-library-row", status: "PENDING" },
    });

    await syncMediaServer("server-1", "1", { syncJobId: "route-row" });

    expect(findDbCalls('INSERT INTO "SyncJob"').length).toBe(1);
    expect(runningFlip()?.[3]).toBe("inserted-job");
  });

  it("does no work when Stop ends the row between the claim and the RUNNING flip", async () => {
    mockClaimDb({ requested: { id: "route-row", status: "PENDING" }, runningFlipSucceeds: false });

    await syncMediaServer("server-1", undefined, { syncJobId: "route-row" });

    // Overwriting the CANCELLED row with RUNNING would run a sync the user
    // already stopped.
    expect(mockClient.testConnection).not.toHaveBeenCalled();
    expect(findDbCalls('UPDATE "SyncJob"', "COMPLETED").length).toBe(0);
    expect(findDbCalls('UPDATE "SyncJob"', "FAILED").length).toBe(0);
    expect(mockEmit).not.toHaveBeenCalled();
  });
});
