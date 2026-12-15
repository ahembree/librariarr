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

// Redirect prisma to test database
vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { mockInvalidateMediaCaches } = vi.hoisted(() => ({
  mockInvalidateMediaCaches: vi.fn(),
}));
vi.mock("@/lib/cache/invalidate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cache/invalidate")>()),
  invalidateMediaCaches: mockInvalidateMediaCaches,
}));

const { mockTestConnection } = vi.hoisted(() => ({
  mockTestConnection: vi.fn(),
}));
vi.mock("@/lib/media-server/factory", () => ({
  createMediaServerClient: vi.fn(() => ({ testConnection: mockTestConnection })),
}));

// Import route handlers AFTER mocks
import { PUT } from "@/app/api/servers/[id]/route";
import {
  beginTracearrImport,
  endTracearrImport,
  getTracearrImportActivity,
  recordTracearrImportPage,
} from "@/lib/sync/tracearr-import-activity";

const TRACEARR_SERVER_A = "3f6f0d1e-0000-4000-8000-00000000000a";
const TRACEARR_SERVER_B = "3f6f0d1e-0000-4000-8000-00000000000b";

describe("PUT /api/servers/[id] — Tracearr mapping", () => {
  const prisma = getTestPrisma();

  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
    vi.clearAllMocks();
    mockTestConnection.mockResolvedValue({ ok: true, serverName: "Test Server" });
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  /** Give a server one library, one item and `count` stored watch-history rows. */
  async function seedWatchHistory(mediaServerId: string, count = 2) {
    const library = await createTestLibrary(mediaServerId);
    const item = await createTestMediaItem(library.id);
    await prisma.watchHistory.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        mediaItemId: item.id,
        mediaServerId,
        serverUsername: `viewer-${i}`,
        watchedAt: new Date("2026-01-01T00:00:00Z"),
      })),
    });
    return item;
  }

  const countHistory = (mediaServerId: string) =>
    prisma.watchHistory.count({ where: { mediaServerId } });

  const putMapping = (serverId: string, body: Record<string, unknown>) =>
    callRouteWithParams(
      PUT,
      { id: serverId },
      { url: `/api/servers/${serverId}`, method: "PUT", body }
    );

  it("drops the live readout's figures from the old mapping's walk", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    await prisma.mediaServer.update({ where: { id: server.id }, data: { tracearrServerId: TRACEARR_SERVER_A } });
    setMockSession({ userId: user.id, isLoggedIn: true });

    const old = beginTracearrImport(server.id, user.id, { continuesBackfill: true });
    recordTracearrImportPage(old, { pass: "backfill", pages: 40, imported: 3900, oldestReached: null });
    endTracearrImport(old, { backfillContinues: true });

    await expectJson(await putMapping(server.id, { tracearrServerId: TRACEARR_SERVER_B }), 200);

    const next = beginTracearrImport(server.id, user.id, { continuesBackfill: true });
    try {
      expect(getTracearrImportActivity(server.id)).toMatchObject({ pages: 0, imported: 0 });
    } finally {
      endTracearrImport(next);
    }
  });

  it("links a previously-native server and wipes its stored watch history", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    await seedWatchHistory(server.id, 3);
    setMockSession({ userId: user.id, isLoggedIn: true });

    const response = await putMapping(server.id, { tracearrServerId: TRACEARR_SERVER_A });
    const body = await expectJson<{ server: { tracearrServerId: string | null } }>(response, 200);
    expect(body.server.tracearrServerId).toBe(TRACEARR_SERVER_A);

    const updated = await prisma.mediaServer.findUnique({ where: { id: server.id } });
    expect(updated!.tracearrServerId).toBe(TRACEARR_SERVER_A);
    // Emptied, so no longer established until the new source refills it.
    expect(updated!.watchHistorySyncedAt).toBeNull();
    expect(await countHistory(server.id)).toBe(0);
    expect(mockInvalidateMediaCaches).toHaveBeenCalledOnce();
    // A mapping change alone sends nothing to the media server.
    expect(mockTestConnection).not.toHaveBeenCalled();
  });

  it("unlinking with null reverts to native history and wipes the Tracearr rows", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    await prisma.mediaServer.update({
      where: { id: server.id },
      data: { tracearrServerId: TRACEARR_SERVER_A },
    });
    await seedWatchHistory(server.id, 2);
    setMockSession({ userId: user.id, isLoggedIn: true });

    const response = await putMapping(server.id, { tracearrServerId: null });
    const body = await expectJson<{ server: { tracearrServerId: string | null } }>(response, 200);
    expect(body.server.tracearrServerId).toBeNull();

    const updated = await prisma.mediaServer.findUnique({ where: { id: server.id } });
    expect(updated!.tracearrServerId).toBeNull();
    expect(await countHistory(server.id)).toBe(0);
    expect(mockInvalidateMediaCaches).toHaveBeenCalledOnce();
  });

  it("re-pointing to a different Tracearr server wipes the previous server's rows", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    await prisma.mediaServer.update({
      where: { id: server.id },
      data: { tracearrServerId: TRACEARR_SERVER_A },
    });
    await seedWatchHistory(server.id, 2);
    setMockSession({ userId: user.id, isLoggedIn: true });

    const response = await putMapping(server.id, { tracearrServerId: TRACEARR_SERVER_B });
    const body = await expectJson<{ server: { tracearrServerId: string | null } }>(response, 200);
    expect(body.server.tracearrServerId).toBe(TRACEARR_SERVER_B);
    expect(await countHistory(server.id)).toBe(0);
  });

  it("sending the same mapping again is a no-op that does not wipe history", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    await prisma.mediaServer.update({
      where: { id: server.id },
      data: { tracearrServerId: TRACEARR_SERVER_A },
    });
    await seedWatchHistory(server.id, 2);
    setMockSession({ userId: user.id, isLoggedIn: true });

    const response = await putMapping(server.id, { tracearrServerId: TRACEARR_SERVER_A });
    await expectJson(response, 200);

    expect(await countHistory(server.id)).toBe(2);
    expect(mockInvalidateMediaCaches).not.toHaveBeenCalled();
  });

  it("sending an empty string normalises to null and unlinks", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    await prisma.mediaServer.update({
      where: { id: server.id },
      data: { tracearrServerId: TRACEARR_SERVER_A },
    });
    await seedWatchHistory(server.id, 2);
    setMockSession({ userId: user.id, isLoggedIn: true });

    const response = await putMapping(server.id, { tracearrServerId: "" });
    const body = await expectJson<{ server: { tracearrServerId: string | null } }>(response, 200);
    expect(body.server.tracearrServerId).toBeNull();
    expect(await countHistory(server.id)).toBe(0);
  });

  it("sending an empty string on an already-native server is a no-op", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    await seedWatchHistory(server.id, 2);
    setMockSession({ userId: user.id, isLoggedIn: true });

    const response = await putMapping(server.id, { tracearrServerId: "" });
    await expectJson(response, 200);

    expect(await countHistory(server.id)).toBe(2);
    expect(mockInvalidateMediaCaches).not.toHaveBeenCalled();
  });

  it("omitting the field leaves both the mapping and the history untouched", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    await prisma.mediaServer.update({
      where: { id: server.id },
      data: { tracearrServerId: TRACEARR_SERVER_A },
    });
    await seedWatchHistory(server.id, 2);
    setMockSession({ userId: user.id, isLoggedIn: true });

    const response = await putMapping(server.id, { externalUrl: "https://plex.example.com" });
    await expectJson(response, 200);

    const updated = await prisma.mediaServer.findUnique({ where: { id: server.id } });
    expect(updated!.tracearrServerId).toBe(TRACEARR_SERVER_A);
    expect(await countHistory(server.id)).toBe(2);
    expect(mockInvalidateMediaCaches).not.toHaveBeenCalled();
  });

  it("a url-only edit leaves the mapping and the history alone", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    await prisma.mediaServer.update({
      where: { id: server.id },
      data: { tracearrServerId: TRACEARR_SERVER_A },
    });
    await seedWatchHistory(server.id, 2);
    // A new URL for a Plex server keeping its token needs a recent sign-in.
    setMockSession({ userId: user.id, isLoggedIn: true, authenticatedAt: Date.now() });

    const response = await putMapping(server.id, { url: "http://plex.test:32401" });
    await expectJson(response, 200);

    const updated = await prisma.mediaServer.findUnique({ where: { id: server.id } });
    expect(updated!.url).toBe("http://plex.test:32401");
    expect(updated!.tracearrServerId).toBe(TRACEARR_SERVER_A);
    expect(await countHistory(server.id)).toBe(2);
    expect(mockTestConnection).toHaveBeenCalledOnce();
  });

  it("does not touch another server's watch history on a mapping change", async () => {
    const user = await createTestUser();
    const switched = await createTestServer(user.id, { name: "Switched" });
    const untouched = await createTestServer(user.id, { name: "Untouched" });
    await seedWatchHistory(switched.id, 2);
    await seedWatchHistory(untouched.id, 3);
    setMockSession({ userId: user.id, isLoggedIn: true });

    const response = await putMapping(switched.id, { tracearrServerId: TRACEARR_SERVER_A });
    await expectJson(response, 200);

    expect(await countHistory(switched.id)).toBe(0);
    expect(await countHistory(untouched.id)).toBe(3);
  });

  it("refuses a Tracearr server another media server already uses, and wipes nothing", async () => {
    // One Tracearr server's plays joined against a second server's rating keys
    // land on unrelated items there.
    const user = await createTestUser();
    const first = await createTestServer(user.id, { name: "First" });
    const second = await createTestServer(user.id, { name: "Second" });
    await prisma.mediaServer.update({
      where: { id: first.id },
      data: { tracearrServerId: TRACEARR_SERVER_A },
    });
    await seedWatchHistory(second.id, 2);
    setMockSession({ userId: user.id, isLoggedIn: true });

    const response = await putMapping(second.id, { tracearrServerId: TRACEARR_SERVER_A });
    const body = await expectJson<{ error: string; detail: string }>(response, 409);
    expect(body).toEqual({
      error: "Tracearr server already in use",
      detail: 'That Tracearr server is already the watch-history source for "First".',
    });

    const stored = await prisma.mediaServer.findUnique({ where: { id: second.id } });
    expect(stored!.tracearrServerId).toBeNull();
    expect(await countHistory(second.id)).toBe(2);
  });

  it("withdraws the established marker in the same write that switches the source", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id, {
      tracearrServerId: TRACEARR_SERVER_A,
      watchHistorySyncedAt: new Date("2026-01-01T00:00:00Z"),
    });
    await seedWatchHistory(server.id, 2);
    setMockSession({ userId: user.id, isLoggedIn: true });

    const response = await putMapping(server.id, { tracearrServerId: null });
    await expectJson(response, 200);

    const stored = await prisma.mediaServer.findUnique({ where: { id: server.id } });
    expect(stored!.watchHistorySyncedAt).toBeNull();
  });

  // `tracearrBackfillComplete` is the one piece of import state the WatchHistory
  // rows cannot re-derive: Tracearr returns plays newest-first, so the forward
  // watermark MAX(watchedAt) is set by the FIRST page imported and says nothing
  // about how far back the walk actually got. The flag is what stops the
  // importer from re-walking the whole (possibly years-deep) history on every
  // run — which means a stale `true` is silently destructive: it tells the next
  // import "already fully walked, just fetch new plays", so everything older
  // than the switch is never imported at all, with no error anywhere. Because a
  // mapping change wipes the very rows the flag describes, the two must be reset
  // together or the flag outlives its evidence.
  describe("persisted backfill state", () => {
    const setBackfillComplete = (serverId: string, complete = true) =>
      prisma.mediaServer.update({
        where: { id: serverId },
        data: { tracearrBackfillComplete: complete },
      });

    const readServer = (serverId: string) =>
      prisma.mediaServer.findUniqueOrThrow({ where: { id: serverId } });

    it("defaults to false for a newly created server", async () => {
      const user = await createTestUser();
      // Created without the field (the test factory always sets it), so this
      // reads the column default rather than the factory's.
      const server = await prisma.mediaServer.create({
        data: { userId: user.id, type: "PLEX", name: "Fresh", url: "http://plex.test:32400", accessToken: "tok" },
      });

      // Migration 0016 adds the column `NOT NULL DEFAULT false`, deliberately:
      // an unbackfilled server re-walks (idempotent upsert — costs time, not
      // correctness), whereas defaulting true would permanently skip history.
      expect((await readServer(server.id)).tracearrBackfillComplete).toBe(false);
    });

    it("linking a server to Tracearr resets a completed backfill and wipes the rows", async () => {
      const user = await createTestUser();
      const server = await createTestServer(user.id);
      // A server that carried a completed backfill from an earlier mapping —
      // the residue this reset exists to clear.
      await setBackfillComplete(server.id);
      await seedWatchHistory(server.id, 3);
      setMockSession({ userId: user.id, isLoggedIn: true });

      const response = await putMapping(server.id, { tracearrServerId: TRACEARR_SERVER_A });
      await expectJson(response, 200);

      // Both halves matter, and they have to move together: the rows are gone,
      // so a surviving `true` would claim a fully-walked history for a server
      // with zero stored plays.
      const updated = await readServer(server.id);
      expect(updated.tracearrServerId).toBe(TRACEARR_SERVER_A);
      expect(updated.tracearrBackfillComplete).toBe(false);
      expect(await countHistory(server.id)).toBe(0);
    });

    it("re-pointing to a different Tracearr server resets a completed backfill", async () => {
      const user = await createTestUser();
      const server = await createTestServer(user.id);
      await prisma.mediaServer.update({
        where: { id: server.id },
        data: { tracearrServerId: TRACEARR_SERVER_A, tracearrBackfillComplete: true },
      });
      await seedWatchHistory(server.id, 2);
      setMockSession({ userId: user.id, isLoggedIn: true });

      const response = await putMapping(server.id, { tracearrServerId: TRACEARR_SERVER_B });
      await expectJson(response, 200);

      // Tracearr -> Tracearr is the easiest transition to overlook (the source
      // is still "Tracearr"), but B's history is a different dataset entirely:
      // being fully walked on A says nothing about B.
      const updated = await readServer(server.id);
      expect(updated.tracearrServerId).toBe(TRACEARR_SERVER_B);
      expect(updated.tracearrBackfillComplete).toBe(false);
      expect(await countHistory(server.id)).toBe(0);
    });

    it("a mapping change drops an unfinished forward window of the old source", async () => {
      const user = await createTestUser();
      const server = await createTestServer(user.id);
      await prisma.mediaServer.update({
        where: { id: server.id },
        data: {
          tracearrServerId: TRACEARR_SERVER_A,
          tracearrBackfillComplete: true,
          tracearrForwardResumeAt: new Date("2026-01-01T00:00:00Z"),
        },
      });
      setMockSession({ userId: user.id, isLoggedIn: true });

      const response = await putMapping(server.id, { tracearrServerId: TRACEARR_SERVER_B });
      await expectJson(response, 200);

      // A point in A's archive, carried over, would drag B's first catch-up
      // back to it — and keep B's history from counting as established until
      // a catch-up walked all the way there.
      expect((await readServer(server.id)).tracearrForwardResumeAt).toBeNull();
    });

    it("clearing the mapping resets a completed backfill", async () => {
      const user = await createTestUser();
      const server = await createTestServer(user.id);
      await prisma.mediaServer.update({
        where: { id: server.id },
        data: { tracearrServerId: TRACEARR_SERVER_A, tracearrBackfillComplete: true },
      });
      await seedWatchHistory(server.id, 2);
      setMockSession({ userId: user.id, isLoggedIn: true });

      const response = await putMapping(server.id, { tracearrServerId: null });
      await expectJson(response, 200);

      // Going back to native history also wipes the rows, so the flag has to
      // fall with them — otherwise re-linking to Tracearr later would inherit a
      // "complete" backfill over an empty table.
      const updated = await readServer(server.id);
      expect(updated.tracearrServerId).toBeNull();
      expect(updated.tracearrBackfillComplete).toBe(false);
      expect(await countHistory(server.id)).toBe(0);
    });

    it("re-saving the same mapping keeps the completed backfill and the rows", async () => {
      const user = await createTestUser();
      const server = await createTestServer(user.id);
      await prisma.mediaServer.update({
        where: { id: server.id },
        data: { tracearrServerId: TRACEARR_SERVER_A, tracearrBackfillComplete: true },
      });
      await seedWatchHistory(server.id, 2);
      setMockSession({ userId: user.id, isLoggedIn: true });

      const response = await putMapping(server.id, { tracearrServerId: TRACEARR_SERVER_A });
      await expectJson(response, 200);

      // The reset is keyed on an actual *change*, not on the field being
      // present. Saving the server form again (a URL tweak, a token rotation)
      // re-sends the unchanged mapping; resetting there would silently kick off
      // a full multi-hour re-walk of a years-deep history on every save.
      const updated = await readServer(server.id);
      expect(updated.tracearrBackfillComplete).toBe(true);
      expect(await countHistory(server.id)).toBe(2);
    });

    it("omitting tracearrServerId leaves the completed backfill and the rows untouched", async () => {
      const user = await createTestUser();
      const server = await createTestServer(user.id);
      await prisma.mediaServer.update({
        where: { id: server.id },
        data: { tracearrServerId: TRACEARR_SERVER_A, tracearrBackfillComplete: true },
      });
      await seedWatchHistory(server.id, 2);
      setMockSession({ userId: user.id, isLoggedIn: true });

      const response = await putMapping(server.id, { externalUrl: "https://plex.example.com" });
      await expectJson(response, 200);

      // `undefined` means the client never sent the field — an unrelated edit
      // must not touch import state at all.
      const updated = await readServer(server.id);
      expect(updated.externalUrl).toBe("https://plex.example.com");
      expect(updated.tracearrServerId).toBe(TRACEARR_SERVER_A);
      expect(updated.tracearrBackfillComplete).toBe(true);
      expect(await countHistory(server.id)).toBe(2);
    });
  });

  it("returns 401 without auth", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    await seedWatchHistory(server.id, 2);

    const response = await putMapping(server.id, { tracearrServerId: TRACEARR_SERVER_A });
    const body = await expectJson<{ error: string }>(response, 401);
    expect(body.error).toBe("Unauthorized");

    // The wipe sits behind the ownership check, so nothing was deleted.
    expect(await countHistory(server.id)).toBe(2);
  });

  it("returns 404 for a server that does not exist and wipes nothing", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    await seedWatchHistory(server.id, 2);
    setMockSession({ userId: user.id, isLoggedIn: true });

    const response = await putMapping("nonexistent", { tracearrServerId: TRACEARR_SERVER_A });
    const body = await expectJson<{ error: string }>(response, 404);
    expect(body.error).toBe("Server not found");

    const untouched = await prisma.mediaServer.findUnique({ where: { id: server.id } });
    expect(untouched!.tracearrServerId).toBeNull();
    expect(await countHistory(server.id)).toBe(2);
  });
});
