import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { createTestUser, createTestServer, createTestLibrary, createTestMediaItem } from "../../setup/test-helpers";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { fetchPlayHistory, fetchPlayHistoryViewers } from "@/lib/media/play-history";

const prisma = getTestPrisma();

/** More item ids than one statement can bind (32,767), as a long show held on two servers resolves. */
const LONG = Array.from({ length: 40_000 }, (_, i) => `missing-${i}`);

async function fixture() {
  const user = await createTestUser();
  const server = await createTestServer(user.id);
  const other = await createTestServer((await createTestUser({ username: "other", plexId: "plex-other" })).id);
  const library = await createTestLibrary(server.id, { type: "SERIES" });
  const otherLibrary = await createTestLibrary(other.id, { type: "SERIES" });
  const e1 = await createTestMediaItem(library.id, { type: "SERIES", parentTitle: "Show 1", title: "Episode 1" });
  const e2 = await createTestMediaItem(library.id, { type: "SERIES", parentTitle: "Show 1", title: "Episode 2" });
  const foreign = await createTestMediaItem(otherLibrary.id, { type: "SERIES", parentTitle: "Show 1", title: "Episode 1" });
  const play = (mediaItemId: string, mediaServerId: string, serverUsername: string, watchedAt: Date | null) =>
    prisma.watchHistory.create({ data: { mediaItemId, mediaServerId, serverUsername, watchedAt } });
  await play(e1.id, server.id, "alice", new Date("2025-01-01T00:00:00.000Z"));
  await play(e2.id, server.id, "alice", new Date("2025-02-01T00:00:00.000Z"));
  await play(e2.id, server.id, "bob", null);
  // Another admin's play is never listed.
  await play(foreign.id, other.id, "alice", new Date("2025-03-01T00:00:00.000Z"));
  return { userId: user.id, serverId: server.id, ids: [...LONG, e1.id, e2.id, foreign.id] };
}

describe("play history over more items than one statement can bind", () => {
  beforeEach(async () => {
    await cleanDatabase();
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  it("pages the plays, newest first and undated last, with the total", async () => {
    const { userId, ids } = await fixture();
    const first = await fetchPlayHistory({ userId, mediaItemIds: ids, page: 1, limit: 2 });
    expect(first.items.map((p) => [p.serverUsername, p.watchedAt])).toEqual([
      ["alice", "2025-02-01T00:00:00.000Z"],
      ["alice", "2025-01-01T00:00:00.000Z"],
    ]);
    expect(first.pagination).toEqual({ page: 1, limit: 2, hasMore: true, totalCount: 3 });
    const second = await fetchPlayHistory({ userId, mediaItemIds: ids, page: 2, limit: 2 });
    expect(second.items.map((p) => p.serverUsername)).toEqual(["bob"]);
    expect(second.pagination.hasMore).toBe(false);
  });

  it("narrows to one account and server", async () => {
    const { userId, serverId, ids } = await fixture();
    const bob = await fetchPlayHistory({ userId, mediaItemIds: ids, serverId, username: "bob", page: 1, limit: 10 });
    expect(bob.items).toHaveLength(1);
    expect(bob.pagination.totalCount).toBe(1);
    const nobody = await fetchPlayHistory({ userId, mediaItemIds: ids, username: "", page: 1, limit: 10 });
    expect(nobody.items).toEqual([]);
  });

  it("groups the viewers", async () => {
    const { userId, ids } = await fixture();
    const result = await fetchPlayHistoryViewers({ userId, mediaItemIds: ids, page: 1, limit: 10 });
    expect(result.viewers.map((v) => [v.username, v.playCount, v.lastWatchedAt])).toEqual([
      ["alice", 2, "2025-02-01T00:00:00.000Z"],
      ["bob", 1, null],
    ]);
    expect(result.totalPlays).toBe(3);
    expect(result.pagination.totalCount).toBe(2);
  });
});
