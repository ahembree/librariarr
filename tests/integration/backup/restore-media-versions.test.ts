/**
 * A restore of a full backup taken before versions were stored queues every
 * restored item for the next full sync, which would otherwise read each as
 * unchanged and never store its versions. The real backup and restore against
 * the real database.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { gunzipSync, gzipSync } from "zlib";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { createTestUser, createTestServer, createTestLibrary, createTestMediaItem } from "../../setup/test-helpers";

const backupDir = await fs.mkdtemp(path.join(os.tmpdir(), "librariarr-backup-"));
process.env.BACKUP_DIR = backupDir;

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/cache/invalidate", () => ({ invalidateMediaCaches: vi.fn() }));

const { createBackup, restoreBackup } = await import("@/lib/backup/backup-service");

const prisma = getTestPrisma();
const READ = new Date("2025-06-01T00:00:00.000Z");

async function seed() {
  const user = await createTestUser();
  const server = await createTestServer(user.id, { type: "JELLYFIN" });
  const library = await createTestLibrary(server.id, { type: "MOVIE" });
  const row = await createTestMediaItem(library.id, { type: "MOVIE" });
  await prisma.mediaItem.update({ where: { id: row.id }, data: { serverUpdatedAt: READ } });
  const version = await prisma.mediaVersion.create({ data: { mediaItemId: row.id, position: 0 } });
  await prisma.mediaPart.create({ data: { versionId: version.id, position: 0, size: BigInt(5_000_000_000) } });
  return row;
}

/** Rewrites a backup file as the version before versions were stored: no version or part tables. */
async function stripVersionTables(filename: string) {
  const file = path.join(backupDir, filename);
  const backup = JSON.parse(gunzipSync(await fs.readFile(file)).toString("utf-8"));
  delete backup.data.mediaVersion;
  delete backup.data.mediaPart;
  delete backup.metadata.tables?.mediaVersion;
  delete backup.metadata.tables?.mediaPart;
  await fs.writeFile(file, gzipSync(Buffer.from(JSON.stringify(backup), "utf-8")));
}

const stamp = async (row: { id: string }) =>
  (await prisma.mediaItem.findUniqueOrThrow({ where: { id: row.id } })).serverUpdatedAt;

beforeEach(async () => {
  await cleanDatabase();
});

afterAll(async () => {
  await cleanDatabase();
  await disconnectTestDb();
  await fs.rm(backupDir, { recursive: true, force: true });
});

describe("restoring a full backup and media versions", () => {
  it("queues every restored item when the backup predates versions", async () => {
    const row = await seed();
    const filename = await createBackup(undefined, false);
    await stripVersionTables(filename);

    await restoreBackup(filename);

    expect(await stamp(row)).toBeNull();
    expect(await prisma.mediaVersion.count()).toBe(0);
  });

  it("restores the versions and parts of a backup that holds them, as they were", async () => {
    const row = await seed();
    const filename = await createBackup(undefined, false);

    await restoreBackup(filename);

    expect(await stamp(row)).toEqual(READ);
    const parts = await prisma.mediaPart.findMany({ include: { version: true } });
    expect(parts).toHaveLength(1);
    expect(parts[0].size).toBe(BigInt(5_000_000_000));
    expect(parts[0].version.mediaItemId).toBe(row.id);
  });
});
