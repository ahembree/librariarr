import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockExecute, mockInvalidate, mockEmit } = vi.hoisted(() => ({
  mockExecute: vi.fn(),
  mockInvalidate: vi.fn(),
  mockEmit: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: { $executeRawUnsafe: mockExecute } }));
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
