/** The grouping behind person linking: which joins it allows. */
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

import { PersonGroups, recomputePersonLinks } from "@/lib/people/person-links";

const plex = (id: string, personId: string) => ({ id, key: `plex:${id}`, mediaServerId: null, personId });
const jf = (id: string, serverId: string, personId: string) => ({ id, key: `jf:${serverId}:${id}`, mediaServerId: serverId, personId });

describe("PersonGroups", () => {
  it("starts every person as its own group", () => {
    const groups = new PersonGroups();
    groups.add("p1", plex("s1", "p1"));
    groups.add("p2", jf("s2", "srv", "p2"));
    expect(groups.has("p1")).toBe(true);
    expect(groups.has("p3")).toBe(false);
    expect(groups.find("p1")).toBe("p1");
    expect([...groups.members().keys()].sort()).toEqual(["p1", "p2"]);
  });

  it("joins two people of different identity spaces", () => {
    const groups = new PersonGroups();
    groups.add("p1", plex("s1", "p1"));
    groups.add("p2", jf("s2", "srv", "p2"));
    expect(groups.wouldMixOneSpace("p1", "p2")).toBe(false);
    groups.union("p1", "p2");
    expect(groups.find("p2")).toBe("p1");
    expect(groups.members().get("p1")?.sort()).toEqual(["p1", "p2"]);
  });

  it("refuses two Plex identities, and two identities of one server", () => {
    const groups = new PersonGroups();
    groups.add("p1", plex("s1", "p1"));
    groups.add("p2", plex("s2", "p2"));
    groups.add("p3", jf("s3", "srv", "p3"));
    groups.add("p4", jf("s4", "srv", "p4"));
    expect(groups.wouldMixOneSpace("p1", "p2")).toBe(true);
    expect(groups.wouldMixOneSpace("p3", "p4")).toBe(true);
  });

  it("carries a group's spaces through a join, so a third person cannot bridge two of one space", () => {
    const groups = new PersonGroups();
    groups.add("p1", plex("s1", "p1"));
    groups.add("p2", jf("s2", "srv", "p2"));
    groups.add("p3", plex("s3", "p3"));
    groups.union("p1", "p2");
    // p2 now stands with a Plex identity: another Plex person cannot join through it.
    expect(groups.wouldMixOneSpace("p2", "p3")).toBe(true);
  });

  it("treats a join of one group with itself as nothing", () => {
    const groups = new PersonGroups();
    groups.add("p1", plex("s1", "p1"));
    groups.union("p1", "p1");
    expect(groups.members().get("p1")).toEqual(["p1"]);
  });
});

describe("recomputePersonLinks", () => {
  it("reads nothing for a scoped pass over no identities", async () => {
    expect(await recomputePersonLinks({ sourceIds: [] })).toEqual({ merged: 0 });
    expect(mockPrisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it("counts only id-based show keys as a title in common", async () => {
    mockPrisma.$queryRawUnsafe.mockResolvedValue([]);
    await recomputePersonLinks();
    const sql = mockPrisma.$queryRawUnsafe.mock.calls.map((args: unknown[]) => String(args[0])).find((text: string) => text.includes('"titles"'));
    expect(sql).toContain(`sc."seriesKey" LIKE 'tvdb:%' OR sc."seriesKey" LIKE 'tmdb:%'`);
    expect(sql).toContain(`mi."seriesKey" LIKE 'tvdb:%' OR mi."seriesKey" LIKE 'tmdb:%'`);
    expect(sql).not.toContain("NOT LIKE 'title:%'");
  });
});
