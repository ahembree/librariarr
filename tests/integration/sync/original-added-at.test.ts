/**
 * Preserving the original date added (`src/lib/sync/original-added-at.ts`):
 * the ledger helpers against the real database, then the incremental and full
 * syncs end to end with a fake Plex client.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import {
  createTestUser,
  createTestServer,
  createTestLibrary,
  createTestMediaItem,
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
vi.mock("@/lib/dedup/recompute-canonical", () => ({ recomputeCanonical: vi.fn(async () => {}) }));
vi.mock("@/lib/sync/sync-watch-history", () => ({ syncWatchHistory: vi.fn(async () => ({ count: 0 })) }));

const fake = vi.hoisted(() => ({
  /** Section key → the items a full sync lists. */
  catalog: {} as Record<string, Array<Record<string, unknown> & { ratingKey: string }>>,
  /** ratingKey → what a per-item fetch returns (absent → 404). */
  metadata: {} as Record<string, Record<string, unknown>>,
  setAddedAt: null as unknown as ReturnType<typeof import("vitest")["vi"]["fn"]>,
}));

vi.mock("@/lib/media-server/factory", async () => {
  const { MediaItemNotFoundError } = await import("@/lib/media-server/client");
  const { PlexClient } = await import("@/lib/plex/client");
  return {
    createMediaServerClient: vi.fn(() =>
      Object.assign(Object.create(PlexClient.prototype), {
        testConnection: async () => ({ ok: true }),
        getLibraries: async () => [{ key: "1", title: "Movies", type: "movie" }],
        getLibraryItemsPage: async (section: string, _t: string, offset: number, limit: number) => {
          const all = fake.catalog[section] ?? [];
          return { items: all.slice(offset, offset + limit).map((i) => structuredClone(i)), total: all.length };
        },
        getItemMetadata: async (rk: string) => {
          const m = fake.metadata[rk];
          if (!m) throw new MediaItemNotFoundError(rk);
          return structuredClone(m);
        },
        getWatchlistGuids: async () => null,
        setAddedAt: fake.setAddedAt,
      }),
    ),
  };
});

import {
  ADDED_AT_CARRY_OVER_DAYS,
  clearAddedAtLedger,
  forgetAddedAt,
  loadAddedAtSettings,
  recordAddedAt,
  refreshLibraryAddedAt,
  rememberRemovedItems,
  resolvePreservedAddedAt,
  restoreServerAddedAt,
} from "@/lib/sync/original-added-at";
import { syncMediaServerItems } from "@/lib/sync/sync-incremental";
import { syncMediaServer } from "@/lib/sync/sync-server";
import { isSelfWrite, _resetSelfWritesForTesting } from "@/lib/media-server/realtime/self-writes";
import type { MediaServerClient } from "@/lib/media-server/client";

const prisma = getTestPrisma();
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-06-01T12:00:00.000Z");
const ORIGINAL = new Date("2021-03-04T05:06:07.000Z");
const UPGRADED = new Date("2026-05-30T10:00:00.000Z");
const secs = (d: Date) => Math.floor(d.getTime() / 1000);

function movieMeta(ratingKey: string, addedAt: Date, over: Record<string, unknown> = {}) {
  return {
    ratingKey,
    key: `/library/metadata/${ratingKey}`,
    type: "movie",
    title: "Heat",
    year: 1995,
    librarySectionID: 1,
    Guid: [{ id: "tmdb://949" }],
    addedAt: secs(addedAt),
    updatedAt: secs(addedAt),
    ...over,
  };
}

async function seed(settings: { preserve?: boolean; restore?: boolean } = {}) {
  const user = await createTestUser();
  const server = await createTestServer(user.id);
  const library = await createTestLibrary(server.id, { key: "1", type: "MOVIE" });
  await prisma.appSettings.create({
    data: {
      userId: user.id,
      preserveOriginalAddedAt: settings.preserve ?? false,
      restorePlexAddedAt: settings.restore ?? false,
    },
  });
  return { user, server, library };
}

async function storedItem(libraryId: string, ratingKey: string, addedAt: Date, dedupKey = "movie:tmdb:949") {
  const item = await createTestMediaItem(libraryId, { ratingKey, addedAt, title: "Heat", year: 1995 });
  await prisma.mediaItem.update({ where: { id: item.id }, data: { dedupKey } });
  return item;
}

async function ledger(libraryId: string) {
  return prisma.originalAddedAt.findMany({ where: { libraryId }, orderBy: { dedupKey: "asc" } });
}

beforeEach(async () => {
  await cleanDatabase();
  vi.clearAllMocks();
  _resetSelfWritesForTesting();
  fake.catalog = {};
  fake.metadata = {};
  fake.setAddedAt = vi.fn(async () => {});
});

afterAll(async () => {
  await cleanDatabase();
  await disconnectTestDb();
});

describe("loadAddedAtSettings", () => {
  it("is off when no settings row exists", async () => {
    const user = await createTestUser();
    expect(await loadAddedAtSettings(user.id)).toEqual({ preserve: false, restoreServer: false });
  });

  it("never writes back to the server while preservation is off", async () => {
    const { user } = await seed({ preserve: false, restore: true });
    expect(await loadAddedAtSettings(user.id)).toEqual({ preserve: false, restoreServer: false });
  });

  it("reads both switches", async () => {
    const { user } = await seed({ preserve: true, restore: true });
    expect(await loadAddedAtSettings(user.id)).toEqual({ preserve: true, restoreServer: true });
  });
});

describe("resolvePreservedAddedAt", () => {
  it("takes the earliest date of any row of the library with the same key", async () => {
    const { library } = await seed();
    await storedItem(library.id, "old", ORIGINAL);

    const [resolved] = await resolvePreservedAddedAt(library.id, [{ dedupKey: "movie:tmdb:949", addedAt: UPGRADED }], NOW);
    expect(resolved).toEqual(ORIGINAL);
  });

  it("takes a ledger date seen within the carry-over window, never one past it", async () => {
    const { library } = await seed();
    await prisma.originalAddedAt.createMany({
      data: [
        { libraryId: library.id, dedupKey: "movie:tmdb:1", addedAt: ORIGINAL, lastSeenAt: new Date(NOW.getTime() - DAY) },
        {
          libraryId: library.id,
          dedupKey: "movie:tmdb:2",
          addedAt: ORIGINAL,
          lastSeenAt: new Date(NOW.getTime() - (ADDED_AT_CARRY_OVER_DAYS + 1) * DAY),
        },
      ],
    });

    const resolved = await resolvePreservedAddedAt(
      library.id,
      [
        { dedupKey: "movie:tmdb:1", addedAt: UPGRADED },
        { dedupKey: "movie:tmdb:2", addedAt: UPGRADED },
        { dedupKey: null, addedAt: UPGRADED },
        { dedupKey: "movie:tmdb:3", addedAt: null },
      ],
      NOW,
    );
    expect(resolved).toEqual([ORIGINAL, UPGRADED, UPGRADED, null]);
  });

  it("keeps an incoming date that is already the earliest", async () => {
    const { library } = await seed();
    await storedItem(library.id, "old", UPGRADED);
    const [resolved] = await resolvePreservedAddedAt(library.id, [{ dedupKey: "movie:tmdb:949", addedAt: ORIGINAL }], NOW);
    expect(resolved).toEqual(ORIGINAL);
  });

  it("does not look at another library", async () => {
    const { server, library } = await seed();
    const other = await createTestLibrary(server.id, { key: "9", type: "MOVIE" });
    await storedItem(other.id, "elsewhere", ORIGINAL);
    const [resolved] = await resolvePreservedAddedAt(library.id, [{ dedupKey: "movie:tmdb:949", addedAt: UPGRADED }], NOW);
    expect(resolved).toEqual(UPGRADED);
  });
});

describe("the ledger", () => {
  it("records the earliest date per key and stamps it seen", async () => {
    const { library } = await seed();
    await recordAddedAt(
      library.id,
      [
        { dedupKey: "movie:tmdb:1", addedAt: UPGRADED },
        { dedupKey: "movie:tmdb:1", addedAt: ORIGINAL },
        { dedupKey: null, addedAt: ORIGINAL },
        { dedupKey: "movie:tmdb:2", addedAt: null },
      ],
      NOW,
    );
    const rows = await ledger(library.id);
    expect(rows.map((r) => [r.dedupKey, r.addedAt, r.lastSeenAt])).toEqual([["movie:tmdb:1", ORIGINAL, NOW]]);

    // Within the window a later date never replaces it.
    await recordAddedAt(library.id, [{ dedupKey: "movie:tmdb:1", addedAt: UPGRADED }], NOW);
    expect((await ledger(library.id))[0].addedAt).toEqual(ORIGINAL);
  });

  it("replaces a date whose item was last seen before the window", async () => {
    const { library } = await seed();
    await prisma.originalAddedAt.create({
      data: { libraryId: library.id, dedupKey: "movie:tmdb:1", addedAt: ORIGINAL, lastSeenAt: new Date(NOW.getTime() - 30 * DAY) },
    });
    await recordAddedAt(library.id, [{ dedupKey: "movie:tmdb:1", addedAt: UPGRADED }], NOW);
    const [row] = await ledger(library.id);
    expect(row.addedAt).toEqual(UPGRADED);
    expect(row.lastSeenAt).toEqual(NOW);
  });

  it("refreshLibraryAddedAt seeds every present item and prunes absent ones past the window", async () => {
    const { library } = await seed();
    await storedItem(library.id, "a", ORIGINAL, "movie:tmdb:1");
    await storedItem(library.id, "b", UPGRADED, "movie:tmdb:1");
    await storedItem(library.id, "c", UPGRADED, "movie:tmdb:2");
    await prisma.originalAddedAt.createMany({
      data: [
        // Gone recently: kept for a replacement.
        { libraryId: library.id, dedupKey: "movie:tmdb:3", addedAt: ORIGINAL, lastSeenAt: new Date(NOW.getTime() - DAY) },
        // Gone long ago: pruned.
        { libraryId: library.id, dedupKey: "movie:tmdb:4", addedAt: ORIGINAL, lastSeenAt: new Date(NOW.getTime() - 30 * DAY) },
      ],
    });

    await refreshLibraryAddedAt(library.id, NOW);

    const rows = await ledger(library.id);
    expect(rows.map((r) => [r.dedupKey, r.addedAt.toISOString()])).toEqual([
      ["movie:tmdb:1", ORIGINAL.toISOString()],
      ["movie:tmdb:2", UPGRADED.toISOString()],
      ["movie:tmdb:3", ORIGINAL.toISOString()],
    ]);
    expect(rows.filter((r) => r.dedupKey !== "movie:tmdb:3").every((r) => r.lastSeenAt.getTime() === NOW.getTime())).toBe(true);
  });

  it("rememberRemovedItems records rows about to be deleted", async () => {
    const { library } = await seed();
    const item = await storedItem(library.id, "a", ORIGINAL);
    await rememberRemovedItems([item.id], NOW);
    expect((await ledger(library.id)).map((r) => [r.dedupKey, r.addedAt])).toEqual([["movie:tmdb:949", ORIGINAL]]);
  });

  it("forgetAddedAt drops only the named entries, and clearAddedAtLedger drops all", async () => {
    const { library } = await seed();
    await recordAddedAt(
      library.id,
      [
        { dedupKey: "movie:tmdb:1", addedAt: ORIGINAL },
        { dedupKey: "movie:tmdb:2", addedAt: ORIGINAL },
      ],
      NOW,
    );
    await forgetAddedAt([
      { libraryId: library.id, dedupKey: "movie:tmdb:1" },
      { libraryId: library.id, dedupKey: null },
    ]);
    expect((await ledger(library.id)).map((r) => r.dedupKey)).toEqual(["movie:tmdb:2"]);
    await forgetAddedAt([]);

    await clearAddedAtLedger();
    expect(await ledger(library.id)).toEqual([]);
  });
});

describe("restoreServerAddedAt", () => {
  const corrections = [
    { ratingKey: "m1", addedAt: ORIGINAL },
    { ratingKey: "m2", addedAt: ORIGINAL },
  ];

  it("writes each date, marks the writes as the app's own and counts them", async () => {
    const { server, library } = await seed();
    const setAddedAt = vi.fn(async () => {});
    const result = await restoreServerAddedAt(
      { setAddedAt } as unknown as MediaServerClient,
      server,
      { id: library.id, key: "1", type: "MOVIE" },
      corrections,
    );
    expect(result).toEqual({ restored: 2, failed: 0 });
    expect(setAddedAt).toHaveBeenCalledWith("1", "m1", "MOVIE", ORIGINAL);
    expect(setAddedAt).toHaveBeenCalledWith("1", "m2", "MOVIE", ORIGINAL);
    expect(isSelfWrite(server.id, "m1")).toBe(true);
  });

  it("clears a failed item's server timestamp so the next full sync retries it", async () => {
    const { server, library } = await seed();
    const failed = await createTestMediaItem(library.id, { ratingKey: "m2" });
    await prisma.mediaItem.update({ where: { id: failed.id }, data: { serverUpdatedAt: UPGRADED } });
    const ok = await createTestMediaItem(library.id, { ratingKey: "m1" });
    await prisma.mediaItem.update({ where: { id: ok.id }, data: { serverUpdatedAt: UPGRADED } });

    const setAddedAt = vi.fn(async (_s: string, rk: string) => {
      if (rk === "m2") throw new Error("503");
    });
    const result = await restoreServerAddedAt(
      { setAddedAt } as unknown as MediaServerClient,
      server,
      { id: library.id, key: "1", type: "MOVIE" },
      corrections,
    );

    expect(result).toEqual({ restored: 1, failed: 1 });
    expect((await prisma.mediaItem.findUniqueOrThrow({ where: { id: failed.id } })).serverUpdatedAt).toBeNull();
    expect((await prisma.mediaItem.findUniqueOrThrow({ where: { id: ok.id } })).serverUpdatedAt).toEqual(UPGRADED);
  });

  it("does nothing for a client that cannot set the date, or without corrections", async () => {
    const { server, library } = await seed();
    const lib = { id: library.id, key: "1", type: "MOVIE" as const };
    expect(await restoreServerAddedAt({} as MediaServerClient, server, lib, corrections)).toEqual({ restored: 0, failed: 0 });
    const setAddedAt = vi.fn();
    expect(await restoreServerAddedAt({ setAddedAt } as unknown as MediaServerClient, server, lib, [])).toEqual({ restored: 0, failed: 0 });
    expect(setAddedAt).not.toHaveBeenCalled();
    expect(isSelfWrite(server.id, "m1")).toBe(false);
  });
});

describe("the incremental sync", () => {
  it("writes the server's date as before when preservation is off", async () => {
    const { server, library } = await seed({ preserve: false });
    await storedItem(library.id, "m1", ORIGINAL);
    fake.metadata.m1 = movieMeta("m1", UPGRADED);

    await syncMediaServerItems(server.id, ["m1"], []);

    expect((await prisma.mediaItem.findFirstOrThrow({ where: { ratingKey: "m1" } })).addedAt).toEqual(UPGRADED);
    expect(await ledger(library.id)).toEqual([]);
    expect(fake.setAddedAt).not.toHaveBeenCalled();
  });

  it("keeps the original date of a replaced file and leaves Plex alone unless asked", async () => {
    const { server, library } = await seed({ preserve: true, restore: false });
    await storedItem(library.id, "m1", ORIGINAL);
    fake.metadata.m1 = movieMeta("m1", UPGRADED);

    await syncMediaServerItems(server.id, ["m1"], []);

    expect((await prisma.mediaItem.findFirstOrThrow({ where: { ratingKey: "m1" } })).addedAt).toEqual(ORIGINAL);
    expect((await ledger(library.id)).map((r) => r.addedAt)).toEqual([ORIGINAL]);
    expect(fake.setAddedAt).not.toHaveBeenCalled();
  });

  it("writes the original date back to Plex when restoring is on", async () => {
    const { server, library } = await seed({ preserve: true, restore: true });
    await storedItem(library.id, "m1", ORIGINAL);
    fake.metadata.m1 = movieMeta("m1", UPGRADED);

    await syncMediaServerItems(server.id, ["m1"], []);

    expect(fake.setAddedAt).toHaveBeenCalledTimes(1);
    expect(fake.setAddedAt).toHaveBeenCalledWith("1", "m1", "MOVIE", ORIGINAL);
  });

  it("takes an earlier date the server reports, with nothing to write back", async () => {
    const { server, library } = await seed({ preserve: true, restore: true });
    await storedItem(library.id, "m1", UPGRADED);
    fake.metadata.m1 = movieMeta("m1", ORIGINAL);

    await syncMediaServerItems(server.id, ["m1"], []);

    expect((await prisma.mediaItem.findFirstOrThrow({ where: { ratingKey: "m1" } })).addedAt).toEqual(ORIGINAL);
    expect(fake.setAddedAt).not.toHaveBeenCalled();
  });

  it("gives a replacement under a new rating key the date of the item removed before it", async () => {
    const { server, library } = await seed({ preserve: true, restore: true });
    await storedItem(library.id, "old", ORIGINAL);

    // The server drops the old item first…
    await syncMediaServerItems(server.id, [], ["old"]);
    expect(await prisma.mediaItem.count()).toBe(0);
    expect((await ledger(library.id)).map((r) => r.addedAt)).toEqual([ORIGINAL]);

    // …then reports the upgraded file as a new item.
    fake.metadata.new = movieMeta("new", UPGRADED);
    await syncMediaServerItems(server.id, ["new"], []);

    expect((await prisma.mediaItem.findFirstOrThrow({ where: { ratingKey: "new" } })).addedAt).toEqual(ORIGINAL);
    expect(fake.setAddedAt).toHaveBeenCalledWith("1", "new", "MOVIE", ORIGINAL);
  });

  it("does not record removed items while preservation is off", async () => {
    const { server, library } = await seed({ preserve: false });
    await storedItem(library.id, "old", ORIGINAL);
    await syncMediaServerItems(server.id, [], ["old"]);
    expect(await ledger(library.id)).toEqual([]);
  });
});

describe("the full sync", () => {
  it("gives a new rating key the date of the old one it replaces, and records the library", async () => {
    const { server, library } = await seed({ preserve: true, restore: true });
    await storedItem(library.id, "old", ORIGINAL);
    const other = await storedItem(library.id, "other", ORIGINAL, "movie:tmdb:1");
    await prisma.mediaItem.update({ where: { id: other.id }, data: { serverUpdatedAt: new Date(secs(ORIGINAL) * 1000) } });

    fake.catalog["1"] = [
      movieMeta("new", UPGRADED),
      movieMeta("other", ORIGINAL, { title: "Ronin", year: 1998, Guid: [{ id: "tmdb://1" }] }),
    ];
    fake.metadata.new = fake.catalog["1"][0];
    fake.metadata.other = fake.catalog["1"][1];

    await syncMediaServer(server.id, undefined, { skipWatchHistory: true });

    const items = await prisma.mediaItem.findMany({ orderBy: { ratingKey: "asc" } });
    // The old row was confirmed gone and purged; the new one kept its date.
    expect(items.map((i) => [i.ratingKey, i.addedAt])).toEqual([
      ["new", ORIGINAL],
      ["other", ORIGINAL],
    ]);
    expect(fake.setAddedAt).toHaveBeenCalledTimes(1);
    expect(fake.setAddedAt).toHaveBeenCalledWith("1", "new", "MOVIE", ORIGINAL);
    // Every present item is in the ledger, the unchanged one included.
    expect((await ledger(library.id)).map((r) => [r.dedupKey, r.addedAt])).toEqual([
      ["movie:tmdb:1", ORIGINAL],
      ["movie:tmdb:949", ORIGINAL],
    ]);
  });

  it("changes nothing about the date while preservation is off", async () => {
    const { server, library } = await seed({ preserve: false });
    await storedItem(library.id, "old", ORIGINAL);
    fake.catalog["1"] = [movieMeta("new", UPGRADED)];
    fake.metadata.new = fake.catalog["1"][0];

    await syncMediaServer(server.id, undefined, { skipWatchHistory: true });

    const items = await prisma.mediaItem.findMany();
    expect(items.map((i) => [i.ratingKey, i.addedAt])).toEqual([["new", UPGRADED]]);
    expect(await ledger(library.id)).toEqual([]);
    expect(fake.setAddedAt).not.toHaveBeenCalled();
  });
});
