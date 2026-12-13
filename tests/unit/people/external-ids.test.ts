/** Which people a lookup run marks as asked (`fillPersonExternalIds`). */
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

import { fillPersonExternalIds, PERSON_EXTERNAL_ID_BATCH } from "@/lib/people/external-ids";

type Ids = Map<string, { tmdbId?: string; imdbId?: string }>;
const pending = (count: number, prefix = "p") =>
  Array.from({ length: count }, (_, n) => ({ id: `${prefix}${String(n).padStart(4, "0")}`, key: `jf:srv:${prefix}${n}` }));
const marked = () =>
  mockPrisma.$executeRawUnsafe.mock.calls.flatMap((args: unknown[]) => args[1] as string[]);

beforeEach(() => {
  mockPrisma.$queryRawUnsafe.mockReset();
  mockPrisma.$executeRawUnsafe.mockReset().mockResolvedValue(0);
});

describe("fillPersonExternalIds", () => {
  it("does nothing for a client without the lookup", async () => {
    expect(await fillPersonExternalIds({}, "srv")).toEqual({ checked: 0, failed: 0 });
    expect(mockPrisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it("marks an answered batch, people the answer leaves out included", async () => {
    mockPrisma.$queryRawUnsafe.mockResolvedValue(pending(3));
    const getPersonExternalIds = vi.fn(async (): Promise<Ids> => new Map([["p0", { tmdbId: "5" }]]));
    expect(await fillPersonExternalIds({ getPersonExternalIds }, "srv")).toEqual({ checked: 3, failed: 0 });
    expect(marked()).toEqual(["p0000", "p0001", "p0002"]);
  });

  it("holds an unanswered batch back, then marks it once a later batch is answered", async () => {
    mockPrisma.$queryRawUnsafe.mockResolvedValue([...pending(PERSON_EXTERNAL_ID_BATCH, "a"), ...pending(1, "b")]);
    const getPersonExternalIds = vi.fn(async (ids: string[]): Promise<Ids> =>
      ids.includes("b0") ? new Map([["b0", {}]]) : new Map(),
    );
    expect(await fillPersonExternalIds({ getPersonExternalIds }, "srv")).toEqual({ checked: PERSON_EXTERNAL_ID_BATCH + 1, failed: 0 });
    expect(marked()).toHaveLength(PERSON_EXTERNAL_ID_BATCH + 1);
  });

  it("marks nobody and stops after three unanswered batches when none is answered", async () => {
    mockPrisma.$queryRawUnsafe.mockResolvedValue(pending(PERSON_EXTERNAL_ID_BATCH * 5));
    const getPersonExternalIds = vi.fn(async (): Promise<Ids> => new Map());
    expect(await fillPersonExternalIds({ getPersonExternalIds }, "srv")).toEqual({ checked: 0, failed: PERSON_EXTERNAL_ID_BATCH * 3 });
    expect(getPersonExternalIds).toHaveBeenCalledTimes(3);
    expect(mockPrisma.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it("marks an unanswered batch that follows an answered one", async () => {
    mockPrisma.$queryRawUnsafe.mockResolvedValue([...pending(PERSON_EXTERNAL_ID_BATCH, "a"), ...pending(2, "b")]);
    const getPersonExternalIds = vi.fn(async (ids: string[]): Promise<Ids> =>
      ids.includes("a0") ? new Map([["a0", {}]]) : new Map(),
    );
    expect(await fillPersonExternalIds({ getPersonExternalIds }, "srv")).toEqual({ checked: PERSON_EXTERNAL_ID_BATCH + 2, failed: 0 });
  });

  it("leaves a failed batch unasked and carries on", async () => {
    mockPrisma.$queryRawUnsafe.mockResolvedValue([...pending(PERSON_EXTERNAL_ID_BATCH, "a"), ...pending(1, "b")]);
    const getPersonExternalIds = vi.fn(async (ids: string[]): Promise<Ids> => {
      if (ids.includes("a0")) throw new Error("timeout");
      return new Map([["b0", { imdbId: "nm1" }]]);
    });
    expect(await fillPersonExternalIds({ getPersonExternalIds }, "srv")).toEqual({ checked: 1, failed: PERSON_EXTERNAL_ID_BATCH });
    expect(marked()).toEqual(["b0000"]);
  });
});
