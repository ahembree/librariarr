import { describe, it, expect, beforeEach, vi } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  appSettings: { findUnique: vi.fn(), findFirst: vi.fn() },
  $queryRawUnsafe: vi.fn(),
  $executeRawUnsafe: vi.fn(),
}));
const mockLogger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
const mockMarkSelfWrites = vi.hoisted(() => vi.fn());

vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/logger", () => ({ logger: mockLogger }));
vi.mock("@/lib/media-server/realtime/self-writes", () => ({ markSelfWrites: mockMarkSelfWrites }));

import {
  ADDED_AT_CARRY_OVER_DAYS,
  ADDED_AT_RESTORE_TOLERANCE_MS,
  carryOverCutoff,
  forgetAddedAt,
  isPreservableKey,
  loadAddedAtSettings,
  newRestoreState,
  reconcileListedAddedAt,
  resolvePreservedAddedAt,
  restoreServerAddedAt,
} from "@/lib/sync/original-added-at";
import type { MediaServerClient } from "@/lib/media-server/client";

const NOW = new Date("2026-06-01T12:00:00.000Z");
const ORIGINAL = new Date("2021-03-04T05:06:07.000Z");
const UPGRADED = new Date("2026-05-30T10:00:00.000Z");
const secs = (d: Date) => Math.floor(d.getTime() / 1000);
const server = { id: "s1", name: "Plex" };
const lib = { key: "1", type: "MOVIE" as const };

beforeEach(() => {
  vi.resetAllMocks();
  mockPrisma.$executeRawUnsafe.mockResolvedValue(0);
  mockPrisma.$queryRawUnsafe.mockResolvedValue([]);
});

describe("carryOverCutoff", () => {
  it("is the window before now", () => {
    expect(NOW.getTime() - carryOverCutoff(NOW).getTime()).toBe(ADDED_AT_CARRY_OVER_DAYS * 24 * 60 * 60 * 1000);
  });
});

describe("isPreservableKey", () => {
  it("refuses a missing key and an unnumbered episode's shared key", () => {
    expect(isPreservableKey("movie:tmdb:949")).toBe(true);
    expect(isPreservableKey("series:tvdb:5:s1e2")).toBe(true);
    expect(isPreservableKey("series:tvdb:5:s0e0")).toBe(false);
    expect(isPreservableKey("series:tvdb:5:s2e0")).toBe(false);
    expect(isPreservableKey("series:tvdb:5:s0e3")).toBe(true);
    expect(isPreservableKey("track:unknown:unknown:intro")).toBe(false);
    expect(isPreservableKey("track:artist:unknown:intro")).toBe(false);
    expect(isPreservableKey("track:artist:album:intro")).toBe(true);
    expect(isPreservableKey("music:artist:intro")).toBe(false);
    expect(isPreservableKey("movie:title:heat:")).toBe(false);
    expect(isPreservableKey("movie:title:heat:1995")).toBe(true);
    expect(isPreservableKey(null)).toBe(false);
    expect(isPreservableKey(undefined)).toBe(false);
    expect(isPreservableKey("")).toBe(false);
  });
});

describe("loadAddedAtSettings", () => {
  it("defaults off and never restores without preserving", async () => {
    mockPrisma.appSettings.findUnique.mockResolvedValueOnce(null);
    expect(await loadAddedAtSettings("u1")).toEqual({ preserve: false, restoreServer: false });
    mockPrisma.appSettings.findUnique.mockResolvedValueOnce({ preserveOriginalAddedAt: false, restorePlexAddedAt: true });
    expect(await loadAddedAtSettings("u1")).toEqual({ preserve: false, restoreServer: false });
    mockPrisma.appSettings.findUnique.mockResolvedValueOnce({ preserveOriginalAddedAt: true, restorePlexAddedAt: true });
    expect(await loadAddedAtSettings("u1")).toEqual({ preserve: true, restoreServer: true });
  });
});

describe("resolvePreservedAddedAt", () => {
  it("reads nothing for an empty batch", async () => {
    expect(await resolvePreservedAddedAt("lib", [], NOW)).toEqual([]);
    expect(mockPrisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it("takes the earliest of the reported, stored and ledger dates", async () => {
    mockPrisma.$queryRawUnsafe
      .mockResolvedValueOnce([{ ratingKey: "a", addedAt: ORIGINAL }])
      .mockResolvedValueOnce([{ dedupKey: "movie:tmdb:2", addedAt: ORIGINAL }]);

    const resolved = await resolvePreservedAddedAt(
      "lib",
      [
        { ratingKey: "a", dedupKey: "movie:tmdb:1", addedAt: UPGRADED },
        { ratingKey: "b", dedupKey: "movie:tmdb:2", addedAt: UPGRADED },
        { ratingKey: "c", dedupKey: "movie:tmdb:3", addedAt: UPGRADED },
        { ratingKey: "d", dedupKey: "movie:tmdb:4", addedAt: new Date("2020-01-01T00:00:00Z") },
      ],
      NOW,
    );

    expect(resolved).toEqual([ORIGINAL, ORIGINAL, UPGRADED, new Date("2020-01-01T00:00:00Z")]);
    // The ledger read excludes the batch's own rows when it looks for other holders.
    const ledgerArgs = mockPrisma.$queryRawUnsafe.mock.calls[1];
    expect(ledgerArgs.slice(1)).toEqual(["lib", ["movie:tmdb:1", "movie:tmdb:2", "movie:tmdb:3", "movie:tmdb:4"], carryOverCutoff(NOW), ["a", "b", "c", "d"]]);
  });

  it("asks the ledger for no key that two rows of the batch share", async () => {
    await resolvePreservedAddedAt(
      "lib",
      [
        { ratingKey: "a", dedupKey: "movie:tmdb:1", addedAt: UPGRADED },
        { ratingKey: "b", dedupKey: "movie:tmdb:1", addedAt: UPGRADED },
        { ratingKey: "c", dedupKey: "movie:tmdb:2", addedAt: UPGRADED },
      ],
      NOW,
    );
    expect(mockPrisma.$queryRawUnsafe.mock.calls[1][2]).toEqual(["movie:tmdb:2"]);
  });

  it("skips the ledger read when no key can carry a date", async () => {
    await resolvePreservedAddedAt("lib", [{ ratingKey: "a", dedupKey: "series:tvdb:5:s0e0", addedAt: UPGRADED }], NOW);
    expect(mockPrisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
  });
});

describe("forgetAddedAt", () => {
  it("writes nothing while preservation is off or without a key", async () => {
    mockPrisma.appSettings.findFirst.mockResolvedValueOnce({ preserveOriginalAddedAt: false });
    await forgetAddedAt([{ libraryId: "lib", dedupKey: "movie:tmdb:1" }], ["m1"], NOW);
    await forgetAddedAt([{ libraryId: "lib", dedupKey: null }], ["m1"], NOW);
    expect(mockPrisma.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it("tombstones each distinct key once", async () => {
    mockPrisma.appSettings.findFirst.mockResolvedValueOnce({ preserveOriginalAddedAt: true });
    await forgetAddedAt(
      [
        { libraryId: "lib", dedupKey: "movie:tmdb:1" },
        { libraryId: "lib", dedupKey: "movie:tmdb:1" },
        { libraryId: "lib", dedupKey: "series:tvdb:5:s0e0" },
      ],
      ["m1", "m2"],
      NOW,
    );
    expect(mockPrisma.$executeRawUnsafe).toHaveBeenCalledTimes(1);
    const args = mockPrisma.$executeRawUnsafe.mock.calls[0];
    expect(args).toContainEqual(["movie:tmdb:1"]);
    expect(args).toContainEqual(["m1", "m2"]);
  });
});

describe("reconcileListedAddedAt", () => {
  const stored = new Map<string, Date | null>([
    ["later", ORIGINAL],
    ["earlier", UPGRADED],
    ["rounding", ORIGINAL],
    ["none", null],
  ]);
  const listed = [
    { ratingKey: "later", addedAt: secs(UPGRADED) },
    { ratingKey: "earlier", addedAt: secs(ORIGINAL) },
    { ratingKey: "rounding", addedAt: secs(ORIGINAL) + ADDED_AT_RESTORE_TOLERANCE_MS / 1000 },
    { ratingKey: "none", addedAt: secs(UPGRADED) },
    { ratingKey: "unlisted-date" },
  ];

  function updatedKeys(): string[] {
    const call = mockPrisma.$executeRawUnsafe.mock.calls[0];
    return call ? call[2] : [];
  }

  it("on: lowers later stored dates, fills missing ones, and corrects the server when restoring", async () => {
    const corrections = await reconcileListedAddedAt("lib", listed, stored, { preserve: true, restoreServer: true });
    expect(corrections).toEqual([{ ratingKey: "later", addedAt: ORIGINAL }]);
    expect(updatedKeys()).toEqual(["earlier", "none"]);
  });

  it("on without restoring: no corrections", async () => {
    expect(await reconcileListedAddedAt("lib", listed, stored, { preserve: true, restoreServer: false })).toEqual([]);
  });

  it("off: puts the server's date back wherever it differs", async () => {
    expect(await reconcileListedAddedAt("lib", listed, stored, { preserve: false, restoreServer: false })).toEqual([]);
    expect(updatedKeys()).toEqual(["later", "earlier", "rounding", "none"]);
  });

  it("writes nothing when every date agrees", async () => {
    await reconcileListedAddedAt("lib", [{ ratingKey: "later", addedAt: secs(ORIGINAL) }], stored, {
      preserve: false,
      restoreServer: false,
    });
    expect(mockPrisma.$executeRawUnsafe).not.toHaveBeenCalled();
  });
});

describe("restoreServerAddedAt", () => {
  const corrections = [
    { ratingKey: "m1", addedAt: ORIGINAL },
    { ratingKey: "m2", addedAt: ORIGINAL },
  ];
  const failWith = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });

  it("writes each correction and marks it as the app's own write", async () => {
    const setAddedAt = vi.fn().mockResolvedValue(undefined);
    const result = await restoreServerAddedAt({ setAddedAt } as unknown as MediaServerClient, server, lib, corrections, newRestoreState());
    expect(result).toEqual({ restored: 2, failed: 0, skipped: 0 });
    // Before and after the writes, so the echo of a late write is still covered.
    expect(mockMarkSelfWrites.mock.calls).toEqual([["s1", ["m1", "m2"]], ["s1", ["m1", "m2"]]]);
    expect(setAddedAt).toHaveBeenCalledWith("1", "m1", "MOVIE", ORIGINAL);
  });

  it("logs a transient failure as retried by the next full sync", async () => {
    const state = newRestoreState();
    const setAddedAt = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(failWith(500));
    expect(await restoreServerAddedAt({ setAddedAt } as unknown as MediaServerClient, server, lib, corrections, state)).toEqual({
      restored: 1,
      failed: 1,
      skipped: 0,
    });
    expect(state.refused).toBe(false);
    expect(mockLogger.warn).toHaveBeenCalledWith("Sync", expect.stringContaining("the next full sync retries"), expect.anything());
  });

  it.each([401, 403])("stops for the run after a %i, warning once", async (status) => {
    const state = newRestoreState();
    const setAddedAt = vi.fn().mockRejectedValue(failWith(status));
    const client = { setAddedAt } as unknown as MediaServerClient;
    expect(await restoreServerAddedAt(client, server, lib, corrections, state)).toEqual({ restored: 0, failed: 2, skipped: 0 });
    expect(await restoreServerAddedAt(client, server, lib, corrections, state)).toEqual({ restored: 0, failed: 0, skipped: 2 });
    expect(state.refused).toBe(true);
    expect(setAddedAt).toHaveBeenCalledTimes(2);
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn.mock.calls[0][1]).toContain(`HTTP ${status}`);
  });

  it("does nothing without corrections or a client that can set the date", async () => {
    expect(await restoreServerAddedAt({} as MediaServerClient, server, lib, corrections, newRestoreState())).toEqual({
      restored: 0,
      failed: 0,
      skipped: 2,
    });
    expect(
      await restoreServerAddedAt({ setAddedAt: vi.fn() } as unknown as MediaServerClient, server, lib, [], newRestoreState()),
    ).toEqual({ restored: 0, failed: 0, skipped: 0 });
    expect(mockMarkSelfWrites).not.toHaveBeenCalled();
  });

  it("marks and writes a long list a chunk at a time, and stops on a refusal", async () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ ratingKey: `k${i}`, addedAt: ORIGINAL }));
    const setAddedAt = vi.fn(async (_s: string, rk: string) => {
      if (rk === "k150") throw failWith(403);
    });
    const state = newRestoreState();
    const result = await restoreServerAddedAt({ setAddedAt } as unknown as MediaServerClient, server, lib, many, state);
    expect(result).toEqual({ restored: 199, failed: 1, skipped: 50 });
    expect(mockMarkSelfWrites.mock.calls.map((c) => c[1].length)).toEqual([100, 100, 100, 100]);
    expect(setAddedAt).toHaveBeenCalledTimes(200);
  });

  it("stops writing once the run is aborted", async () => {
    const controller = new AbortController();
    const many = Array.from({ length: 150 }, (_, i) => ({ ratingKey: `k${i}`, addedAt: ORIGINAL }));
    const setAddedAt = vi.fn(async (_s: string, rk: string) => {
      if (rk === "k1") controller.abort();
    });
    const result = await restoreServerAddedAt(
      { setAddedAt } as unknown as MediaServerClient,
      server,
      lib,
      many,
      newRestoreState(),
      controller.signal,
    );
    // The writes already started finish; nothing new is started.
    expect(result.restored).toBeLessThan(10);
    expect(result.restored + result.skipped).toBe(150);
    expect(result.failed).toBe(0);
  });
});
