import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { NextRequest } from "next/server";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import {
  callRoute,
  expectJson,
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

// Each test reads the database afresh.
vi.mock("@/lib/cache/memory-cache", () => {
  const noopCache = {
    get: () => undefined,
    set: () => {},
    getOrSet: async (_k: string, compute: () => Promise<unknown>) => compute(),
    invalidate: () => {},
    invalidatePrefix: () => {},
    clear: () => {},
  };
  return {
    MemoryCache: vi.fn(function () {
      return noopCache;
    }),
    appCache: noopCache,
  };
});

import { GET as customGet } from "@/app/api/media/stats/custom/route";
import { GET as crossTabGet } from "@/app/api/media/stats/cross-tab/route";
import { GET as timelineGet } from "@/app/api/media/stats/timeline/route";
import { POST as batchPost } from "@/app/api/media/stats/custom-batch/route";

const prisma = getTestPrisma();

type Row = { value: string | null; type: string; _count: number };

const OLD = new Date("2024-01-10T12:00:00.000Z");
const RECENT = new Date("2025-06-10T12:00:00.000Z");
const SINCE = "2025-01-01T00:00:00.000Z";

/**
 * Three movies; alice played A (an old and a recent play) and C (an old
 * play), bob played B. A user page's card counts each played item once.
 */
async function fixture() {
  const user = await createTestUser();
  const server = await createTestServer(user.id);
  const lib = await createTestLibrary(server.id, { type: "MOVIE" });
  const a = await createTestMediaItem(lib.id, {
    title: "Movie 1",
    videoCodec: "h264",
    resolution: "1080",
    genres: ["Drama", "Comedy"],
    addedAt: new Date("2023-03-01T00:00:00.000Z"),
  });
  const b = await createTestMediaItem(lib.id, {
    title: "Movie 2",
    videoCodec: "h264",
    resolution: "1080",
    genres: ["Drama"],
    addedAt: new Date("2023-05-01T00:00:00.000Z"),
  });
  const c = await createTestMediaItem(lib.id, {
    title: "Movie 3",
    videoCodec: "hevc",
    resolution: "4k",
    genres: ["Horror"],
    addedAt: new Date("2024-02-01T00:00:00.000Z"),
  });
  const play = (mediaItemId: string, serverUsername: string, watchedAt: Date) =>
    prisma.watchHistory.create({ data: { mediaItemId, mediaServerId: server.id, serverUsername, watchedAt } });
  await play(a.id, "alice", OLD);
  await play(a.id, "alice", RECENT);
  await play(c.id, "alice", OLD);
  await play(b.id, "bob", RECENT);
  setMockSession({ userId: user.id, isLoggedIn: true });
  return { user, server };
}

function sorted(rows: Row[]): Row[] {
  return [...rows].sort((x, y) => String(x.value).localeCompare(String(y.value)));
}

async function breakdown(params: Record<string, string>): Promise<Row[]> {
  const res = await callRoute(customGet, { url: "/api/media/stats/custom", searchParams: params });
  return sorted((await expectJson<{ breakdown: Row[] }>(res, 200)).breakdown);
}

describe("custom stats scoped to one media-server user (user page cards)", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  it("counts every item without a user, only the user's played items with one", async () => {
    await fixture();
    expect(await breakdown({ dimension: "videoCodec" })).toEqual([
      { value: "h264", type: "MOVIE", _count: 2 },
      { value: "hevc", type: "MOVIE", _count: 1 },
    ]);
    // A played twice still counts once.
    expect(await breakdown({ dimension: "videoCodec", user: "alice" })).toEqual([
      { value: "h264", type: "MOVIE", _count: 1 },
      { value: "hevc", type: "MOVIE", _count: 1 },
    ]);
    expect(await breakdown({ dimension: "videoCodec", user: "bob" })).toEqual([{ value: "h264", type: "MOVIE", _count: 1 }]);
    expect(await breakdown({ dimension: "videoCodec", user: "nobody" })).toEqual([]);
  });

  it("counts only plays since `since`", async () => {
    await fixture();
    expect(await breakdown({ dimension: "videoCodec", user: "alice", since: SINCE })).toEqual([
      { value: "h264", type: "MOVIE", _count: 1 },
    ]);
  });

  it("scopes the value-map, JSON, numeric and date dimensions", async () => {
    await fixture();
    const resolution = await breakdown({ dimension: "resolution", user: "alice" });
    expect(resolution.reduce((n, r) => n + r._count, 0)).toBe(2);
    expect(await breakdown({ dimension: "genre", user: "bob" })).toEqual([{ value: "Drama", type: "MOVIE", _count: 1 }]);
    const sizes = await breakdown({ dimension: "fileSize", user: "alice" });
    expect(sizes.reduce((n, r) => n + r._count, 0)).toBe(2);
    expect(await breakdown({ dimension: "addedAt", user: "alice", since: SINCE })).toEqual([
      { value: "2023-03", type: "MOVIE", _count: 1 },
    ]);
  });

  it("refuses a `since` that is not a date", async () => {
    await fixture();
    const res = await callRoute(customGet, {
      url: "/api/media/stats/custom",
      searchParams: { dimension: "videoCodec", user: "alice", since: "yesterday" },
    });
    const body = await expectJson<{ error: string }>(res, 400);
    expect(body.error).toBe("Invalid since");
  });

  it("ignores plays recorded on another admin's server", async () => {
    await fixture();
    const other = await createTestUser({ plexId: "other-plex-id", username: "other" });
    const otherServer = await createTestServer(other.id, { machineId: "other-machine" });
    const otherLib = await createTestLibrary(otherServer.id, { type: "MOVIE" });
    const item = await createTestMediaItem(otherLib.id, { title: "Movie 4", videoCodec: "av1" });
    await prisma.watchHistory.create({
      data: { mediaItemId: item.id, mediaServerId: otherServer.id, serverUsername: "alice", watchedAt: RECENT },
    });
    expect((await breakdown({ dimension: "videoCodec", user: "alice" })).map((r) => r.value)).toEqual(["h264", "hevc"]);
  });

  it("scopes the cross-tab", async () => {
    await fixture();
    const res = await callRoute(crossTabGet, {
      url: "/api/media/stats/cross-tab",
      searchParams: { dimension1: "videoCodec", dimension2: "genre", user: "alice", since: SINCE },
    });
    const body = await expectJson<{ rows: Array<{ dim1: string; dim2: string; _count: number }> }>(res, 200);
    expect(body.rows.map((r) => `${r.dim1}/${r.dim2}/${r._count}`).sort()).toEqual(["h264/Comedy/1", "h264/Drama/1"]);

    const direct = await callRoute(crossTabGet, {
      url: "/api/media/stats/cross-tab",
      searchParams: { dimension1: "videoCodec", dimension2: "container", user: "bob" },
    });
    const directBody = await expectJson<{ rows: Array<{ dim1: string; _count: number }> }>(direct, 200);
    expect(directBody.rows).toEqual([{ dim1: "h264", dim2: "mkv", type: "MOVIE", _count: 1 }]);
  });

  it("scopes the timeline", async () => {
    await fixture();
    const res = await callRoute(timelineGet, {
      url: "/api/media/stats/timeline",
      searchParams: { dateField: "addedAt", bin: "year", user: "alice" },
    });
    const body = await expectJson<{ points: Array<{ date: string; total: number }> }>(res, 200);
    expect(body.points.map((p) => [p.date, p.total])).toEqual([
      ["2023", 1],
      ["2024", 1],
    ]);

    const typed = await callRoute(timelineGet, {
      url: "/api/media/stats/timeline",
      searchParams: { dateField: "addedAt", bin: "year", type: "MOVIE", user: "bob" },
    });
    const typedBody = await expectJson<{ points: Array<{ date: string; total: number }> }>(typed, 200);
    expect(typedBody.points.map((p) => [p.date, p.total])).toEqual([["2023", 1]]);
  });

  it("passes the user scope through the batch", async () => {
    await fixture();
    const request = new NextRequest(new URL("http://localhost/api/media/stats/custom-batch"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cards: [
          { kind: "custom", dimension: "videoCodec", user: "alice", since: SINCE },
          { kind: "custom", dimension: "videoCodec" },
          { kind: "timeline", dateField: "addedAt", bin: "year", user: "bob" },
          { kind: "custom", dimension: "videoCodec", user: "alice", since: "not-a-date" },
        ],
      }),
    });
    const res = await batchPost(request);
    const body = await expectJson<{ cards: Array<{ status: number; body: Record<string, unknown> }> }>(res, 200);
    expect(body.cards[0]).toEqual({ status: 200, body: { breakdown: [{ value: "h264", type: "MOVIE", _count: 1 }] } });
    expect((body.cards[1].body.breakdown as Row[]).reduce((n, r) => n + r._count, 0)).toBe(3);
    expect((body.cards[2].body.points as Array<{ total: number }>).map((p) => p.total)).toEqual([1]);
    expect(body.cards[3].status).toBe(400);
  });
});
