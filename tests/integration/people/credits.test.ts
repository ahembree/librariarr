/**
 * The sync's credit writers (`src/lib/people/credits.ts`) against the real
 * database: item credits, a show's own cast, and the cleanup.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { createTestUser, createTestServer, createTestLibrary, createTestMediaItem, createTestPersonSource } from "../../setup/test-helpers";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  alignSeriesCastKeys,
  collectCredits,
  loadSeriesCastVersions,
  MAX_CREDITS_PER_KIND,
  pruneOrphanPeople,
  PRUNE_BATCH_SIZE,
  pruneSeriesCast,
  seriesKeyOfShow,
  writeItemCredits,
  writeSeriesCast,
} from "@/lib/people/credits";
import type { MediaMetadataItem } from "@/lib/media-server/types";

const prisma = getTestPrisma();

function metadata(overrides: Partial<MediaMetadataItem>): MediaMetadataItem {
  return { ratingKey: "1", key: "/library/metadata/1", type: "movie", title: "Movie 1", ...overrides };
}

async function setup(type: "PLEX" | "JELLYFIN" = "PLEX") {
  const user = await createTestUser();
  const server = await createTestServer(user.id, { type });
  const library = await createTestLibrary(server.id, { type: "MOVIE" });
  return { server: { id: server.id, type }, library };
}

async function creditsOf(mediaItemId: string) {
  const rows = await prisma.mediaItemCredit.findMany({
    where: { mediaItemId },
    orderBy: [{ kind: "asc" }, { position: "asc" }],
    include: { personSource: true },
  });
  return rows.map((row) => ({
    kind: row.kind,
    position: row.position,
    key: row.personSource.key,
    name: row.personSource.name,
    character: row.character,
  }));
}

beforeEach(async () => {
  await cleanDatabase();
});
afterAll(async () => {
  await disconnectTestDb();
});

describe("collectCredits", () => {
  const server = { id: "s1", type: "PLEX" as const };

  it("lists cast, directors and writers with their place in each list", () => {
    const credits = collectCredits(server, {
      Role: [
        { tag: "Alex Example", tagKey: "a", role: " Lead ", thumb: "https://img.example.com/a.jpg" },
        { tag: "Sam Sample", tagKey: "b" },
      ],
      Director: [{ tag: "Dana Director", tagKey: "d" }],
      Writer: [{ tag: "Wren Writer", id: 9 }],
    });
    expect(credits).toEqual([
      { kind: "ACTOR", position: 0, key: "plex:a", mediaServerId: null, name: "Alex Example", thumb: "https://img.example.com/a.jpg", character: "Lead" },
      { kind: "ACTOR", position: 1, key: "plex:b", mediaServerId: null, name: "Sam Sample", thumb: null, character: null },
      { kind: "DIRECTOR", position: 0, key: "plex:d", mediaServerId: null, name: "Dana Director", thumb: null, character: null },
      { kind: "WRITER", position: 0, key: "plextag:s1:9", mediaServerId: "s1", name: "Wren Writer", thumb: null, character: null },
    ]);
  });

  it("keeps a nameless tag's place empty so the cast's positions still match the roles list", () => {
    const credits = collectCredits(server, { Role: [{ tag: "" }, { tag: "Alex Example", tagKey: "a" }] });
    expect(credits.map((c) => c.position)).toEqual([1]);
  });

  it("cuts an absurdly long list", () => {
    const Role = Array.from({ length: MAX_CREDITS_PER_KIND + 50 }, (_, i) => ({ tag: `Person ${i}`, tagKey: `k${i}` }));
    expect(collectCredits(server, { Role })).toHaveLength(MAX_CREDITS_PER_KIND);
  });
});

describe("writeItemCredits", () => {
  it("stores the credits, one person per identity, and stamps the item", async () => {
    const { server, library } = await setup();
    const item = await createTestMediaItem(library.id);
    expect(item.creditsSyncedAt).toBeNull();

    const sourceIds = await writeItemCredits(server, [{
      mediaItemId: item.id,
      item: metadata({
        Role: [{ tag: "Alex Example", tagKey: "a", role: "Lead" }, { tag: "Sam Sample", tagKey: "b" }],
        Director: [{ tag: "Alex Example", tagKey: "a" }],
      }),
    }]);

    expect(await creditsOf(item.id)).toEqual([
      { kind: "ACTOR", position: 0, key: "plex:a", name: "Alex Example", character: "Lead" },
      { kind: "ACTOR", position: 1, key: "plex:b", name: "Sam Sample", character: null },
      { kind: "DIRECTOR", position: 0, key: "plex:a", name: "Alex Example", character: null },
    ]);
    expect(sourceIds).toHaveLength(2);
    expect(await prisma.personSource.count()).toBe(2);
    expect(await prisma.person.count()).toBe(2);
    expect((await prisma.mediaItem.findUniqueOrThrow({ where: { id: item.id } })).creditsSyncedAt).not.toBeNull();
  });

  it("keeps two same-named people apart when their ids differ", async () => {
    const { server, library } = await setup();
    const a = await createTestMediaItem(library.id);
    const b = await createTestMediaItem(library.id);
    await writeItemCredits(server, [
      { mediaItemId: a.id, item: metadata({ Role: [{ tag: "Alex Example", tagKey: "one" }] }) },
      { mediaItemId: b.id, item: metadata({ Role: [{ tag: "Alex Example", tagKey: "two" }] }) },
    ]);
    const people = await prisma.person.findMany();
    expect(people).toHaveLength(2);
    expect(people.map((p) => p.name)).toEqual(["Alex Example", "Alex Example"]);
  });

  it("reuses the stored identity and replaces an item's credits on a second write", async () => {
    const { server, library } = await setup();
    const item = await createTestMediaItem(library.id);
    await writeItemCredits(server, [{ mediaItemId: item.id, item: metadata({ Role: [{ tag: "Alex Example", tagKey: "a" }, { tag: "Sam Sample", tagKey: "b" }] }) }]);
    const firstPerson = await prisma.personSource.findUniqueOrThrow({ where: { key: "plex:a" } });

    await writeItemCredits(server, [{ mediaItemId: item.id, item: metadata({ Role: [{ tag: "Alex Example", tagKey: "a", role: "Lead" }] }) }]);

    expect(await creditsOf(item.id)).toEqual([
      { kind: "ACTOR", position: 0, key: "plex:a", name: "Alex Example", character: "Lead" },
    ]);
    const again = await prisma.personSource.findUniqueOrThrow({ where: { key: "plex:a" } });
    expect(again.id).toBe(firstPerson.id);
    expect(again.personId).toBe(firstPerson.personId);
  });

  it("clears the credits of an item whose metadata now lists nobody", async () => {
    const { server, library } = await setup();
    const item = await createTestMediaItem(library.id);
    await writeItemCredits(server, [{ mediaItemId: item.id, item: metadata({ Role: [{ tag: "Alex Example", tagKey: "a" }] }) }]);
    await writeItemCredits(server, [{ mediaItemId: item.id, item: metadata({}) }]);
    expect(await creditsOf(item.id)).toEqual([]);
  });

  it("leaves an item read only from the bulk listing untouched and still pending", async () => {
    const { server, library } = await setup();
    const item = await createTestMediaItem(library.id);
    await writeItemCredits(server, [{ mediaItemId: item.id, item: metadata({ Role: [{ tag: "Alex Example", tagKey: "a" }, { tag: "Sam Sample", tagKey: "b" }] }) }]);
    await prisma.mediaItem.update({ where: { id: item.id }, data: { creditsSyncedAt: null } });

    const sourceIds = await writeItemCredits(server, [{
      mediaItemId: item.id,
      item: metadata({ detailIncomplete: true, Role: [{ tag: "Alex Example", tagKey: "a" }] }),
    }]);

    expect(sourceIds).toEqual([]);
    expect(await creditsOf(item.id)).toHaveLength(2);
    expect((await prisma.mediaItem.findUniqueOrThrow({ where: { id: item.id } })).creditsSyncedAt).toBeNull();
  });

  it("follows a renamed identity and keeps its photo when the server sends none", async () => {
    const { server, library } = await setup();
    const item = await createTestMediaItem(library.id);
    await writeItemCredits(server, [{ mediaItemId: item.id, item: metadata({ Role: [{ tag: "Alex Example", tagKey: "a", thumb: "https://img.example.com/a.jpg" }] }) }]);
    await writeItemCredits(server, [{ mediaItemId: item.id, item: metadata({ Role: [{ tag: "Alex Q. Example", tagKey: "a" }] }) }]);

    const source = await prisma.personSource.findUniqueOrThrow({ where: { key: "plex:a" }, include: { person: true } });
    expect(source.name).toBe("Alex Q. Example");
    expect(source.nameKey).toBe("alex q. example");
    expect(source.thumb).toBe("https://img.example.com/a.jpg");
    expect(source.person.name).toBe("Alex Q. Example");
  });

  it("scopes a Jellyfin person to its server", async () => {
    const { server, library } = await setup("JELLYFIN");
    const item = await createTestMediaItem(library.id);
    await writeItemCredits(server, [{ mediaItemId: item.id, item: metadata({ Role: [{ tag: "Alex Example", personId: "p-1", thumb: "/Items/p-1/Images/Primary" }] }) }]);
    const source = await prisma.personSource.findFirstOrThrow();
    expect(source.key).toBe(`jf:${server.id}:p-1`);
    expect(source.mediaServerId).toBe(server.id);
    expect(source.thumb).toBe("/Items/p-1/Images/Primary");
  });

  it("stores a name, part or photo path holding a NUL or control character instead of failing the write", async () => {
    const { server, library } = await setup();
    const item = await createTestMediaItem(library.id);
    await writeItemCredits(server, [{
      mediaItemId: item.id,
      item: metadata({
        Role: [
          { tag: "Alex\u0000 Exa\u0007mple", tagKey: "a", role: "Le\u0000ad", thumb: "https://img.example.com/a\u0000.jpg" },
          // An id that is not one: the tag falls back to its name on this server.
          { tag: "Sam Sample", tagKey: "b\u0000c" },
        ],
      }),
    }]);
    const credits = await creditsOf(item.id);
    expect(credits).toEqual([
      { kind: "ACTOR", position: 0, key: "plex:a", name: "Alex Example", character: "Lead" },
      { kind: "ACTOR", position: 1, key: `name:${server.id}:sam sample`, name: "Sam Sample", character: null },
    ]);
    // A photo path that cannot be stored is no photo.
    expect((await prisma.personSource.findUniqueOrThrow({ where: { key: "plex:a" } })).thumb).toBeNull();
  });

  it("writes an item listed twice in one batch once, from its last entry", async () => {
    const { server, library } = await setup();
    const item = await createTestMediaItem(library.id);
    await writeItemCredits(server, [
      { mediaItemId: item.id, item: metadata({ Role: [{ tag: "Alex Example", tagKey: "a" }] }) },
      { mediaItemId: item.id, item: metadata({ Role: [{ tag: "Sam Sample", tagKey: "b" }] }) },
    ]);
    expect((await creditsOf(item.id)).map((c) => c.name)).toEqual(["Sam Sample"]);
  });

  it("does not rewrite an item whose credits are unchanged, and stamps it only once", async () => {
    const { server, library } = await setup();
    const item = await createTestMediaItem(library.id);
    const other = await createTestMediaItem(library.id);
    const entry = (id: string, role = "Lead") => ({
      mediaItemId: id,
      item: metadata({ Role: [{ tag: "Alex Example", tagKey: "a", role }], Director: [{ tag: "Dana Director", tagKey: "d" }] }),
    });
    await writeItemCredits(server, [entry(item.id), entry(other.id)], new Date("2024-01-01T00:00:00Z"));
    const rowIds = async () =>
      (await prisma.$queryRawUnsafe<Array<{ id: string; ctid: string }>>(
        `SELECT "mediaItemId" AS "id", ctid::text AS "ctid" FROM "MediaItemCredit" ORDER BY "mediaItemId", "kind", "position"`,
      )).map((row) => `${row.id}@${row.ctid}`);
    const before = await rowIds();

    // The same credits again, as every full sync of a Jellyfin library sends them.
    const sources = await writeItemCredits(server, [entry(item.id), entry(other.id)], new Date("2025-01-01T00:00:00Z"));
    expect(await rowIds()).toEqual(before);
    expect(sources).toHaveLength(2);
    expect((await prisma.mediaItem.findUniqueOrThrow({ where: { id: item.id } })).creditsSyncedAt?.toISOString()).toBe("2024-01-01T00:00:00.000Z");

    // One item changes: only its rows are rewritten.
    await writeItemCredits(server, [entry(item.id, "Villain"), entry(other.id)], new Date("2025-06-01T00:00:00Z"));
    const after = await rowIds();
    expect(after.filter((row) => row.startsWith(`${other.id}@`))).toEqual(before.filter((row) => row.startsWith(`${other.id}@`)));
    expect(after.filter((row) => row.startsWith(`${item.id}@`))).not.toEqual(before.filter((row) => row.startsWith(`${item.id}@`)));
    expect((await creditsOf(item.id))[0].character).toBe("Villain");
  });

  it("does nothing for no items", async () => {
    const { server } = await setup();
    expect(await writeItemCredits(server, [])).toEqual([]);
  });
});

describe("writeSeriesCast", () => {
  it("stores a show's cast once per show, with its key and date", async () => {
    const { server, library } = await setup();
    await writeSeriesCast(server, library.id, [
      {
        showRatingKey: "100",
        seriesKey: "tvdb:1",
        show: { updatedAt: 1_700_000_000, Role: [{ tag: "Alex Example", tagKey: "a", role: "Lead" }], Director: [{ tag: "Dana Director", tagKey: "d" }] },
      },
      { showRatingKey: "200", seriesKey: "tvdb:2", show: {} },
    ]);

    const casts = await prisma.seriesCast.findMany({ orderBy: { showRatingKey: "asc" }, include: { credits: { orderBy: [{ kind: "asc" }, { position: "asc" }] } } });
    expect(casts.map((c) => [c.showRatingKey, c.seriesKey, c.credits.length])).toEqual([["100", "tvdb:1", 2], ["200", "tvdb:2", 0]]);
    expect(casts[0].serverUpdatedAt?.getTime()).toBe(1_700_000_000_000);
    expect(casts[1].serverUpdatedAt).toBeNull();
    expect(casts[0].credits.map((c) => [c.kind, c.character])).toEqual([["ACTOR", "Lead"], ["DIRECTOR", null]]);

    const versions = await loadSeriesCastVersions(library.id);
    expect(versions.get("100")).toBe(1_700_000_000_000);
    expect(versions.has("200")).toBe(true);
    expect(versions.get("200")).toBeNull();
    expect(versions.has("300")).toBe(false);
  });

  it("replaces a show's cast on a second write", async () => {
    const { server, library } = await setup();
    const show = (Role: Array<{ tag: string; tagKey: string }>) => [{ showRatingKey: "100", seriesKey: "tvdb:1", show: { Role } }];
    await writeSeriesCast(server, library.id, show([{ tag: "Alex Example", tagKey: "a" }, { tag: "Sam Sample", tagKey: "b" }]));
    await writeSeriesCast(server, library.id, show([{ tag: "Sam Sample", tagKey: "b" }]));
    expect(await prisma.seriesCast.count()).toBe(1);
    const credits = await prisma.seriesCredit.findMany({ include: { personSource: true } });
    expect(credits.map((c) => c.personSource.key)).toEqual(["plex:b"]);
  });

  it("aligns a stored show's key with the key its episodes carry", async () => {
    const { server, library } = await setup();
    await writeSeriesCast(server, library.id, [{ showRatingKey: "100", seriesKey: "title:show 1", show: {} }]);
    const episode = await createTestMediaItem(library.id, { type: "SERIES", parentTitle: "Show 1", seriesKey: "tvdb:42" });
    await prisma.mediaItem.update({ where: { id: episode.id }, data: { grandparentRatingKey: "100" } });

    expect(await alignSeriesCastKeys(library.id)).toBe(1);
    expect((await prisma.seriesCast.findFirstOrThrow()).seriesKey).toBe("tvdb:42");
    expect(await alignSeriesCastKeys(library.id)).toBe(0);
  });

  it("drops the shows the library no longer lists", async () => {
    const { server, library } = await setup();
    await writeSeriesCast(server, library.id, [
      { showRatingKey: "100", seriesKey: "tvdb:1", show: { Role: [{ tag: "Alex Example", tagKey: "a" }] } },
      { showRatingKey: "200", seriesKey: "tvdb:2", show: { Role: [{ tag: "Sam Sample", tagKey: "b" }] } },
    ]);
    expect(await pruneSeriesCast(library.id, ["100"])).toBe(1);
    expect((await prisma.seriesCast.findMany()).map((c) => c.showRatingKey)).toEqual(["100"]);
    expect(await prisma.seriesCredit.count()).toBe(1);
  });
});

describe("seriesKeyOfShow", () => {
  it("keys a show as its episodes are keyed", () => {
    expect(seriesKeyOfShow({ ratingKey: "1", title: "Show 1", Guid: [{ id: "tmdb://5" }, { id: "tvdb://9" }] })).toBe("tvdb:9");
    expect(seriesKeyOfShow({ ratingKey: "1", title: "Show 1", Guid: [{ id: "tmdb://5" }] })).toBe("tmdb:5");
    expect(seriesKeyOfShow({ ratingKey: "1", title: " Show 1 " })).toBe("title:show 1");
    expect(seriesKeyOfShow({ ratingKey: "1", title: "" })).toBe("show:1");
  });
});

describe("pruneOrphanPeople", () => {
  it("drops the identities no credit names and the people left without one", async () => {
    const { server, library } = await setup();
    const item = await createTestMediaItem(library.id);
    await writeItemCredits(server, [{ mediaItemId: item.id, item: metadata({ Role: [{ tag: "Alex Example", tagKey: "a" }, { tag: "Sam Sample", tagKey: "b" }] }) }]);
    await writeSeriesCast(server, library.id, [{ showRatingKey: "100", seriesKey: "tvdb:1", show: { Role: [{ tag: "Casey Cast", tagKey: "c" }] } }]);
    await writeItemCredits(server, [{ mediaItemId: item.id, item: metadata({ Role: [{ tag: "Alex Example", tagKey: "a" }] }) }]);

    expect(await pruneOrphanPeople()).toEqual({ sources: 1, people: 1 });
    expect((await prisma.personSource.findMany({ orderBy: { key: "asc" } })).map((s) => s.key)).toEqual(["plex:a", "plex:c"]);
    expect(await prisma.person.count()).toBe(2);
    expect(await pruneOrphanPeople()).toEqual({ sources: 0, people: 0 });
  });

  it("prunes more orphans than one batch holds, keeping every credited identity", async () => {
    const { server, library } = await setup();
    const item = await createTestMediaItem(library.id);
    await writeItemCredits(server, [{ mediaItemId: item.id, item: metadata({ Role: [{ tag: "Alex Example", tagKey: "a" }] }) }]);
    const count = PRUNE_BATCH_SIZE + 25;
    await prisma.person.createMany({ data: Array.from({ length: count }, (_, i) => ({ id: `orphan-person-${i}`, name: `Person ${i}` })) });
    await prisma.personSource.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        key: `plex:orphan-${i}`,
        personId: `orphan-person-${i}`,
        name: `Person ${i}`,
        nameKey: `person ${i}`,
      })),
    });

    expect(await pruneOrphanPeople()).toEqual({ sources: count, people: count });
    expect((await prisma.personSource.findMany()).map((s) => s.key)).toEqual(["plex:a"]);
    expect(await prisma.person.count()).toBe(1);
  });

  it("waits for a credit write under way, so it never deletes an identity that write is crediting", async () => {
    const { server, library } = await setup();
    const item = await createTestMediaItem(library.id);
    // An orphan identity, as an item removed by an incremental sync leaves.
    const orphan = await createTestPersonSource("Alex Example", { key: "plex:a" });

    // A writer mid-transaction: it holds the writers' lock and has credited the orphan, uncommitted.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const hasLock = new Promise<void>((resolve) => { locked = resolve; });
    const writer = prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock_shared(hashtext('people-credits'))`);
      await tx.$executeRawUnsafe(
        `INSERT INTO "MediaItemCredit" ("mediaItemId","kind","position","personSourceId") VALUES ($1,'ACTOR',0,$2)`,
        item.id, orphan.id,
      );
      locked();
      await held;
    });
    await hasLock;

    let pruned: { sources: number; people: number } | undefined;
    const prune = pruneOrphanPeople().then((result) => { pruned = result; });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(pruned).toBeUndefined();

    release();
    await writer;
    await prune;
    expect(pruned).toEqual({ sources: 0, people: 0 });
    expect(await prisma.mediaItemCredit.count({ where: { personSourceId: orphan.id } })).toBe(1);
  });

  it("lets two credit writes run side by side", async () => {
    const { server, library } = await setup();
    const a = await createTestMediaItem(library.id);
    const b = await createTestMediaItem(library.id);
    await Promise.all([
      writeItemCredits(server, [{ mediaItemId: a.id, item: metadata({ Role: [{ tag: "Alex Example", tagKey: "a" }] }) }]),
      writeItemCredits(server, [{ mediaItemId: b.id, item: metadata({ Role: [{ tag: "Sam Sample", tagKey: "b" }] }) }]),
    ]);
    expect(await prisma.mediaItemCredit.count()).toBe(2);
  });

  it("removes an item's credits with the item", async () => {
    const { server, library } = await setup();
    const item = await createTestMediaItem(library.id);
    await writeItemCredits(server, [{ mediaItemId: item.id, item: metadata({ Role: [{ tag: "Alex Example", tagKey: "a" }] }) }]);
    await prisma.mediaItem.delete({ where: { id: item.id } });
    expect(await prisma.mediaItemCredit.count()).toBe(0);
    expect(await pruneOrphanPeople()).toEqual({ sources: 1, people: 1 });
  });
});
