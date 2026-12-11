import { describe, it, expect, beforeEach, vi } from "vitest";

const mockPrisma = vi.hoisted(() => ({ appSettings: { findFirst: vi.fn() }, mediaItem: { findMany: vi.fn() } }));
const mockLogger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
const mockForget = vi.hoisted(() => vi.fn());

vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/logger", () => ({ logger: mockLogger }));
vi.mock("@/lib/sync/original-added-at", () => ({ forgetAddedAt: mockForget }));

import { captureDeletedAddedAt, forgetDeletedAddedAt } from "@/lib/lifecycle/deleted-added-at";

const movie = { id: "m1", libraryId: "lib", parentTitle: null, seriesKey: null, fileSize: null };

beforeEach(() => {
  vi.resetAllMocks();
  mockPrisma.appSettings.findFirst.mockResolvedValue({ preserveOriginalAddedAt: true });
});

describe("captureDeletedAddedAt", () => {
  it("reads nothing for a non-destructive action or while preservation is off", async () => {
    expect(await captureDeletedAddedAt("UNMONITOR_RADARR", movie, [])).toBeNull();
    expect(mockPrisma.appSettings.findFirst).not.toHaveBeenCalled();
    mockPrisma.appSettings.findFirst.mockResolvedValueOnce({ preserveOriginalAddedAt: false });
    expect(await captureDeletedAddedAt("DELETE_RADARR", movie, [])).toBeNull();
    expect(mockPrisma.mediaItem.findMany).not.toHaveBeenCalled();
  });

  it("reads the item and its members, and the whole group for a whole-show delete", async () => {
    mockPrisma.mediaItem.findMany.mockResolvedValue([{ id: "m1", libraryId: "lib", dedupKey: "k" }]);
    expect(await captureDeletedAddedAt("DELETE_RADARR", movie, ["m2"])).toEqual({ rows: [{ id: "m1", libraryId: "lib", dedupKey: "k" }] });
    expect(mockPrisma.mediaItem.findMany.mock.calls[0][0].where).toEqual({ id: { in: ["m1", "m2"] } });

    await captureDeletedAddedAt("DELETE_SONARR", { ...movie, parentTitle: "Lost", seriesKey: "tvdb:1" }, []);
    expect(mockPrisma.mediaItem.findMany.mock.calls[1][0].where).toEqual({
      OR: [{ id: { in: ["m1"] } }, { type: "SERIES", libraryId: "lib", seriesKey: "tvdb:1" }],
    });
  });

  it("never throws", async () => {
    mockPrisma.mediaItem.findMany.mockRejectedValue(new Error("db down"));
    expect(await captureDeletedAddedAt("DELETE_RADARR", movie, [])).toBeNull();
    expect(mockLogger.warn).toHaveBeenCalledExactlyOnceWith(
      "Lifecycle",
      "Could not read the items a delete targets for the date-added record",
      { error: "Error: db down" },
    );
  });
});

describe("forgetDeletedAddedAt", () => {
  it("tombstones the captured rows and the extra members the action reports", async () => {
    mockPrisma.mediaItem.findMany.mockResolvedValue([{ id: "e9", libraryId: "lib", dedupKey: "k9" }]);
    await forgetDeletedAddedAt({ rows: [{ id: "m1", libraryId: "lib", dedupKey: "k" }] }, { deletedMemberIds: ["m1", "e9"] });
    expect(mockPrisma.mediaItem.findMany.mock.calls[0][0].where).toEqual({ id: { in: ["e9"] } });
    expect(mockForget).toHaveBeenCalledWith(
      [
        { id: "m1", libraryId: "lib", dedupKey: "k" },
        { id: "e9", libraryId: "lib", dedupKey: "k9" },
      ],
      ["m1", "e9"],
    );
  });

  it("does nothing without targets and never throws", async () => {
    await forgetDeletedAddedAt(null);
    await forgetDeletedAddedAt({ rows: [] });
    expect(mockForget).not.toHaveBeenCalled();
    mockForget.mockRejectedValueOnce(new Error("db down"));
    await expect(forgetDeletedAddedAt({ rows: [{ id: "m1", libraryId: "lib", dedupKey: "k" }] })).resolves.toBeUndefined();
    expect(mockLogger.warn).toHaveBeenCalledExactlyOnceWith(
      "Lifecycle",
      "Could not clear the preserved date added of deleted items",
      { error: "Error: db down" },
    );
  });
});
