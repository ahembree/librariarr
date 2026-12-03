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
  isPreservableKey,
  loadAddedAtSettings,
  newRestoreState,
  preservableKeySql,
  recordAddedAt,
  reconcileListedAddedAt,
  refreshLibraryAddedAt,
  rememberRemovedItems,
  resolvePreservedAddedAt,
  restoreServerAddedAt,
  transferAddedAtFromRemoved,
} from "@/lib/sync/original-added-at";
import { syncMediaServerItems } from "@/lib/sync/sync-incremental";
import { syncMediaServer } from "@/lib/sync/sync-server";
import { isSelfWrite, _resetSelfWritesForTesting } from "@/lib/media-server/realtime/self-writes";
import type { MediaServerClient } from "@/lib/media-server/client";

const prisma = getTestPrisma();
const DAY = 24 * 60 * 60 * 1000;
// Whole seconds, as Plex stores them. The syncs read the real clock, so the
// recent dates are relative to it.
const wholeSeconds = (ms: number) => new Date(Math.floor(ms / 1000) * 1000);
const NOW = wholeSeconds(Date.now());
const ORIGINAL = new Date("2021-03-04T05:06:07.000Z");
const EDITION = new Date("2023-08-09T10:11:12.000Z");
const UPGRADED = wholeSeconds(Date.now() - 2 * DAY);
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);
const secs = (d: Date) => Math.floor(d.getTime() / 1000);
const KEY = "movie:tmdb:949";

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

async function storedItem(
  libraryId: string,
  ratingKey: string,
  addedAt: Date,
  over: { dedupKey?: string; serverUpdatedAt?: Date; updatedAt?: Date } = {},
) {
  const item = await createTestMediaItem(libraryId, { ratingKey, addedAt, title: "Heat", year: 1995 });
  await prisma.mediaItem.update({
    where: { id: item.id },
    data: { dedupKey: over.dedupKey ?? KEY, serverUpdatedAt: over.serverUpdatedAt, updatedAt: over.updatedAt },
  });
  return item;
}

async function ledger(libraryId: string) {
  return prisma.originalAddedAt.findMany({ where: { libraryId }, orderBy: { dedupKey: "asc" } });
}

async function addedAtOf(ratingKey: string) {
  return (await prisma.mediaItem.findFirstOrThrow({ where: { ratingKey } })).addedAt;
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
  it("keeps the earlier stored date of the same rating key", async () => {
    const { library } = await seed();
    await storedItem(library.id, "m1", ORIGINAL);
    const [resolved] = await resolvePreservedAddedAt(library.id, [{ ratingKey: "m1", dedupKey: KEY, addedAt: UPGRADED }], NOW);
    expect(resolved).toEqual(ORIGINAL);
  });

  it("never lends a ledger date to two items of one key in the same batch", async () => {
    const { library } = await seed();
    await recordAddedAt(library.id, [{ dedupKey: KEY, addedAt: ORIGINAL }], NOW);
    const resolved = await resolvePreservedAddedAt(
      library.id,
      [
        { ratingKey: "theatrical", dedupKey: KEY, addedAt: EDITION },
        { ratingKey: "extended", dedupKey: KEY, addedAt: UPGRADED },
      ],
      NOW,
    );
    expect(resolved).toEqual([EDITION, UPGRADED]);
  });

  it("never lends a date between two items present at once (an edition)", async () => {
    const { library } = await seed();
    await storedItem(library.id, "theatrical", ORIGINAL);
    await recordAddedAt(library.id, [{ dedupKey: KEY, addedAt: ORIGINAL }], NOW);

    const [resolved] = await resolvePreservedAddedAt(library.id, [{ ratingKey: "extended", dedupKey: KEY, addedAt: UPGRADED }], NOW);
    expect(resolved).toEqual(UPGRADED);
  });

  it("takes a ledger date seen within the window when no item holds the key, never one past it", async () => {
    const { library } = await seed();
    await prisma.originalAddedAt.createMany({
      data: [
        { libraryId: library.id, dedupKey: "movie:tmdb:1", addedAt: ORIGINAL, lastSeenAt: daysAgo(1) },
        { libraryId: library.id, dedupKey: "movie:tmdb:2", addedAt: ORIGINAL, lastSeenAt: daysAgo(ADDED_AT_CARRY_OVER_DAYS + 1) },
        { libraryId: library.id, dedupKey: "series:tvdb:5:s0e0", addedAt: ORIGINAL, lastSeenAt: daysAgo(1) },
      ],
    });

    const resolved = await resolvePreservedAddedAt(
      library.id,
      [
        { ratingKey: "a", dedupKey: "movie:tmdb:1", addedAt: UPGRADED },
        { ratingKey: "b", dedupKey: "movie:tmdb:2", addedAt: UPGRADED },
        { ratingKey: "c", dedupKey: null, addedAt: UPGRADED },
        { ratingKey: "d", dedupKey: "movie:tmdb:3", addedAt: null },
        // An unnumbered episode shares its key with every other one.
        { ratingKey: "e", dedupKey: "series:tvdb:5:s0e0", addedAt: UPGRADED },
      ],
      NOW,
    );
    expect(resolved).toEqual([ORIGINAL, UPGRADED, UPGRADED, null, UPGRADED]);
  });

  it("ignores every date from before a tombstone", async () => {
    const { library } = await seed();
    await storedItem(library.id, "m1", ORIGINAL);
    await prisma.originalAddedAt.create({
      data: { libraryId: library.id, dedupKey: KEY, addedAt: daysAgo(3), lastSeenAt: daysAgo(3), forgottenAt: daysAgo(3) },
    });

    // The same rating key with a new file: the deleted copy's date is gone.
    const [sameKey] = await resolvePreservedAddedAt(library.id, [{ ratingKey: "m1", dedupKey: KEY, addedAt: UPGRADED }], NOW);
    expect(sameKey).toEqual(UPGRADED);

    // A new rating key: the tombstone's placeholder is not a date.
    await prisma.mediaItem.deleteMany();
    const [newKey] = await resolvePreservedAddedAt(library.id, [{ ratingKey: "m2", dedupKey: KEY, addedAt: UPGRADED }], NOW);
    expect(newKey).toEqual(UPGRADED);
  });

  it("keeps an incoming date that is already the earliest", async () => {
    const { library } = await seed();
    await storedItem(library.id, "m1", UPGRADED);
    const [resolved] = await resolvePreservedAddedAt(library.id, [{ ratingKey: "m1", dedupKey: KEY, addedAt: ORIGINAL }], NOW);
    expect(resolved).toEqual(ORIGINAL);
  });
});

describe("the ledger", () => {
  it("records the earliest date per key, stamps it seen and skips shared keys", async () => {
    const { library } = await seed();
    await recordAddedAt(
      library.id,
      [
        { dedupKey: "movie:tmdb:1", addedAt: UPGRADED },
        { dedupKey: "movie:tmdb:1", addedAt: ORIGINAL },
        { dedupKey: null, addedAt: ORIGINAL },
        { dedupKey: "movie:tmdb:2", addedAt: null },
        { dedupKey: "series:tvdb:5:s0e0", addedAt: ORIGINAL },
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
      data: { libraryId: library.id, dedupKey: KEY, addedAt: ORIGINAL, lastSeenAt: daysAgo(30) },
    });
    await recordAddedAt(library.id, [{ dedupKey: KEY, addedAt: UPGRADED }], NOW);
    const [row] = await ledger(library.id);
    expect(row.addedAt).toEqual(UPGRADED);
    expect(row.lastSeenAt).toEqual(NOW);
  });

  it("keeps a tombstone against the deleted copy and takes the first date after it", async () => {
    const { library } = await seed();
    const forgottenAt = daysAgo(3);
    await prisma.originalAddedAt.create({
      data: { libraryId: library.id, dedupKey: KEY, addedAt: forgottenAt, lastSeenAt: forgottenAt, forgottenAt },
    });

    // The deleted copy, still listed: ignored, and not stamped seen.
    await recordAddedAt(library.id, [{ dedupKey: KEY, addedAt: ORIGINAL }], NOW);
    let [row] = await ledger(library.id);
    expect([row.addedAt, row.lastSeenAt, row.forgottenAt]).toEqual([forgottenAt, forgottenAt, forgottenAt]);

    // Added again after the deletion: that date replaces the placeholder.
    await recordAddedAt(library.id, [{ dedupKey: KEY, addedAt: UPGRADED }], NOW);
    [row] = await ledger(library.id);
    expect([row.addedAt, row.lastSeenAt]).toEqual([UPGRADED, NOW]);
  });

  it("refreshLibraryAddedAt stamps what this sync saw now and the rest when a sync last touched it", async () => {
    const { library } = await seed();
    const syncStart = daysAgo(0.01);
    await storedItem(library.id, "a", ORIGINAL, { dedupKey: "movie:tmdb:1", updatedAt: NOW });
    await storedItem(library.id, "b", UPGRADED, { dedupKey: "movie:tmdb:1", updatedAt: NOW });
    // Left the server ten days ago; about to be purged.
    await storedItem(library.id, "c", UPGRADED, { dedupKey: "movie:tmdb:2", updatedAt: daysAgo(10) });
    await prisma.originalAddedAt.createMany({
      data: [
        // Gone recently: kept for a replacement.
        { libraryId: library.id, dedupKey: "movie:tmdb:3", addedAt: ORIGINAL, lastSeenAt: daysAgo(1) },
        // Gone long ago: pruned.
        { libraryId: library.id, dedupKey: "movie:tmdb:4", addedAt: ORIGINAL, lastSeenAt: daysAgo(30) },
      ],
    });

    await refreshLibraryAddedAt(library.id, NOW, syncStart);

    const rows = await ledger(library.id);
    expect(rows.map((r) => [r.dedupKey, r.addedAt, r.lastSeenAt])).toEqual([
      ["movie:tmdb:1", ORIGINAL, NOW],
      // Still present, so kept; but seen ten days ago, so past the window.
      ["movie:tmdb:2", UPGRADED, daysAgo(10)],
      ["movie:tmdb:3", ORIGINAL, daysAgo(1)],
    ]);
  });

  it("rememberRemovedItems records rows about to be deleted", async () => {
    const { library } = await seed();
    const item = await storedItem(library.id, "a", ORIGINAL);
    await rememberRemovedItems([item.id], NOW);
    expect((await ledger(library.id)).map((r) => [r.dedupKey, r.addedAt])).toEqual([[KEY, ORIGINAL]]);
  });

  it("forgetAddedAt tombstones keys while preservation is on, and does nothing while it is off", async () => {
    const { user, library } = await seed({ preserve: true });
    await recordAddedAt(library.id, [{ dedupKey: "movie:tmdb:1", addedAt: ORIGINAL }], daysAgo(1));

    await forgetAddedAt(
      [
        { libraryId: library.id, dedupKey: "movie:tmdb:1" },
        { libraryId: library.id, dedupKey: "movie:tmdb:2" },
        { libraryId: library.id, dedupKey: "movie:tmdb:2" },
        { libraryId: library.id, dedupKey: null },
        { libraryId: "gone-library", dedupKey: "movie:tmdb:3" },
      ],
      [],
      NOW,
    );
    expect((await ledger(library.id)).map((r) => [r.dedupKey, r.addedAt, r.forgottenAt])).toEqual([
      ["movie:tmdb:1", NOW, NOW],
      ["movie:tmdb:2", NOW, NOW],
    ]);

    await clearAddedAtLedger();
    await prisma.appSettings.update({ where: { userId: user.id }, data: { preserveOriginalAddedAt: false } });
    await forgetAddedAt([{ libraryId: library.id, dedupKey: "movie:tmdb:1" }], [], NOW);
    expect(await ledger(library.id)).toEqual([]);
  });

  it("forgetAddedAt leaves a key another item still holds, keeping that item's own date", async () => {
    const { server, library } = await seed({ preserve: true, restore: true });
    const deleted = await storedItem(library.id, "4k", EDITION);
    await storedItem(library.id, "1080p", ORIGINAL);
    await recordAddedAt(library.id, [{ dedupKey: KEY, addedAt: ORIGINAL }], daysAgo(1));

    await forgetAddedAt([{ libraryId: library.id, dedupKey: KEY }], [deleted.id], NOW);
    expect((await ledger(library.id))[0].forgottenAt).toBeNull();

    // The edition left alone is upgraded later: it keeps its own date.
    await prisma.mediaItem.delete({ where: { id: deleted.id } });
    fake.metadata["1080p"] = movieMeta("1080p", UPGRADED);
    await syncMediaServerItems(server.id, ["1080p"], []);
    expect(await addedAtOf("1080p")).toEqual(ORIGINAL);

    // With no other holder, the key is tombstoned.
    const only = await storedItem(library.id, "solo", ORIGINAL, { dedupKey: "movie:tmdb:7" });
    await forgetAddedAt([{ libraryId: library.id, dedupKey: "movie:tmdb:7" }], [only.id], NOW);
    expect((await ledger(library.id)).find((r) => r.dedupKey === "movie:tmdb:7")?.forgottenAt).toEqual(NOW);
  });

  it("isPreservableKey and its SQL twin agree", async () => {
    await seed();
    const keys = [
      "movie:tmdb:949",
      "movie:imdb:tt1",
      "movie:title:heat:1995",
      "movie:title:heat:",
      "title:x:",
      "series:tvdb:5:s1e2",
      "series:tvdb:5:s0e5",
      "series:tvdb:5:s0e0",
      "series:lost:s3e0",
      "track:artist:album:intro",
      "track:unknown:album:intro",
      "track:artist:unknown:intro",
      "music:artist:intro",
    ];
    const rows = await prisma.$queryRawUnsafe<Array<{ k: string; ok: boolean }>>(
      `SELECT k, ${preservableKeySql("k")} AS ok FROM unnest($1::text[]) AS k`,
      keys,
    );
    const sql = Object.fromEntries(rows.map((r) => [r.k, r.ok]));
    expect(Object.fromEntries(keys.map((k) => [k, isPreservableKey(k)]))).toEqual(sql);
    expect(keys.filter(isPreservableKey)).toEqual([
      "movie:tmdb:949",
      "movie:imdb:tt1",
      "movie:title:heat:1995",
      "series:tvdb:5:s1e2",
      "series:tvdb:5:s0e5",
      "track:artist:album:intro",
    ]);
  });
});

describe("transferAddedAtFromRemoved", () => {
  it("gives the one recent item left with the key the removed item's date", async () => {
    const { library } = await seed();
    const old = await storedItem(library.id, "old", ORIGINAL);
    await storedItem(library.id, "new", UPGRADED);

    const changed = await transferAddedAtFromRemoved([old.id], NOW);

    expect(changed).toEqual([{ libraryId: library.id, ratingKey: "new", addedAt: ORIGINAL }]);
    expect(await addedAtOf("new")).toEqual(ORIGINAL);
  });

  it("leaves alone two items left with the key, an item added long ago, and a tombstoned key", async () => {
    const { library } = await seed();
    const twoLeft = await storedItem(library.id, "x0", ORIGINAL, { dedupKey: "movie:tmdb:1" });
    await storedItem(library.id, "x1", UPGRADED, { dedupKey: "movie:tmdb:1" });
    await storedItem(library.id, "x2", UPGRADED, { dedupKey: "movie:tmdb:1" });
    const edition = await storedItem(library.id, "y0", ORIGINAL, { dedupKey: "movie:tmdb:2" });
    await storedItem(library.id, "y1", EDITION, { dedupKey: "movie:tmdb:2" });
    const deleted = await storedItem(library.id, "z0", ORIGINAL, { dedupKey: "movie:tmdb:3" });
    await storedItem(library.id, "z1", UPGRADED, { dedupKey: "movie:tmdb:3" });
    await prisma.originalAddedAt.create({
      data: { libraryId: library.id, dedupKey: "movie:tmdb:3", addedAt: daysAgo(3), lastSeenAt: daysAgo(3), forgottenAt: daysAgo(3) },
    });

    expect(await transferAddedAtFromRemoved([twoLeft.id, edition.id, deleted.id], NOW)).toEqual([]);
    expect(await addedAtOf("y1")).toEqual(EDITION);
    expect(await addedAtOf("z1")).toEqual(UPGRADED);
  });
});

describe("reconcileListedAddedAt", () => {
  const listed = [
    { ratingKey: "later", addedAt: secs(UPGRADED) },
    { ratingKey: "earlier", addedAt: secs(ORIGINAL) },
    { ratingKey: "same", addedAt: secs(ORIGINAL) },
    { ratingKey: "unknown", addedAt: undefined },
  ];

  async function seedRows(libraryId: string) {
    await storedItem(libraryId, "later", ORIGINAL);
    await storedItem(libraryId, "earlier", UPGRADED);
    await storedItem(libraryId, "same", ORIGINAL);
    await storedItem(libraryId, "unknown", ORIGINAL);
    const rows = await prisma.mediaItem.findMany({ select: { ratingKey: true, addedAt: true } });
    return new Map(rows.map((r) => [r.ratingKey, r.addedAt]));
  }

  it("with preservation on, lowers a later stored date and reports a server reset", async () => {
    const { library } = await seed();
    const stored = await seedRows(library.id);

    const corrections = await reconcileListedAddedAt(library.id, listed, stored, { preserve: true, restoreServer: true });

    expect(corrections).toEqual([{ ratingKey: "later", addedAt: ORIGINAL }]);
    expect(await addedAtOf("later")).toEqual(ORIGINAL);
    expect(await addedAtOf("earlier")).toEqual(ORIGINAL);
    expect(await reconcileListedAddedAt(library.id, listed, stored, { preserve: true, restoreServer: false })).toEqual([]);
  });

  it("with preservation off, puts the server's date back", async () => {
    const { library } = await seed();
    const stored = await seedRows(library.id);

    const corrections = await reconcileListedAddedAt(library.id, listed, stored, { preserve: false, restoreServer: false });

    expect(corrections).toEqual([]);
    expect(await addedAtOf("later")).toEqual(UPGRADED);
    expect(await addedAtOf("earlier")).toEqual(ORIGINAL);
    expect(await addedAtOf("unknown")).toEqual(ORIGINAL);
  });
});

describe("restoreServerAddedAt", () => {
  const corrections = [
    { ratingKey: "m1", addedAt: ORIGINAL },
    { ratingKey: "m2", addedAt: ORIGINAL },
  ];
  const lib = { key: "1", type: "MOVIE" as const };

  it("writes each date, marks the writes as the app's own and counts them", async () => {
    const { server } = await seed();
    const setAddedAt = vi.fn(async () => {});
    const result = await restoreServerAddedAt({ setAddedAt } as unknown as MediaServerClient, server, lib, corrections, newRestoreState());
    expect(result).toEqual({ restored: 2, failed: 0, skipped: 0 });
    expect(setAddedAt).toHaveBeenCalledWith("1", "m1", "MOVIE", ORIGINAL);
    expect(setAddedAt).toHaveBeenCalledWith("1", "m2", "MOVIE", ORIGINAL);
    expect(isSelfWrite(server.id, "m1")).toBe(true);
  });

  it("keeps going after a transient failure", async () => {
    const { server } = await seed();
    const state = newRestoreState();
    const setAddedAt = vi.fn(async (_s: string, rk: string) => {
      if (rk === "m2") throw Object.assign(new Error("503"), { response: { status: 503 } });
    });
    const client = { setAddedAt } as unknown as MediaServerClient;
    expect(await restoreServerAddedAt(client, server, lib, corrections, state)).toEqual({ restored: 1, failed: 1, skipped: 0 });
    expect(state.refused).toBe(false);
    expect(await restoreServerAddedAt(client, server, lib, [corrections[0]], state)).toEqual({ restored: 1, failed: 0, skipped: 0 });
  });

  it("stops asking a server that refuses the edit for the rest of the run", async () => {
    const { server } = await seed();
    const state = newRestoreState();
    const setAddedAt = vi.fn(async () => {
      throw Object.assign(new Error("Forbidden"), { response: { status: 403 } });
    });
    const client = { setAddedAt } as unknown as MediaServerClient;
    expect(await restoreServerAddedAt(client, server, lib, corrections, state)).toEqual({ restored: 0, failed: 2, skipped: 0 });
    expect(state.refused).toBe(true);
    setAddedAt.mockClear();
    expect(await restoreServerAddedAt(client, server, lib, corrections, state)).toEqual({ restored: 0, failed: 0, skipped: 2 });
    expect(setAddedAt).not.toHaveBeenCalled();
  });

  it("does nothing for a client that cannot set the date, or without corrections", async () => {
    const { server } = await seed();
    expect(await restoreServerAddedAt({} as MediaServerClient, server, lib, corrections, newRestoreState())).toEqual({ restored: 0, failed: 0, skipped: 2 });
    const setAddedAt = vi.fn();
    expect(
      await restoreServerAddedAt({ setAddedAt } as unknown as MediaServerClient, server, lib, [], newRestoreState()),
    ).toEqual({ restored: 0, failed: 0, skipped: 0 });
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

    expect(await addedAtOf("m1")).toEqual(UPGRADED);
    expect(await ledger(library.id)).toEqual([]);
    expect(fake.setAddedAt).not.toHaveBeenCalled();
  });

  it("keeps the original date of a replaced file and leaves Plex alone unless asked", async () => {
    const { server, library } = await seed({ preserve: true, restore: false });
    await storedItem(library.id, "m1", ORIGINAL);
    fake.metadata.m1 = movieMeta("m1", UPGRADED);

    await syncMediaServerItems(server.id, ["m1"], []);

    expect(await addedAtOf("m1")).toEqual(ORIGINAL);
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

    expect(await addedAtOf("m1")).toEqual(ORIGINAL);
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

    expect(await addedAtOf("new")).toEqual(ORIGINAL);
    expect(fake.setAddedAt).toHaveBeenCalledWith("1", "new", "MOVIE", ORIGINAL);
  });

  it("hands the date to a replacement stored before the old item is removed", async () => {
    const { server, library } = await seed({ preserve: true, restore: true });
    await storedItem(library.id, "old", ORIGINAL);

    fake.metadata.new = movieMeta("new", UPGRADED);
    await syncMediaServerItems(server.id, ["new"], []);
    // Two items at once: separate until one goes.
    expect(await addedAtOf("new")).toEqual(UPGRADED);

    await syncMediaServerItems(server.id, [], ["old"]);
    expect(await addedAtOf("new")).toEqual(ORIGINAL);
    expect(fake.setAddedAt).toHaveBeenCalledWith("1", "new", "MOVIE", ORIGINAL);
  });

  it("does not record removed items while preservation is off", async () => {
    const { server, library } = await seed({ preserve: false });
    await storedItem(library.id, "old", ORIGINAL);
    await syncMediaServerItems(server.id, [], ["old"]);
    expect(await ledger(library.id)).toEqual([]);
  });

  it("treats media added again after a lifecycle deletion as new", async () => {
    const { server, library } = await seed({ preserve: true, restore: true });
    await storedItem(library.id, "old", ORIGINAL);
    const old = await prisma.mediaItem.findFirstOrThrow({ where: { ratingKey: "old" } });
    await forgetAddedAt([{ libraryId: library.id, dedupKey: KEY }], [old.id], daysAgo(3));
    await syncMediaServerItems(server.id, [], ["old"]);

    fake.metadata.new = movieMeta("new", UPGRADED);
    await syncMediaServerItems(server.id, ["new"], []);

    expect(await addedAtOf("new")).toEqual(UPGRADED);
    expect(fake.setAddedAt).not.toHaveBeenCalled();
  });
});

describe("the full sync", () => {
  it("gives a new rating key the date of the old one it replaces, and records the library", async () => {
    const { server, library } = await seed({ preserve: true, restore: true });
    await storedItem(library.id, "old", ORIGINAL);
    await storedItem(library.id, "other", ORIGINAL, { dedupKey: "movie:tmdb:1", serverUpdatedAt: ORIGINAL });

    fake.catalog["1"] = [
      movieMeta("new", UPGRADED),
      movieMeta("other", ORIGINAL, { title: "Ronin", year: 1998, Guid: [{ id: "tmdb://1" }] }),
    ];
    fake.metadata.new = fake.catalog["1"][0];
    fake.metadata.other = fake.catalog["1"][1];

    await syncMediaServer(server.id, undefined, { skipWatchHistory: true });

    const items = await prisma.mediaItem.findMany({ orderBy: { ratingKey: "asc" } });
    // The old row was confirmed gone and purged; its replacement took its date.
    expect(items.map((i) => [i.ratingKey, i.addedAt])).toEqual([
      ["new", ORIGINAL],
      ["other", ORIGINAL],
    ]);
    expect(fake.setAddedAt).toHaveBeenCalledTimes(1);
    expect(fake.setAddedAt).toHaveBeenCalledWith("1", "new", "MOVIE", ORIGINAL);
    expect((await ledger(library.id)).map((r) => [r.dedupKey, r.addedAt])).toEqual([
      ["movie:tmdb:1", ORIGINAL],
      [KEY, ORIGINAL],
    ]);
  });

  it("keeps an edition added beside the original on its own date", async () => {
    const { server, library } = await seed({ preserve: true, restore: true });
    await storedItem(library.id, "theatrical", ORIGINAL, { serverUpdatedAt: ORIGINAL });
    fake.catalog["1"] = [movieMeta("theatrical", ORIGINAL), movieMeta("extended", UPGRADED)];
    fake.metadata.extended = fake.catalog["1"][1];

    await syncMediaServer(server.id, undefined, { skipWatchHistory: true });

    expect(await addedAtOf("theatrical")).toEqual(ORIGINAL);
    expect(await addedAtOf("extended")).toEqual(UPGRADED);
    expect(fake.setAddedAt).not.toHaveBeenCalled();
  });

  it("restores the date of an item unchanged since it was preserved, once restoring is turned on", async () => {
    // Preserved earlier while restoring was off: Plex still reports the reset date.
    const { server, library } = await seed({ preserve: true, restore: true });
    await storedItem(library.id, "m1", ORIGINAL, { serverUpdatedAt: UPGRADED });
    fake.catalog["1"] = [movieMeta("m1", UPGRADED)];

    await syncMediaServer(server.id, undefined, { skipWatchHistory: true });

    expect(fake.setAddedAt).toHaveBeenCalledWith("1", "m1", "MOVIE", ORIGINAL);
    expect(await addedAtOf("m1")).toEqual(ORIGINAL);
  });

  it("puts the server's date back on an unchanged item once preservation is off", async () => {
    const { server, library } = await seed({ preserve: false });
    await storedItem(library.id, "m1", ORIGINAL, { serverUpdatedAt: UPGRADED });
    fake.catalog["1"] = [movieMeta("m1", UPGRADED)];

    await syncMediaServer(server.id, undefined, { skipWatchHistory: true });

    expect(await addedAtOf("m1")).toEqual(UPGRADED);
    expect(await ledger(library.id)).toEqual([]);
    expect(fake.setAddedAt).not.toHaveBeenCalled();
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
