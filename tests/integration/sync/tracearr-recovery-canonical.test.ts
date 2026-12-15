/**
 * Recovery of items deleted long ago and re-added, whose old plays carry
 * neither the current rating key nor a provider id — the real candidate query,
 * importer and reconcile against the real database, with a fake Tracearr that
 * answers history by canonical ref and media by canonical id.
 *
 * A play keeps the rating key it was recorded under; once the server re-adds
 * the item under a new one, only Tracearr's canonical item still links them.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import {
  createTestUser,
  createTestServer,
  createTestLibrary,
  createTestMediaItem,
} from "../../setup/test-helpers";
import type { TracearrHistoryRecord, TracearrMediaResource } from "@/lib/tracearr/tracearr-client";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/events/event-bus", () => ({ eventBus: { emit: vi.fn() } }));
vi.mock("@/lib/cache/invalidate", () => ({ invalidateMediaCaches: vi.fn() }));

const T = "eeeeeeee-1111-2222-3333-444444444444";

const fake = vi.hoisted(() => ({
  /** Canonical ref → every play Tracearr holds for it. */
  byRef: new Map<string, TracearrHistoryRecord[]>(),
  media: new Map<string, TracearrMediaResource>(),
  refRequests: [] as string[],
  keyRequests: [] as string[],
}));

vi.mock("@/lib/tracearr/tracearr-client", () => ({
  MAX_PAGE_SIZE: 100,
  TracearrMediaUnavailableError: class extends Error {},
  // Constructor mock — must be a `function`, not an arrow (Vitest 4).
  TracearrClient: function (this: Record<string, unknown>) {
    this.getServerAccountNames = async () => new Map([["u1", "usera"]]);
    this.listServers = async () => [{ id: T }];
    // The old plays were filed under keys that no longer exist and carry no
    // provider ids: the rating-key and provider-id lookups find nothing.
    this.getHistoryForItem = async (_id: string, filter: { ratingKey?: string }) => {
      if (filter.ratingKey) fake.keyRequests.push(filter.ratingKey);
      return [];
    };
    this.getHistoryForMedia = async (ref: string) => {
      fake.refRequests.push(ref);
      return fake.byRef.get(ref) ?? [];
    };
    this.getMedia = async (id: string) => fake.media.get(id) ?? null;
  },
}));

import {
  recoverHistoryForNewItems,
  resetRecoveryAnswers,
} from "@/lib/sync/tracearr-backfill-additions";
import { clearCanonicalMediaCache } from "@/lib/sync/sync-tracearr-history";

const prisma = getTestPrisma();
const DAY = 24 * 3_600_000;
const FIVE_YEARS_AGO = new Date(Date.now() - 5 * 365 * DAY);

function play(
  id: string,
  startedAt: Date,
  overrides: Partial<TracearrHistoryRecord>,
): TracearrHistoryRecord {
  return {
    id,
    reference_id: id,
    server_id: T,
    state: "stopped",
    media_type: "movie",
    rating_key: "gone",
    grandparent_rating_key: null,
    parent_rating_key: null,
    media_id: null,
    show_media_id: null,
    tmdb_id: null,
    imdb_id: null,
    tvdb_id: null,
    started_at: startedAt.toISOString(),
    stopped_at: new Date(startedAt.getTime() + 3_600_000).toISOString(),
    watched: true,
    percent_complete: 100,
    segment_count: 1,
    user: { id: "x", server_user_id: "u1", username: "User A" },
    ...overrides,
  } as unknown as TracearrHistoryRecord;
}

function resource(id: string, mediaType: string, liveKey: string, extra: Partial<TracearrMediaResource> = {}) {
  return {
    id,
    media_type: mediaType,
    show_media_id: null,
    imdb_id: null,
    tmdb_id: null,
    tvdb_id: null,
    availability: [
      { server_id: T, rating_key: "gone", removed_at: "2022-01-01T00:00:00.000Z" },
      { server_id: T, rating_key: liveKey, removed_at: null },
    ],
    ...extra,
  } as TracearrMediaResource;
}

async function setup() {
  const user = await createTestUser();
  await prisma.tracearrInstance.create({ data: { userId: user.id, name: "T", url: "http://t", apiKey: "k" } });
  const server = await createTestServer(user.id, {
    type: "PLEX",
    tracearrServerId: T,
    tracearrBackfillComplete: true,
  });
  return server;
}

beforeEach(async () => {
  await prisma.watchHistory.deleteMany();
  await prisma.tracearrInstance.deleteMany();
  await cleanDatabase();
  fake.byRef = new Map();
  fake.media = new Map();
  fake.refRequests = [];
  fake.keyRequests = [];
  resetRecoveryAnswers();
  clearCanonicalMediaCache();
});
afterAll(async () => {
  await prisma.watchHistory.deleteMany();
  await prisma.tracearrInstance.deleteMany();
  await cleanDatabase();
  await disconnectTestDb();
});

describe("recovering an item re-added years after it was deleted", () => {
  it("brings back a film's five-year-old plays through its canonical history", async () => {
    const server = await setup();
    const lib = await createTestLibrary(server.id, { key: "1", type: "MOVIE" });
    const film = await createTestMediaItem(lib.id, { ratingKey: "new-film", title: "Movie 1" });
    await prisma.mediaItemExternalId.create({
      data: { mediaItemId: film.id, source: "TMDB", externalId: "603" },
    });
    const old = play("p-film", FIVE_YEARS_AGO, { media_id: "m-film" });
    fake.byRef.set("movie:tmdb:603", [old]);
    fake.media.set("m-film", resource("m-film", "movie", "new-film", { tmdb_id: 603 }));

    const result = await recoverHistoryForNewItems(server.id);

    expect(result.imported).toBe(1);
    expect(fake.refRequests).toEqual(["movie:tmdb:603"]);
    const rows = await prisma.watchHistory.findMany({ where: { mediaServerId: server.id } });
    expect(rows.map((r) => [r.mediaItemId, r.serverUsername, r.watchedAt?.toISOString()])).toEqual([
      [film.id, "usera", FIVE_YEARS_AGO.toISOString()],
    ]);
    const after = await prisma.mediaItem.findUniqueOrThrow({ where: { id: film.id } });
    expect(after.lastPlayedAt?.toISOString()).toBe(FIVE_YEARS_AGO.toISOString());
  });

  it("brings back a re-added show's episodes with one request for the whole show", async () => {
    const server = await setup();
    const lib = await createTestLibrary(server.id, { key: "2", type: "SERIES" });
    const episode = async (n: number) => {
      const item = await createTestMediaItem(lib.id, {
        type: "SERIES",
        ratingKey: `new-ep-${n}`,
        parentTitle: "Show 1",
        title: `Episode ${n}`,
        seasonNumber: 1,
        episodeNumber: n,
      });
      await prisma.mediaItem.update({ where: { id: item.id }, data: { grandparentRatingKey: "new-show" } });
      // Episodes store the SERIES-level ids.
      await prisma.mediaItemExternalId.create({
        data: { mediaItemId: item.id, source: "TVDB", externalId: "81189" },
      });
      return item;
    };
    const e1 = await episode(1);
    const e2 = await episode(2);

    fake.byRef.set("show:tvdb:81189", [
      play("p-e1", FIVE_YEARS_AGO, { media_type: "episode", media_id: "m-e1", show_media_id: "m-show" }),
      play("p-e2", new Date(FIVE_YEARS_AGO.getTime() + DAY), {
        media_type: "episode",
        media_id: "m-e2",
        show_media_id: "m-show",
      }),
      // Another server's play of the same show is not this server's history.
      play("p-other", FIVE_YEARS_AGO, {
        server_id: "ffffffff-1111-2222-3333-444444444444",
        media_type: "episode",
        media_id: "m-e1",
      }),
    ]);
    fake.media.set("m-e1", resource("m-e1", "episode", "new-ep-1", { show_media_id: "m-show" }));
    fake.media.set("m-e2", resource("m-e2", "episode", "new-ep-2", { show_media_id: "m-show" }));
    fake.media.set("m-show", resource("m-show", "show", "new-show"));

    const result = await recoverHistoryForNewItems(server.id);

    expect(result.imported).toBe(2);
    expect(fake.refRequests).toEqual(["show:tvdb:81189"]);
    expect(fake.keyRequests).toEqual([]);
    const rows = await prisma.watchHistory.findMany({
      where: { mediaServerId: server.id },
      orderBy: { watchedAt: "asc" },
    });
    expect(rows.map((r) => [r.mediaItemId, r.sourceEventId])).toEqual([
      [e1.id, "p-e1"],
      [e2.id, "p-e2"],
    ]);
  });

  it("does not file an episode's old play on a different show's episode holding the key now", async () => {
    const server = await setup();
    const lib = await createTestLibrary(server.id, { key: "3", type: "SERIES" });
    const other = await createTestMediaItem(lib.id, {
      type: "SERIES",
      ratingKey: "new-ep-1",
      parentTitle: "Show 2",
      title: "Episode 1",
      seasonNumber: 1,
      episodeNumber: 1,
    });
    await prisma.mediaItem.update({ where: { id: other.id }, data: { grandparentRatingKey: "other-show" } });
    await prisma.mediaItemExternalId.create({
      data: { mediaItemId: other.id, source: "TVDB", externalId: "81189" },
    });

    fake.byRef.set("show:tvdb:81189", [
      play("p-e1", FIVE_YEARS_AGO, { media_type: "episode", media_id: "m-e1", show_media_id: "m-show" }),
    ]);
    fake.media.set("m-e1", resource("m-e1", "episode", "new-ep-1", { show_media_id: "m-show" }));
    fake.media.set("m-show", resource("m-show", "show", "new-show"));

    await recoverHistoryForNewItems(server.id);

    expect(await prisma.watchHistory.count({ where: { mediaServerId: server.id } })).toBe(0);
  });
});
