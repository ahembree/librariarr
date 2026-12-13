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

/**
 * Two movies (one 1080, one 4k) and an episode. Plays (invented):
 * - alice: Movie 1 transcoded on Player 1 (Tracearr, January), Movie 1
 *   direct-played on Player 2 (Tracearr, March), Movie 2 from the server's own
 *   history (no stream detail, March);
 * - bob: the episode direct-streamed on Player 1 (Tracearr, March).
 */
async function fixture() {
  const user = await createTestUser();
  const server = await createTestServer(user.id);
  const movies = await createTestLibrary(server.id, { type: "MOVIE" });
  const shows = await createTestLibrary(server.id, { type: "SERIES" });
  const m1 = await createTestMediaItem(movies.id, { title: "Movie 1", resolution: "1080", genres: ["Drama"] });
  const m2 = await createTestMediaItem(movies.id, { title: "Movie 2", resolution: "4k", genres: ["Comedy"] });
  const e1 = await createTestMediaItem(shows.id, { title: "Episode 1", type: "SERIES", parentTitle: "Show 1" });
  const play = (mediaItemId: string, serverUsername: string, watchedAt: string, extra: Record<string, unknown>) =>
    prisma.watchHistory.create({
      data: { mediaItemId, mediaServerId: server.id, serverUsername, watchedAt: new Date(watchedAt), ...extra },
    });
  const tracearr = { source: "TRACEARR" };
  await play(m1.id, "alice", "2025-01-15T12:00:00.000Z", {
    ...tracearr, isTranscode: true, videoDecision: "transcode", player: "Player 1", bitrate: 8_000, resolution: "1080p", watched: true, percentComplete: 95,
  });
  await play(m1.id, "alice", "2025-03-02T12:00:00.000Z", {
    ...tracearr, isTranscode: false, videoDecision: "directplay", audioDecision: "directplay", player: "Player 2", bitrate: 30_000, resolution: "4k", watched: false, percentComplete: 40,
  });
  await play(m2.id, "alice", "2025-03-05T12:00:00.000Z", { platform: "Platform A", deviceName: "Device A" });
  await play(e1.id, "bob", "2025-03-09T12:00:00.000Z", {
    ...tracearr, isTranscode: false, videoDecision: "copy", player: "Player 1", resolution: "720",
  });
  setMockSession({ userId: user.id, isLoggedIn: true });
  return { user, server };
}

function byValue(rows: Row[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) out[`${r.value ?? "null"}/${r.type}`] = (out[`${r.value ?? "null"}/${r.type}`] ?? 0) + r._count;
  return out;
}

async function breakdown(params: Record<string, string>): Promise<Record<string, number>> {
  const res = await callRoute(customGet, { url: "/api/media/stats/custom", searchParams: params });
  return byValue((await expectJson<{ breakdown: Row[] }>(res, 200)).breakdown);
}

describe("custom cards over plays", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  it("counts plays per stream decision, the native play as no value", async () => {
    await fixture();
    expect(await breakdown({ dimension: "streamDecision" })).toEqual({
      "Transcode/MOVIE": 1,
      "Direct Play/MOVIE": 1,
      "null/MOVIE": 1,
      "Direct Stream/SERIES": 1,
    });
  });

  it("leaves out the native plays with source=tracearr", async () => {
    await fixture();
    expect(await breakdown({ dimension: "streamDecision", source: "tracearr" })).toEqual({
      "Transcode/MOVIE": 1,
      "Direct Play/MOVIE": 1,
      "Direct Stream/SERIES": 1,
    });
    expect(await breakdown({ dimension: "playSource" })).toEqual({ "Tracearr/MOVIE": 2, "Media Server/MOVIE": 1, "Tracearr/SERIES": 1 });
  });

  it("narrows the plays to one account and its time filter", async () => {
    await fixture();
    expect(await breakdown({ dimension: "playPlayer", user: "alice" })).toEqual({
      "Player 1/MOVIE": 1,
      "Player 2/MOVIE": 1,
      "null/MOVIE": 1,
    });
    expect(await breakdown({ dimension: "playPlayer", user: "alice", since: "2025-02-01T00:00:00.000Z", source: "tracearr" })).toEqual({
      "Player 2/MOVIE": 1,
    });
    expect(await breakdown({ dimension: "playPlayer", user: "nobody" })).toEqual({});
  });

  it("buckets numbers and maps resolutions", async () => {
    await fixture();
    expect(await breakdown({ dimension: "streamBitrate", source: "tracearr" })).toEqual({
      "5–10 Mbps/MOVIE": 1,
      "20–40 Mbps/MOVIE": 1,
      "null/SERIES": 1,
    });
    expect(await breakdown({ dimension: "streamResolution", source: "tracearr" })).toEqual({
      "1080P/MOVIE": 1,
      "4K/MOVIE": 1,
      "720P/SERIES": 1,
    });
    expect(await breakdown({ dimension: "playCompletion", user: "alice", source: "tracearr" })).toEqual({
      "90%+/MOVIE": 1,
      "25–50%/MOVIE": 1,
    });
    expect(await breakdown({ dimension: "playFinished", user: "alice", source: "tracearr" })).toEqual({
      "Finished/MOVIE": 1,
      "Not Finished/MOVIE": 1,
    });
    expect(await breakdown({ dimension: "playedAt" })).toEqual({ "2025-01/MOVIE": 1, "2025-03/MOVIE": 2, "2025-03/SERIES": 1 });
  });

  it("reads the platform and device the native play recorded", async () => {
    await fixture();
    expect(await breakdown({ dimension: "playDevice", user: "alice" })).toEqual({ "Device A/MOVIE": 1, "null/MOVIE": 2 });
  });

  it("refuses an unknown source", async () => {
    await fixture();
    const res = await callRoute(customGet, {
      url: "/api/media/stats/custom",
      searchParams: { dimension: "streamDecision", source: "native" },
    });
    expect((await expectJson<{ error: string }>(res, 400)).error).toBe("Invalid source");
  });

  it("crosses a play dimension with an item dimension, counting plays", async () => {
    await fixture();
    const res = await callRoute(crossTabGet, {
      url: "/api/media/stats/cross-tab",
      searchParams: { dimension1: "streamDecision", dimension2: "resolution", source: "tracearr" },
    });
    const body = await expectJson<{ rows: Array<{ dim1: string; dim2: string; type: string; _count: number }> }>(res, 200);
    expect(body.rows.map((r) => `${r.dim1}/${r.dim2}/${r.type}/${r._count}`).sort()).toEqual([
      "Direct Play/1080P/MOVIE/1",
      "Direct Stream/1080P/SERIES/1",
      "Transcode/1080P/MOVIE/1",
    ]);

    const genres = await callRoute(crossTabGet, {
      url: "/api/media/stats/cross-tab",
      searchParams: { dimension1: "genre", dimension2: "playPlayer", user: "alice" },
    });
    const genreBody = await expectJson<{ rows: Array<{ dim1: string; dim2: string; _count: number }> }>(genres, 200);
    expect(genreBody.rows.map((r) => `${r.dim1}/${r.dim2}/${r._count}`).sort()).toEqual([
      "Comedy/Unknown/1",
      "Drama/Player 1/1",
      "Drama/Player 2/1",
    ]);
  });

  it("refuses a play dimension against a stream dimension", async () => {
    await fixture();
    const res = await callRoute(crossTabGet, {
      url: "/api/media/stats/cross-tab",
      searchParams: { dimension1: "streamDecision", dimension2: "audioLanguage" },
    });
    expect((await expectJson<{ error: string }>(res, 400)).error).toBe("Cannot cross a play dimension with a stream dimension");
  });

  it("draws a timeline of plays, coloured by a play's value", async () => {
    await fixture();
    const res = await callRoute(timelineGet, {
      url: "/api/media/stats/timeline",
      searchParams: { dateField: "playedAt", bin: "month", breakdown: "streamDecision", source: "tracearr" },
    });
    const body = await expectJson<{ points: Array<{ date: string; total: number; breakdown: Record<string, number> }>; series: string[] }>(res, 200);
    expect(body.points.map((p) => [p.date, p.total])).toEqual([
      ["2025-01", 1],
      ["2025-02", 0],
      ["2025-03", 2],
    ]);
    // Every series has an entry in every point (0 where it had none).
    expect(body.points[2].breakdown).toEqual({ "Direct Play": 1, "Direct Stream": 1, Transcode: 0 });
    expect(body.series.sort()).toEqual(["Direct Play", "Direct Stream", "Transcode"]);

    const alice = await callRoute(timelineGet, {
      url: "/api/media/stats/timeline",
      searchParams: { dateField: "playedAt", bin: "year", user: "alice", type: "MOVIE" },
    });
    const aliceBody = await expectJson<{ points: Array<{ date: string; total: number }> }>(alice, 200);
    expect(aliceBody.points).toEqual([{ date: "2025", total: 3 }]);
  });

  it("refuses a play's value over a timeline of items, and a size of plays", async () => {
    await fixture();
    const colored = await callRoute(timelineGet, {
      url: "/api/media/stats/timeline",
      searchParams: { dateField: "addedAt", breakdown: "streamDecision" },
    });
    expect((await expectJson<{ error: string }>(colored, 400)).error).toBe("Cannot break a timeline down by Stream Decision");
    const size = await callRoute(timelineGet, {
      url: "/api/media/stats/timeline",
      searchParams: { dateField: "playedAt", measure: "size" },
    });
    expect((await expectJson<{ error: string }>(size, 400)).error).toBe("Invalid measure");
  });

  it("leaves a placeholder play date out of Played Date", async () => {
    const { server } = await fixture();
    const item = await prisma.mediaItem.findFirstOrThrow({ where: { title: "Movie 2" } });
    await prisma.watchHistory.create({
      data: { mediaItemId: item.id, mediaServerId: server.id, serverUsername: "alice", watchedAt: new Date(0) },
    });
    // Counted, under no month.
    expect(await breakdown({ dimension: "playedAt", user: "alice" })).toEqual({ "2025-01/MOVIE": 1, "2025-03/MOVIE": 2, "null/MOVIE": 1 });
    const res = await callRoute(timelineGet, {
      url: "/api/media/stats/timeline",
      searchParams: { dateField: "playedAt", bin: "year", user: "alice" },
    });
    const body = await expectJson<{ points: Array<{ date: string; total: number }> }>(res, 200);
    expect(body.points).toEqual([{ date: "2025", total: 3 }]);
  });

  it("passes the source through the batch", async () => {
    await fixture();
    const request = new NextRequest(new URL("http://localhost/api/media/stats/custom-batch"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cards: [
          { kind: "custom", dimension: "streamDecision", source: "tracearr", user: "alice" },
          { kind: "timeline", dateField: "playedAt", bin: "year", source: "tracearr" },
        ],
      }),
    });
    const body = await expectJson<{ cards: Array<{ status: number; body: Record<string, unknown> }> }>(await batchPost(request), 200);
    expect(byValue(body.cards[0].body.breakdown as Row[])).toEqual({ "Transcode/MOVIE": 1, "Direct Play/MOVIE": 1 });
    expect(body.cards[1].body.points).toEqual([{ date: "2025", total: 3 }]);
  });
});
