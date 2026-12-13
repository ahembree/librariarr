/** What `attachCreditKeys` reads, and what it leaves alone. */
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

import { attachCreditKeys } from "@/lib/people/credit-values";
import type { ConditionGroup } from "@/lib/conditions/types";

const group = (rules: Array<Record<string, unknown>>): ConditionGroup[] =>
  [{ id: "g1", condition: "AND", rules, groups: [] }] as unknown as ConditionGroup[];

beforeEach(() => {
  mockPrisma.$queryRawUnsafe.mockReset();
});

describe("attachCreditKeys", () => {
  it("reads nothing and changes nothing without a people rule", async () => {
    const rows = [{ id: "item-1", title: "Movie 1" }];
    const out = await attachCreditKeys(rows, group([{ id: "r1", field: "year", operator: "equals", value: "2020" }]));
    expect(out).toBe(rows);
    expect(rows[0]).toEqual({ id: "item-1", title: "Movie 1" });
    expect(mockPrisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it("reads nothing for no rows", async () => {
    await attachCreditKeys([], group([{ id: "r1", field: "actor", operator: "isNull", value: "" }]));
    expect(mockPrisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it("asks for the stored cast of the candidates' shows only, by a join", async () => {
    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: unknown) => {
      const text = String(sql);
      if (text.includes('FROM "MediaItem"')) {
        return [
          { id: "ep-1", type: "SERIES", libraryId: "lib-1", seriesKey: "tvdb:1", read: true },
          { id: "movie-1", type: "MOVIE", libraryId: "lib-2", seriesKey: null, read: true },
        ];
      }
      if (text.includes('unnest($1::text[], $2::text[]) AS w')) return [{ libraryId: "lib-1", seriesKey: "tvdb:1", hasCast: true }];
      return [];
    });
    const rows: Array<Record<string, unknown>> = [{ id: "ep-1" }, { id: "movie-1" }];
    await attachCreditKeys(rows, group([{ id: "r1", field: "seriesCast", operator: "isNotNull", value: "" }]));

    const castCall = mockPrisma.$queryRawUnsafe.mock.calls.find((args: unknown[]) => String(args[0]).includes('"SeriesCast" sc ON'));
    expect(castCall?.slice(1)).toEqual([["lib-1"], ["tvdb:1"]]);
    expect(String(castCall?.[0])).not.toContain("EXISTS");
    expect(rows[0].seriesCastKeys).toEqual(["*"]);
    // A movie has no show: the criterion cannot answer for it.
    expect(rows[1].seriesCastKeys).toBeNull();
  });
});
