/**
 * A play recorded under a rating key the media server has since replaced (the
 * item was deleted and re-added) is imported against the item's current row,
 * through the canonical media item Tracearr filed it under — not dropped as
 * unresolved. Runs the real importer against the real database, with a fake
 * Tracearr that pages its archive and answers `GET /media/{id}`.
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

const T = "dddddddd-1111-2222-3333-444444444444";

const fake = vi.hoisted(() => ({
  archive: [] as TracearrHistoryRecord[],
  media: new Map<string, TracearrMediaResource>(),
  mediaRequests: [] as string[],
  mediaFailure: null as Error | null,
}));

vi.mock("@/lib/tracearr/tracearr-client", () => ({
  MAX_PAGE_SIZE: 100,
  // Constructor mock — must be a `function`, not an arrow (Vitest 4).
  TracearrClient: function (this: Record<string, unknown>) {
    this.getServerAccountNames = async () => new Map([["u1", "usera"]]);
    this.findOldestPlayAt = async () => null;
    this.listServers = async () => [{ id: T }];
    this.getHistoryPage = async () => ({ records: fake.archive, nextCursor: null });
    this.getMedia = async (ref: string) => {
      fake.mediaRequests.push(ref);
      if (fake.mediaFailure) throw fake.mediaFailure;
      return fake.media.get(ref) ?? null;
    };
  },
}));

import { syncTracearrHistory } from "@/lib/sync/sync-tracearr-history";
import { logger } from "@/lib/logger";

const prisma = getTestPrisma();
const DAY = 24 * 3_600_000;

function play(
  id: string,
  startedAt: Date,
  overrides: Partial<TracearrHistoryRecord> = {},
): TracearrHistoryRecord {
  return {
    id,
    reference_id: id,
    server_id: T,
    state: "stopped",
    media_type: "movie",
    rating_key: "rk-old",
    grandparent_rating_key: null,
    parent_rating_key: null,
    media_id: "media-1",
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

function resource(overrides: Partial<TracearrMediaResource> = {}): TracearrMediaResource {
  return {
    id: "media-1",
    media_type: "movie",
    imdb_id: null,
    tmdb_id: null,
    tvdb_id: null,
    availability: [
      { server_id: T, rating_key: "rk-old", removed_at: "2024-06-01T00:00:00.000Z" },
      { server_id: T, rating_key: "rk-new", removed_at: null },
    ],
    ...overrides,
  };
}

async function setup() {
  const user = await createTestUser();
  await prisma.tracearrInstance.create({ data: { userId: user.id, name: "T", url: "http://t", apiKey: "k" } });
  const server = await createTestServer(user.id, { type: "PLEX", tracearrServerId: T });
  const lib = await createTestLibrary(server.id, { key: "1", type: "MOVIE" });
  const item = await createTestMediaItem(lib.id, { ratingKey: "rk-new", title: "Movie 1" });
  return { server, item };
}

beforeEach(async () => {
  await prisma.watchHistory.deleteMany();
  await prisma.tracearrInstance.deleteMany();
  await cleanDatabase();
  fake.archive = [];
  fake.media = new Map();
  fake.mediaRequests = [];
  fake.mediaFailure = null;
});
afterAll(async () => {
  await prisma.watchHistory.deleteMany();
  await prisma.tracearrInstance.deleteMany();
  await cleanDatabase();
  await disconnectTestDb();
});

describe("plays recorded under a replaced rating key", () => {
  it("are imported against the item's current row, one lookup per canonical item", async () => {
    const { server, item } = await setup();
    const first = new Date(Date.now() - 700 * DAY);
    const second = new Date(Date.now() - 300 * DAY);
    fake.archive = [play("p2", second), play("p1", first)];
    fake.media.set("media-1", resource());

    const result = await syncTracearrHistory(server.id, { passes: "both" });

    const rows = await prisma.watchHistory.findMany({
      where: { mediaServerId: server.id },
      orderBy: { watchedAt: "asc" },
    });
    expect(rows.map((r) => [r.mediaItemId, r.serverUsername, r.watchedAt?.toISOString()])).toEqual([
      [item.id, "usera", first.toISOString()],
      [item.id, "usera", second.toISOString()],
    ]);
    expect(result.count).toBe(2);
    expect(fake.mediaRequests).toEqual(["media-1"]);

    // Play state follows the recovered plays.
    const after = await prisma.mediaItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(after.lastPlayedAt?.toISOString()).toBe(second.toISOString());
  });

  it("stay dropped when the canonical item has no live copy on the server", async () => {
    const { server } = await setup();
    fake.archive = [play("p1", new Date(Date.now() - 10 * DAY))];
    fake.media.set(
      "media-1",
      resource({ availability: [{ server_id: T, rating_key: "rk-new", removed_at: "2024-06-01T00:00:00.000Z" }] }),
    );

    await syncTracearrHistory(server.id, { passes: "both" });

    expect(await prisma.watchHistory.count({ where: { mediaServerId: server.id } })).toBe(0);
  });

  it("are never looked up when the rating key still resolves", async () => {
    const { server, item } = await setup();
    fake.archive = [play("p1", new Date(Date.now() - 10 * DAY), { rating_key: "rk-new" })];

    await syncTracearrHistory(server.id, { passes: "both" });

    expect(fake.mediaRequests).toEqual([]);
    const rows = await prisma.watchHistory.findMany({ where: { mediaServerId: server.id } });
    expect(rows.map((r) => r.mediaItemId)).toEqual([item.id]);
  });

  it("leave the rest of the import intact when a lookup fails, and stop asking for the run", async () => {
    const { server, item } = await setup();
    fake.archive = [
      play("ok", new Date(Date.now() - 5 * DAY), { rating_key: "rk-new" }),
      play("p1", new Date(Date.now() - 10 * DAY)),
      play("p2", new Date(Date.now() - 20 * DAY), { media_id: "media-2" }),
    ];
    fake.mediaFailure = new Error("unreachable");

    await syncTracearrHistory(server.id, { passes: "both" });

    expect(fake.mediaRequests).toEqual(["media-1"]);
    const rows = await prisma.watchHistory.findMany({ where: { mediaServerId: server.id } });
    expect(rows.map((r) => [r.mediaItemId, r.sourceEventId])).toEqual([[item.id, "ok"]]);
    expect(vi.mocked(logger.warn).mock.calls.some((call) => String(call[1]).includes("Media lookups stopped"))).toBe(true);
  });
});
