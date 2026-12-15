import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import {
  callRouteWithParams,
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

const { mockInvalidate, mockEmit } = vi.hoisted(() => ({ mockInvalidate: vi.fn(), mockEmit: vi.fn() }));
vi.mock("@/lib/cache/invalidate", () => ({ invalidateMediaCaches: mockInvalidate }));
vi.mock("@/lib/events/event-bus", () => ({ eventBus: { emit: mockEmit } }));

const { mockEnqueue, mockIsRetrying } = vi.hoisted(() => ({
  mockEnqueue: vi.fn(async () => true),
  mockIsRetrying: vi.fn(async () => false),
}));
vi.mock("@/lib/jobs/client", () => ({ enqueueJob: mockEnqueue, isJobRetrying: mockIsRetrying }));

import { POST } from "@/app/api/system/fixes/[id]/route";
import { resolveMediaResolution } from "@/lib/resolution";

const FIX = "resolution-aspect-ratio";

async function item(
  libraryId: string,
  resolution: string | null,
  videoWidth: number | null,
  videoHeight: number | null,
) {
  const row = await createTestMediaItem(libraryId, { resolution: resolution ?? undefined });
  return getTestPrisma().mediaItem.update({
    where: { id: row.id },
    data: { resolution, videoWidth, videoHeight },
  });
}

async function resolutionOf(id: string) {
  return (await getTestPrisma().mediaItem.findUniqueOrThrow({ where: { id } })).resolution;
}

describe("POST /api/system/fixes/[id]", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  it("returns 401 when not authenticated", async () => {
    const res = await callRouteWithParams(POST, { id: FIX }, { method: "POST" });
    await expectJson(res, 401);
  });

  it("returns 404 for an unknown fix", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const res = await callRouteWithParams(POST, { id: "nope" }, { method: "POST" });
    await expectJson(res, 404);
  });

  it("corrects rows the width-only rule demoted and is idempotent", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const server = await createTestServer(user.id);
    const lib = await createTestLibrary(server.id);

    const tall4k = await item(lib.id, "1080", 2880, 2160);
    const tall4kB = await item(lib.id, "1080", 2912, 2160);
    const pillar1080 = await item(lib.id, "720", 1440, 1080);
    // Already right, or never written by the old rule: left alone.
    const scope4k = await item(lib.id, "4k", 3840, 1600);
    const scope1080 = await item(lib.id, "1080", 1920, 800);
    const plexLabelled = await item(lib.id, "4k", 2880, 2160);
    const otherValue = await item(lib.id, "2k", 2880, 2160);
    const noDims = await item(lib.id, "720", null, null);
    const heightOnly = await item(lib.id, "1080", 0, 1080);

    const first = await expectJson<{ changed: number }>(
      await callRouteWithParams(POST, { id: FIX }, { method: "POST" }),
    );
    expect(first).toEqual({ changed: 3 });
    expect(mockInvalidate).toHaveBeenCalledOnce();
    expect(mockEmit).toHaveBeenCalledWith(
      expect.objectContaining({ type: "sync:completed", userId: user.id }),
    );

    expect(await resolutionOf(tall4k.id)).toBe("4k");
    expect(await resolutionOf(tall4kB.id)).toBe("4k");
    expect(await resolutionOf(pillar1080.id)).toBe("1080");
    expect(await resolutionOf(scope4k.id)).toBe("4k");
    expect(await resolutionOf(scope1080.id)).toBe("1080");
    expect(await resolutionOf(plexLabelled.id)).toBe("4k");
    expect(await resolutionOf(otherValue.id)).toBe("2k");
    expect(await resolutionOf(noDims.id)).toBe("720");
    expect(await resolutionOf(heightOnly.id)).toBe("1080");

    mockInvalidate.mockClear();
    mockEmit.mockClear();
    const second = await expectJson<{ changed: number }>(
      await callRouteWithParams(POST, { id: FIX }, { method: "POST" }),
    );
    expect(second).toEqual({ changed: 0 });
    expect(mockInvalidate).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it("undoes the 4:3 promotions of the first dimension rule and leaves Plex's 4:3 labels alone", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const lib = await createTestLibrary((await createTestServer(user.id)).id);

    // Stored by the first version of this fix (height cut-offs 900 / 300).
    const promoted720 = await item(lib.id, "1080", 1280, 960);
    const promoted720b = await item(lib.id, "1080", 1432, 960);
    const promotedSd = await item(lib.id, "480", 512, 384);
    const promotedSdB = await item(lib.id, "480", 576, 416);
    // What Plex labels them, as a full sync writes it: already right.
    const plex720 = await item(lib.id, "720", 1280, 930);
    const plexSd = await item(lib.id, "sd", 576, 432);
    // Correctly promoted by both versions: kept.
    const pillar1080 = await item(lib.id, "1080", 1440, 1080);

    const first = await expectJson<{ changed: number }>(
      await callRouteWithParams(POST, { id: FIX }, { method: "POST" }),
    );
    expect(first).toEqual({ changed: 4 });
    expect(await resolutionOf(promoted720.id)).toBe("720");
    expect(await resolutionOf(promoted720b.id)).toBe("720");
    expect(await resolutionOf(promotedSd.id)).toBe("sd");
    expect(await resolutionOf(promotedSdB.id)).toBe("sd");
    expect(await resolutionOf(plex720.id)).toBe("720");
    expect(await resolutionOf(plexSd.id)).toBe("sd");
    expect(await resolutionOf(pillar1080.id)).toBe("1080");
  });

  it("does not fight a full sync: rows the sync writes from Plex's label are left alone", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const lib = await createTestLibrary((await createTestServer(user.id)).id);

    // [Plex label, width, height] as reported for real items.
    const reported: Array<[string, number, number]> = [
      ["sd", 512, 384],
      ["sd", 576, 416],
      ["sd", 544, 400],
      ["sd", 480, 368],
      ["720", 1432, 960],
      ["720", 1280, 960],
      ["720", 1280, 930],
      ["4k", 2880, 2160],
      ["4k", 2912, 2160],
    ];
    for (const [label, w, h] of reported) {
      await item(lib.id, resolveMediaResolution(label, w, h) ?? null, w, h);
    }

    const body = await expectJson<{ changed: number }>(
      await callRouteWithParams(POST, { id: FIX }, { method: "POST" }),
    );
    expect(body).toEqual({ changed: 0 });
  });

  it("on Plex promotes width-first values only at the tier's full height; on Jellyfin promotes all", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const plexLib = await createTestLibrary((await createTestServer(user.id, { type: "PLEX" })).id);
    const jfLib = await createTestLibrary(
      (await createTestServer(user.id, { type: "JELLYFIN", name: "JF" })).id,
    );

    const plexFiveFour = await item(plexLib.id, "720", 1280, 1024);
    const plex2048 = await item(plexLib.id, "1080", 2560, 2048);
    const plexTall4k = await item(plexLib.id, "1080", 2880, 2160);
    const jfFiveFour = await item(jfLib.id, "720", 1280, 1024);
    const jf2048 = await item(jfLib.id, "1080", 2560, 2048);

    const body = await expectJson<{ changed: number }>(
      await callRouteWithParams(POST, { id: FIX }, { method: "POST" }),
    );
    expect(body).toEqual({ changed: 3 });
    expect(await resolutionOf(plexFiveFour.id)).toBe("720");
    expect(await resolutionOf(plex2048.id)).toBe("1080");
    expect(await resolutionOf(plexTall4k.id)).toBe("4k");
    expect(await resolutionOf(jfFiveFour.id)).toBe("1080");
    expect(await resolutionOf(jf2048.id)).toBe("4k");
  });

  it("only touches the signed-in user's servers", async () => {
    const user = await createTestUser();
    const other = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const otherLib = await createTestLibrary((await createTestServer(other.id)).id);
    const row = await item(otherLib.id, "1080", 2880, 2160);

    const body = await expectJson<{ changed: number }>(
      await callRouteWithParams(POST, { id: FIX }, { method: "POST" }),
    );
    expect(body).toEqual({ changed: 0 });
    expect(await resolutionOf(row.id)).toBe("1080");
  });

  describe("tracearr-reread-history", () => {
    const REREAD = "tracearr-reread-history";

    async function walkState(id: string) {
      return getTestPrisma().mediaServer.findUniqueOrThrow({
        where: { id },
        select: {
          tracearrBackfillComplete: true,
          tracearrBackfillCursorAt: true,
          tracearrForwardResumeAt: true,
        },
      });
    }

    it("restarts every finished walk once, keeps the plays, and starts the first slice", async () => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const prisma = getTestPrisma();
      const finished = await createTestServer(user.id, { name: "Server A" });
      const walking = await createTestServer(user.id, { name: "Server B" });
      const native = await createTestServer(user.id, { name: "Server C" });
      const old = new Date("2024-01-01T00:00:00Z");
      await prisma.mediaServer.update({
        where: { id: finished.id },
        data: {
          tracearrServerId: "trr-1",
          tracearrBackfillComplete: true,
          tracearrBackfillCursorAt: old,
          tracearrForwardResumeAt: old,
        },
      });
      await prisma.mediaServer.update({
        where: { id: walking.id },
        data: { tracearrServerId: "trr-2", tracearrBackfillComplete: false, tracearrBackfillCursorAt: old },
      });
      await prisma.mediaServer.update({ where: { id: native.id }, data: { tracearrBackfillComplete: true } });
      const lib = await createTestLibrary(finished.id);
      const movie = await createTestMediaItem(lib.id);
      await prisma.watchHistory.create({
        data: {
          mediaItemId: movie.id,
          mediaServerId: finished.id,
          serverUsername: "alice",
          watchedAt: old,
          source: "TRACEARR",
          sourceEventId: "chain-1",
        },
      });

      const before = Date.now();
      const first = await expectJson<{ changed: number }>(
        await callRouteWithParams(POST, { id: REREAD }, { method: "POST" }),
      );
      expect(first).toEqual({ changed: 1 });

      const restarted = await walkState(finished.id);
      expect(restarted.tracearrBackfillComplete).toBe(false);
      expect(restarted.tracearrBackfillCursorAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
      expect(restarted.tracearrForwardResumeAt).toBeNull();
      // A walk still running reads with the current matching already.
      expect((await walkState(walking.id)).tracearrBackfillCursorAt).toEqual(old);
      expect((await walkState(native.id)).tracearrBackfillComplete).toBe(true);
      expect(await prisma.watchHistory.count({ where: { mediaServerId: finished.id } })).toBe(1);

      expect(mockEnqueue).toHaveBeenCalledOnce();
      expect(mockEnqueue).toHaveBeenCalledWith(
        "tracearr-backfill",
        { serverId: finished.id },
        expect.objectContaining({ jobKey: `tracearr-backfill:${finished.id}` }),
      );
      expect(mockEmit).toHaveBeenCalledWith({
        type: "tracearr:import-progress",
        userId: user.id,
        meta: { serverId: finished.id },
      });
      // No listing changed.
      expect(mockInvalidate).not.toHaveBeenCalled();

      mockEnqueue.mockClear();
      mockEmit.mockClear();
      const second = await expectJson<{ changed: number }>(
        await callRouteWithParams(POST, { id: REREAD }, { method: "POST" }),
      );
      expect(second).toEqual({ changed: 0 });
      expect(mockEnqueue).not.toHaveBeenCalled();
      expect(mockEmit).not.toHaveBeenCalled();
    });

    it("does not enqueue over a slice that is backing off", async () => {
      const user = await createTestUser();
      setMockSession({ isLoggedIn: true, userId: user.id });
      const server = await createTestServer(user.id);
      await getTestPrisma().mediaServer.update({
        where: { id: server.id },
        data: { tracearrServerId: "trr-1", tracearrBackfillComplete: true },
      });
      mockIsRetrying.mockResolvedValueOnce(true);

      const body = await expectJson<{ changed: number }>(
        await callRouteWithParams(POST, { id: REREAD }, { method: "POST" }),
      );
      expect(body).toEqual({ changed: 1 });
      expect(mockEnqueue).not.toHaveBeenCalled();
      expect((await walkState(server.id)).tracearrBackfillComplete).toBe(false);
    });
  });
});
