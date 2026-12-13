/** The guards of the per-item credit reads. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  $queryRawUnsafe: vi.fn(),
  $executeRawUnsafe: vi.fn(),
  $transaction: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { loadItemCredits, loadSeriesCastOf } from "@/lib/people/item-credits";

beforeEach(() => {
  mockPrisma.$queryRawUnsafe.mockReset();
});

describe("loadItemCredits", () => {
  it("reads one item's credits in list order per kind", async () => {
    const rows = [{ kind: "ACTOR", position: 0, personId: "p1", name: "Alex Example", character: "Lead", hasThumb: true }];
    mockPrisma.$queryRawUnsafe.mockResolvedValue(rows);
    expect(await loadItemCredits("item-1")).toEqual(rows);
    const [sql, id] = mockPrisma.$queryRawUnsafe.mock.calls[0];
    expect(id).toBe("item-1");
    expect(String(sql)).toContain('ORDER BY c."kind", c."position"');
  });
});

describe("loadSeriesCastOf", () => {
  it("is null, without a read, for an episode that names no show", async () => {
    expect(await loadSeriesCastOf("lib-1", null)).toBeNull();
    expect(mockPrisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it("is null for a show no sync has stored", async () => {
    mockPrisma.$queryRawUnsafe.mockResolvedValue([]);
    expect(await loadSeriesCastOf("lib-1", "100")).toBeNull();
  });
});
