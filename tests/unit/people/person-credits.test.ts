/** The request-parsing and guard parts of the person reads. */
import { describe, it, expect, vi } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  $queryRawUnsafe: vi.fn(),
  $executeRawUnsafe: vi.fn(),
  $transaction: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { PERSON_SEARCH_MAX_LIMIT, loadPersonKeys, parseCreditKind, searchPeople } from "@/lib/people/person-credits";

describe("parseCreditKind", () => {
  it("accepts the three kinds and nothing else", () => {
    expect(parseCreditKind("ACTOR")).toBe("ACTOR");
    expect(parseCreditKind("DIRECTOR")).toBe("DIRECTOR");
    expect(parseCreditKind("WRITER")).toBe("WRITER");
    for (const value of ["actor", "PRODUCER", "", null, undefined]) expect(parseCreditKind(value)).toBeNull();
  });
});

describe("searchPeople", () => {
  it("reads nothing for a blank search or no servers", async () => {
    expect(await searchPeople("   ", ["server-1"], 10)).toEqual([]);
    expect(await searchPeople("alex", [], 10)).toEqual([]);
    expect(mockPrisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it("keeps at most the capped number of results, most credited first", async () => {
    mockPrisma.$queryRawUnsafe
      .mockResolvedValueOnce(Array.from({ length: 80 }, (_, n) => ({ id: `p${n}`, name: `Sam ${n}` })))
      .mockResolvedValueOnce(Array.from({ length: 80 }, (_, n) => ({ personId: `p${n}`, credits: n + 1 })))
      .mockResolvedValue([]);
    const results = await searchPeople("sam", ["server-1"], 5000);
    expect(results).toHaveLength(PERSON_SEARCH_MAX_LIMIT);
    expect(results[0]).toMatchObject({ id: "p79", creditCount: 80 });
    mockPrisma.$queryRawUnsafe.mockReset();
  });

  it("ranks in the database before cutting, with the name escaped", async () => {
    mockPrisma.$queryRawUnsafe.mockResolvedValue([]);
    expect(await searchPeople("  50%_Off ", ["server-1"], 5000)).toEqual([]);
    const [sql, pattern, needle] = mockPrisma.$queryRawUnsafe.mock.calls[0];
    expect(pattern).toBe("50\\%\\_off");
    expect(needle).toBe("50%_off");
    // The credit count orders the rows the LIMIT then cuts, never the name's length.
    expect(String(sql)).toMatch(/ORDER BY c\."exact" DESC, c\."credits" DESC[\s\S]*LIMIT \$3/);
    expect(String(sql)).not.toContain("LENGTH(");
  });
});

describe("loadPersonKeys", () => {
  it("groups the keys by person", async () => {
    mockPrisma.$queryRawUnsafe.mockResolvedValue([
      { personId: "p1", key: "plex:a" },
      { personId: "p1", key: "jf:s:1" },
      { personId: "p2", key: "plex:b" },
    ]);
    const keys = await loadPersonKeys(["p1", "p2"]);
    expect(keys.get("p1")?.sort()).toEqual(["jf:s:1", "plex:a"]);
    expect(keys.get("p2")).toEqual(["plex:b"]);
  });
});
