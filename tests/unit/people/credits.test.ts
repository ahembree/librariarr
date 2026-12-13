/** The pure parts of the credit writer: what a credit is read as, and a show's key. */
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

import { collectCredits, seriesKeyOfShow, writeItemCredits, MAX_CREDITS_PER_KIND } from "@/lib/people/credits";

const plex = { id: "server-1", type: "PLEX" as const };
const jellyfin = { id: "server-2", type: "JELLYFIN" as const };

describe("collectCredits", () => {
  it("reads cast, directors and writers, each at its place in its list", () => {
    const credits = collectCredits(plex, {
      Role: [{ tag: "Alex Example", tagKey: "a", role: " Lead ", thumb: "/photo/a" }, { tag: "Sam Sample", tagKey: "b" }],
      Director: [{ tag: "Dana Director", tagKey: "d" }],
      Writer: [{ tag: "Casey Cast", tagKey: "c" }],
    });
    expect(credits).toEqual([
      { kind: "ACTOR", position: 0, key: "plex:a", mediaServerId: null, name: "Alex Example", thumb: "/photo/a", character: "Lead" },
      { kind: "ACTOR", position: 1, key: "plex:b", mediaServerId: null, name: "Sam Sample", thumb: null, character: null },
      { kind: "DIRECTOR", position: 0, key: "plex:d", mediaServerId: null, name: "Dana Director", thumb: null, character: null },
      { kind: "WRITER", position: 0, key: "plex:c", mediaServerId: null, name: "Casey Cast", thumb: null, character: null },
    ]);
  });

  it("keys a Jellyfin person by the server's own id for them", () => {
    const [credit] = collectCredits(jellyfin, { Role: [{ tag: "Alex Example", personId: "p1" }] });
    expect(credit).toMatchObject({ key: "jf:server-2:p1", mediaServerId: "server-2" });
  });

  it("keeps a part only for cast, and skips a tag with no name without moving the others", () => {
    const credits = collectCredits(plex, {
      Role: [{ tag: "  ", tagKey: "x" }, { tag: "Alex Example", tagKey: "a" }],
      Director: [{ tag: "Dana Director", tagKey: "d", role: "Lead" } as never],
    });
    expect(credits.map((c) => [c.kind, c.position, c.character])).toEqual([["ACTOR", 1, null], ["DIRECTOR", 0, null]]);
  });

  it("strips control characters from a name and a part, and drops a photo path or id holding one", () => {
    const [credit] = collectCredits(plex, {
      Role: [{ tag: "Alex\u0000 Exa\u0007mple", tagKey: "b\u0000c", role: "Le\u0000ad", thumb: "/photo\u0000/a" }],
    });
    expect(credit).toMatchObject({ name: "Alex Example", character: "Lead", thumb: null, key: "name:server-1:alex example" });
  });

  it("cuts a list longer than the cap", () => {
    const Role = Array.from({ length: MAX_CREDITS_PER_KIND + 5 }, (_, n) => ({ tag: `Person ${n}`, tagKey: `k${n}` }));
    expect(collectCredits(plex, { Role })).toHaveLength(MAX_CREDITS_PER_KIND);
  });

  it("is empty for an item listing nobody", () => {
    expect(collectCredits(plex, {})).toEqual([]);
  });
});

describe("seriesKeyOfShow", () => {
  it("prefers the TVDB id, then TMDB, then the title", () => {
    expect(seriesKeyOfShow({ title: "Show 1", ratingKey: "9", Guid: [{ id: "tmdb://20" }, { id: "tvdb://10" }] })).toBe("tvdb:10");
    expect(seriesKeyOfShow({ title: "Show 1", ratingKey: "9", Guid: [{ id: "tmdb://20" }] })).toBe("tmdb:20");
    expect(seriesKeyOfShow({ title: " Show 1 ", ratingKey: "9" })).toBe("title:show 1");
  });

  it("falls back to the rating key for a show with neither an id nor a title", () => {
    expect(seriesKeyOfShow({ title: "", ratingKey: "9", Guid: [{ id: "not a guid" }] })).toBe("show:9");
  });
});

describe("writeItemCredits", () => {
  it("writes nothing, and opens no transaction, when every item's detail is incomplete", async () => {
    const result = await writeItemCredits(plex, [
      { mediaItemId: "item-1", item: { ratingKey: "1", title: "Movie 1", type: "movie", detailIncomplete: true } as never },
    ]);
    expect(result).toEqual([]);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
});
