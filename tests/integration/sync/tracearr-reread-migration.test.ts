import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { createTestUser, createTestServer, createTestLibrary, createTestMediaItem } from "../../setup/test-helpers";

// Migration 0039 restarts every Tracearr-mapped server's archive walk once, so
// plays an earlier version's matching dropped are read again on upgrade. The
// test database is built by `db push`, which never runs migration SQL, so the
// file is run here as `migrate deploy` would run it.
const MIGRATION = readFileSync(
  join(process.cwd(), "prisma/migrations/0039_tracearr_reread_history/migration.sql"),
  "utf8",
);

async function runMigration() {
  await getTestPrisma().$executeRawUnsafe(MIGRATION);
}

describe("migration 0039_tracearr_reread_history", () => {
  beforeEach(async () => {
    await cleanDatabase();
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  it("restarts every mapped server's walk from now, keeps its plays, and leaves native servers alone", async () => {
    const prisma = getTestPrisma();
    const user = await createTestUser();
    const finished = await createTestServer(user.id, { name: "Server A" });
    const walking = await createTestServer(user.id, { name: "Server B" });
    const native = await createTestServer(user.id, { name: "Server C" });
    const old = new Date("2024-01-01T00:00:00Z");
    const syncedAt = new Date("2026-01-01T00:00:00Z");
    await prisma.mediaServer.update({
      where: { id: finished.id },
      data: {
        tracearrServerId: "trr-1",
        tracearrBackfillComplete: true,
        tracearrBackfillCursorAt: old,
        tracearrForwardResumeAt: old,
        tracearrOldestPlayAt: old,
        watchHistorySyncedAt: syncedAt,
      },
    });
    await prisma.mediaServer.update({
      where: { id: walking.id },
      data: { tracearrServerId: "trr-2", tracearrBackfillComplete: false, tracearrBackfillCursorAt: old },
    });
    await prisma.mediaServer.update({
      where: { id: native.id },
      data: { tracearrBackfillComplete: true, tracearrBackfillCursorAt: old },
    });
    const movie = await createTestMediaItem((await createTestLibrary(finished.id)).id);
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
    await runMigration();
    const after = Date.now();

    for (const id of [finished.id, walking.id]) {
      const row = await prisma.mediaServer.findUniqueOrThrow({ where: { id } });
      expect(row.tracearrBackfillComplete).toBe(false);
      expect(row.tracearrForwardResumeAt).toBeNull();
      // Written in UTC, as Prisma reads it back: within the run, not hours off.
      expect(row.tracearrBackfillCursorAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
      expect(row.tracearrBackfillCursorAt!.getTime()).toBeLessThanOrEqual(after + 1000);
    }
    const kept = await prisma.mediaServer.findUniqueOrThrow({ where: { id: finished.id } });
    expect(kept.watchHistorySyncedAt).toEqual(syncedAt);
    expect(kept.tracearrOldestPlayAt).toEqual(old);
    expect(await prisma.watchHistory.count({ where: { mediaServerId: finished.id } })).toBe(1);

    const untouched = await prisma.mediaServer.findUniqueOrThrow({ where: { id: native.id } });
    expect(untouched.tracearrBackfillComplete).toBe(true);
    expect(untouched.tracearrBackfillCursorAt).toEqual(old);
  });

  it("writes the cursor in UTC whatever the session time zone", async () => {
    const prisma = getTestPrisma();
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    await prisma.mediaServer.update({
      where: { id: server.id },
      data: { tracearrServerId: "trr-1", tracearrBackfillComplete: true },
    });

    const before = Date.now();
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE 'Pacific/Kiritimati'`);
      await tx.$executeRawUnsafe(MIGRATION);
    });
    const row = await prisma.mediaServer.findUniqueOrThrow({ where: { id: server.id } });
    expect(Math.abs(row.tracearrBackfillCursorAt!.getTime() - before)).toBeLessThan(60_000);
  });
});
