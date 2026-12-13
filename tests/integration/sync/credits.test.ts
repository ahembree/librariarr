/**
 * Cast and crew through the syncs end to end: the full sync (a Plex server
 * that needs per-item detail, a Jellyfin server whose listing is whole), each
 * show's own cast, and the incremental sync.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import {
  createTestUser,
  createTestServer,
  createTestLibrary,
  createTestMediaItem,
  createTestPersonSource,
  createTestCredit,
} from "../../setup/test-helpers";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/image-cache/image-cache", () => ({
  invalidateCachedUrls: vi.fn(async () => {}),
  normalizeCacheUrl: (u: string | null) => u ?? "",
}));
vi.mock("@/lib/events/event-bus", () => ({ eventBus: { emit: vi.fn() } }));
vi.mock("@/lib/cache/invalidate", () => ({ invalidateMediaCaches: vi.fn() }));
vi.mock("@/lib/sync/sync-watch-history", () => ({ syncWatchHistory: vi.fn(async () => ({ count: 0 })) }));

type Item = Record<string, unknown> & { ratingKey: string };

const fake = vi.hoisted(() => ({
  plex: true,
  libraries: [] as Array<{ key: string; title: string; type: string }>,
  /** Section key → the items a full sync lists. */
  catalog: {} as Record<string, Array<Record<string, unknown> & { ratingKey: string }>>,
  /** Section key → the shows a full sync lists. */
  shows: {} as Record<string, Array<Record<string, unknown> & { ratingKey: string }>>,
  /** ratingKey → what a per-item fetch returns; a function may throw. */
  metadata: {} as Record<string, unknown>,
  fetched: [] as string[],
  personExternalIds: null as null | ((ids: string[]) => Map<string, { tmdbId?: string; imdbId?: string }>),
}));

vi.mock("@/lib/media-server/factory", async () => {
  const { MediaItemNotFoundError } = await import("@/lib/media-server/client");
  const { PlexClient } = await import("@/lib/plex/client");
  return {
    createMediaServerClient: vi.fn(() => {
      const methods: Record<string, unknown> = {
        bulkListingIncomplete: fake.plex,
        testConnection: async () => ({ ok: true }),
        getLibraries: async () => fake.libraries,
        getLibraryShows: async (section: string) => (fake.shows[section] ?? []).map((s) => structuredClone(s)),
        getLibraryItemsPage: async (section: string, _t: string, offset: number, limit: number) => {
          const all = fake.catalog[section] ?? [];
          return { items: all.slice(offset, offset + limit).map((i) => structuredClone(i)), total: all.length };
        },
        getItemMetadata: async (rk: string) => {
          fake.fetched.push(rk);
          const m = fake.metadata[rk];
          if (typeof m === "function") return (m as () => unknown)();
          if (m) return structuredClone(m);
          throw new MediaItemNotFoundError(rk);
        },
      };
      if (fake.plex) {
        methods.getWatchlistGuids = async () => null;
        return Object.assign(Object.create(PlexClient.prototype), methods);
      }
      methods.getPersonExternalIds = async (ids: string[]) => (fake.personExternalIds ? fake.personExternalIds(ids) : new Map());
      return methods;
    }),
  };
});

import { syncMediaServer } from "@/lib/sync/sync-server";
import { syncMediaServerItems } from "@/lib/sync/sync-incremental";

const prisma = getTestPrisma();

function movie(rk: string, extra: Record<string, unknown> = {}): Item {
  return {
    ratingKey: rk, key: `/library/metadata/${rk}`, type: "movie", title: `Movie ${rk}`, year: 2000,
    librarySectionID: 1, updatedAt: 1_700_000_000, Guid: [{ id: `tmdb://${rk}` }], ...extra,
  };
}

function episode(rk: string, showRk: string, extra: Record<string, unknown> = {}): Item {
  return {
    ratingKey: rk, key: `/library/metadata/${rk}`, type: "episode", title: `Episode ${rk}`,
    grandparentRatingKey: showRk, grandparentTitle: `Show ${showRk}`, parentIndex: 1, index: Number(rk) % 100,
    librarySectionID: 2, updatedAt: 1_700_000_000, ...extra,
  };
}

function show(rk: string, extra: Record<string, unknown> = {}): Item {
  return {
    ratingKey: rk, key: `/library/metadata/${rk}`, type: "show", title: `Show ${rk}`,
    updatedAt: 1_700_000_000, Guid: [{ id: `tvdb://${rk}` }], ...extra,
  };
}

async function makeServer(type: "PLEX" | "JELLYFIN" = "PLEX") {
  fake.plex = type === "PLEX";
  const user = await createTestUser();
  return createTestServer(user.id, { type });
}

async function creditsByTitle() {
  const rows = await prisma.mediaItemCredit.findMany({
    orderBy: [{ kind: "asc" }, { position: "asc" }],
    include: { mediaItem: { select: { title: true } }, personSource: { select: { key: true, name: true } } },
  });
  const out: Record<string, string[]> = {};
  for (const row of rows) {
    (out[row.mediaItem.title] ??= []).push(`${row.kind}:${row.personSource.name}${row.character ? ` as ${row.character}` : ""}`);
  }
  return out;
}

const run = (serverId: string) => syncMediaServer(serverId, undefined, { skipWatchHistory: true });

beforeEach(async () => {
  await cleanDatabase();
  fake.plex = true;
  fake.libraries = [];
  fake.catalog = {};
  fake.shows = {};
  fake.metadata = {};
  fake.fetched = [];
  fake.personExternalIds = null;
});
afterAll(async () => {
  await disconnectTestDb();
});

describe("full sync — movies on Plex", () => {
  it("writes each movie's credits from its detail, not from the listing's partial cast", async () => {
    const server = await makeServer();
    fake.libraries = [{ key: "1", title: "Movies", type: "movie" }];
    // The listing carries the first names only, and no ids.
    fake.catalog["1"] = [movie("1", { Role: [{ tag: "Alex Example" }] })];
    fake.metadata["1"] = movie("1", {
      Role: [
        { tag: "Alex Example", tagKey: "a", role: "Lead", thumb: "https://img.example.com/a.jpg" },
        { tag: "Sam Sample", tagKey: "b", role: "Friend" },
      ],
      Director: [{ tag: "Dana Director", tagKey: "d" }],
      Writer: [{ tag: "Dana Director", tagKey: "d" }, { tag: "Wren Writer", tagKey: "w" }],
    });

    await run(server.id);

    expect(await creditsByTitle()).toEqual({
      "Movie 1": [
        "ACTOR:Alex Example as Lead", "ACTOR:Sam Sample as Friend",
        "DIRECTOR:Dana Director",
        "WRITER:Dana Director", "WRITER:Wren Writer",
      ],
    });
    expect((await prisma.personSource.findMany({ orderBy: { key: "asc" } })).map((s) => s.key)).toEqual(["plex:a", "plex:b", "plex:d", "plex:w"]);
    expect(await prisma.person.count()).toBe(4);
    const item = await prisma.mediaItem.findFirstOrThrow();
    expect(item.creditsSyncedAt).not.toBeNull();
    // The display copy keeps its order: an actor's position is its index there.
    expect(item.roles).toEqual([
      { tag: "Alex Example", role: "Lead", thumb: "https://img.example.com/a.jpg" },
      { tag: "Sam Sample", role: "Friend", thumb: null },
    ]);
  });

  it("does not read an unchanged movie again, unless its credits were never written", async () => {
    const server = await makeServer();
    fake.libraries = [{ key: "1", title: "Movies", type: "movie" }];
    fake.catalog["1"] = [movie("1")];
    fake.metadata["1"] = movie("1", { Role: [{ tag: "Alex Example", tagKey: "a" }] });
    await run(server.id);
    expect(fake.fetched).toEqual(["1"]);

    fake.fetched = [];
    await run(server.id);
    expect(fake.fetched).toEqual([]);

    // A row from before credits existed: same date, no credits yet.
    await prisma.mediaItemCredit.deleteMany();
    await prisma.mediaItem.updateMany({ data: { creditsSyncedAt: null } });
    await run(server.id);
    expect(fake.fetched).toEqual(["1"]);
    expect(await creditsByTitle()).toEqual({ "Movie 1": ["ACTOR:Alex Example"] });
    expect((await prisma.mediaItem.findFirstOrThrow()).creditsSyncedAt).not.toBeNull();
  });

  it("leaves a new movie whose detail could not be read without credits, and reads it next time", async () => {
    const server = await makeServer();
    fake.libraries = [{ key: "1", title: "Movies", type: "movie" }];
    fake.catalog["1"] = [movie("1", { Role: [{ tag: "Alex Example", tagKey: "a" }] })];
    fake.metadata["1"] = () => { throw new Error("timeout"); };
    await run(server.id);

    const stored = await prisma.mediaItem.findFirstOrThrow();
    expect(stored.creditsSyncedAt).toBeNull();
    expect(await prisma.mediaItemCredit.count()).toBe(0);

    fake.metadata["1"] = movie("1", { Role: [{ tag: "Alex Example", tagKey: "a" }, { tag: "Sam Sample", tagKey: "b" }] });
    await run(server.id);
    expect(await creditsByTitle()).toEqual({ "Movie 1": ["ACTOR:Alex Example", "ACTOR:Sam Sample"] });
  });

  it("drops the people no credit names after a movie is recast", async () => {
    const server = await makeServer();
    fake.libraries = [{ key: "1", title: "Movies", type: "movie" }];
    fake.catalog["1"] = [movie("1")];
    fake.metadata["1"] = movie("1", { Role: [{ tag: "Alex Example", tagKey: "a" }, { tag: "Sam Sample", tagKey: "b" }] });
    await run(server.id);
    expect(await prisma.person.count()).toBe(2);

    fake.catalog["1"] = [movie("1", { updatedAt: 1_700_000_500 })];
    fake.metadata["1"] = movie("1", { updatedAt: 1_700_000_500, Role: [{ tag: "Sam Sample", tagKey: "b" }] });
    await run(server.id);
    expect((await prisma.personSource.findMany()).map((s) => s.key)).toEqual(["plex:b"]);
    expect(await prisma.person.count()).toBe(1);
  });

  it("joins a Plex person to the same person already stored from another server", async () => {
    const server = await makeServer();
    const user = await prisma.user.findFirstOrThrow();
    const jellyfin = await createTestServer(user.id, { type: "JELLYFIN", name: "Jellyfin" });
    const jellyfinMovies = await createTestLibrary(jellyfin.id, { type: "MOVIE" });
    fake.libraries = [{ key: "1", title: "Movies", type: "movie" }];
    fake.catalog["1"] = [movie("1")];
    fake.metadata["1"] = movie("1", { Role: [{ tag: "Alex Example", tagKey: "a" }, { tag: "Sam Sample", tagKey: "b" }] });
    await run(server.id);

    // The same film on Jellyfin, crediting the same name; and a namesake in another film.
    const plexCopy = await prisma.mediaItem.findFirstOrThrow();
    const copy = await createTestMediaItem(jellyfinMovies.id, { title: "Movie 1" });
    await prisma.mediaItem.update({ where: { id: copy.id }, data: { dedupKey: plexCopy.dedupKey } });
    const same = await createTestPersonSource("Alex Example", { key: `jf:${jellyfin.id}:p1`, mediaServerId: jellyfin.id });
    await createTestCredit(copy.id, same);
    const other = await createTestMediaItem(jellyfinMovies.id, { title: "Movie 2" });
    await prisma.mediaItem.update({ where: { id: other.id }, data: { dedupKey: "movie:tmdb:999" } });
    const namesake = await createTestPersonSource("Sam Sample", { key: `jf:${jellyfin.id}:p2`, mediaServerId: jellyfin.id });
    await createTestCredit(other.id, namesake);

    // Any later sync settles the links.
    fake.catalog["1"] = [movie("1", { updatedAt: 1_700_000_500 })];
    fake.metadata["1"] = movie("1", { updatedAt: 1_700_000_500, Role: [{ tag: "Alex Example", tagKey: "a" }, { tag: "Sam Sample", tagKey: "b" }] });
    await run(server.id);

    const personOf = async (key: string) => (await prisma.personSource.findUniqueOrThrow({ where: { key } })).personId;
    expect(await personOf("plex:a")).toBe(await personOf(`jf:${jellyfin.id}:p1`));
    expect(await personOf("plex:b")).not.toBe(await personOf(`jf:${jellyfin.id}:p2`));
    expect(await prisma.person.count()).toBe(3);
  });
});

describe("full sync — shows", () => {
  it("stores each Plex show's own cast from its detail, and the episodes' own credits", async () => {
    const server = await makeServer();
    fake.libraries = [{ key: "2", title: "Shows", type: "show" }];
    fake.shows["2"] = [show("100", { Role: [{ tag: "Alex Example" }] })];
    fake.metadata["100"] = show("100", {
      Role: [{ tag: "Alex Example", tagKey: "a", role: "Lead" }, { tag: "Sam Sample", tagKey: "b", role: "Friend" }],
    });
    fake.catalog["2"] = [episode("1001", "100")];
    fake.metadata["1001"] = episode("1001", "100", {
      Role: [{ tag: "Casey Cast", tagKey: "c", role: "Guest" }],
      Director: [{ tag: "Dana Director", tagKey: "d" }],
    });

    await run(server.id);

    const cast = await prisma.seriesCast.findFirstOrThrow({ include: { credits: { orderBy: { position: "asc" }, include: { personSource: true } } } });
    expect(cast.showRatingKey).toBe("100");
    expect(cast.seriesKey).toBe("tvdb:100");
    expect(cast.serverUpdatedAt?.getTime()).toBe(1_700_000_000_000);
    expect(cast.credits.map((c) => `${c.kind}:${c.personSource.name} as ${c.character}`)).toEqual([
      "ACTOR:Alex Example as Lead", "ACTOR:Sam Sample as Friend",
    ]);
    expect((await prisma.mediaItem.findFirstOrThrow()).seriesKey).toBe("tvdb:100");
    expect(await creditsByTitle()).toEqual({ "Episode 1001": ["ACTOR:Casey Cast as Guest", "DIRECTOR:Dana Director"] });
  });

  it("reads a show again only when it changed, keeps the stored cast when a read fails, and drops a removed show", async () => {
    const server = await makeServer();
    fake.libraries = [{ key: "2", title: "Shows", type: "show" }];
    fake.shows["2"] = [show("100"), show("200")];
    fake.metadata["100"] = show("100", { Role: [{ tag: "Alex Example", tagKey: "a" }] });
    fake.metadata["200"] = show("200", { Role: [{ tag: "Sam Sample", tagKey: "b" }] });
    fake.catalog["2"] = [episode("1001", "100"), episode("2001", "200")];
    fake.metadata["1001"] = episode("1001", "100");
    fake.metadata["2001"] = episode("2001", "200");
    await run(server.id);
    expect(await prisma.seriesCast.count()).toBe(2);

    // Nothing changed: no show is read.
    fake.fetched = [];
    await run(server.id);
    expect(fake.fetched).toEqual([]);

    // Show 100 changed but cannot be read; show 200 is gone from the listing.
    fake.shows["2"] = [show("100", { updatedAt: 1_700_000_900 })];
    fake.metadata["100"] = () => { throw new Error("timeout"); };
    fake.catalog["2"] = [episode("1001", "100")];
    fake.fetched = [];
    await run(server.id);
    expect(fake.fetched).toContain("100");
    const casts = await prisma.seriesCast.findMany({ include: { credits: true } });
    expect(casts.map((c) => c.showRatingKey)).toEqual(["100"]);
    expect(casts[0].credits).toHaveLength(1);
    expect(casts[0].serverUpdatedAt?.getTime()).toBe(1_700_000_000_000);

    // Readable again: the new cast replaces the old.
    fake.metadata["100"] = show("100", { Role: [{ tag: "Casey Cast", tagKey: "c" }] });
    await run(server.id);
    const after = await prisma.seriesCast.findFirstOrThrow({ include: { credits: { include: { personSource: true } } } });
    expect(after.credits.map((c) => c.personSource.name)).toEqual(["Casey Cast"]);
    expect(after.serverUpdatedAt?.getTime()).toBe(1_700_000_900_000);
  });

  it("writes a Jellyfin show's cast from the listing, without a read per show", async () => {
    const server = await makeServer("JELLYFIN");
    fake.libraries = [{ key: "2", title: "Shows", type: "show" }];
    fake.shows["2"] = [show("100", { Role: [{ tag: "Alex Example", personId: "p1", role: "Lead" }], Writer: [{ tag: "Wren Writer", personId: "p2" }] })];
    fake.catalog["2"] = [episode("1001", "100", { Role: [{ tag: "Casey Cast", personId: "p3", role: "Guest" }] })];
    fake.personExternalIds = (ids) => new Map(ids.map((id) => [id, { tmdbId: `t-${id}` }]));

    await run(server.id);

    expect(fake.fetched).toEqual([]);
    const cast = await prisma.seriesCast.findFirstOrThrow({ include: { credits: { orderBy: [{ kind: "asc" }, { position: "asc" }], include: { personSource: true } } } });
    expect(cast.credits.map((c) => `${c.kind}:${c.personSource.key}`)).toEqual([
      `ACTOR:jf:${server.id}:p1`, `WRITER:jf:${server.id}:p2`,
    ]);
    expect(await creditsByTitle()).toEqual({ "Episode 1001": ["ACTOR:Casey Cast as Guest"] });
    // Each person's external ids were read once.
    const sources = await prisma.personSource.findMany({ orderBy: { key: "asc" } });
    expect(sources.map((s) => s.tmdbId)).toEqual(["t-p1", "t-p2", "t-p3"]);
    expect(sources.every((s) => s.externalIdsCheckedAt !== null)).toBe(true);
  });
});

describe("incremental sync", () => {
  it("writes a changed movie's credits", async () => {
    const server = await makeServer();
    await createTestLibrary(server.id, { type: "MOVIE", key: "1" });
    fake.metadata["1"] = movie("1", { Role: [{ tag: "Alex Example", tagKey: "a", role: "Lead" }], Director: [{ tag: "Dana Director", tagKey: "d" }] });

    const result = await syncMediaServerItems(server.id, ["1"], []);
    expect(result.status).toBe("done");
    expect(await creditsByTitle()).toEqual({ "Movie 1": ["ACTOR:Alex Example as Lead", "DIRECTOR:Dana Director"] });
    expect((await prisma.mediaItem.findFirstOrThrow()).creditsSyncedAt).not.toBeNull();
  });

  it("stores the show's cast with a changed episode", async () => {
    const server = await makeServer();
    await createTestLibrary(server.id, { type: "SERIES", key: "2" });
    fake.metadata["100"] = show("100", { Role: [{ tag: "Alex Example", tagKey: "a", role: "Lead" }] });
    fake.metadata["1001"] = episode("1001", "100", { Role: [{ tag: "Casey Cast", tagKey: "c", role: "Guest" }] });

    const result = await syncMediaServerItems(server.id, ["1001"], []);
    expect(result.status).toBe("done");
    const cast = await prisma.seriesCast.findFirstOrThrow({ include: { credits: { include: { personSource: true } } } });
    expect(cast.seriesKey).toBe("tvdb:100");
    expect(cast.credits.map((c) => c.personSource.name)).toEqual(["Alex Example"]);
    expect(await creditsByTitle()).toEqual({ "Episode 1001": ["ACTOR:Casey Cast as Guest"] });
  });

  it("removes a deleted movie's credits with it", async () => {
    const server = await makeServer();
    await createTestLibrary(server.id, { type: "MOVIE", key: "1" });
    fake.metadata["1"] = movie("1", { Role: [{ tag: "Alex Example", tagKey: "a" }] });
    await syncMediaServerItems(server.id, ["1"], []);
    delete fake.metadata["1"];

    await syncMediaServerItems(server.id, [], ["1"]);
    expect(await prisma.mediaItem.count()).toBe(0);
    expect(await prisma.mediaItemCredit.count()).toBe(0);
  });
});
