/**
 * A restore either replaces the whole database or changes none of it, one
 * runs at a time, and its error events never carry database internals.
 *
 * Five concurrent restores of one file once deadlocked on their TRUNCATEs
 * (SQLSTATE 40P01), and the stream sent the browser the raw Prisma error —
 * `prisma.$executeRawUnsafe()`, the SQLSTATE and the table. Restore now
 * validates the whole file before touching anything, runs as one transaction
 * retried on a deadlock, holds an advisory lock, and streams only
 * app-written messages.
 *
 * Real createBackup → POST /api/backup/restore → restoreBackup against the
 * test database.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { gunzipSync, gzipSync } from "zlib";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { setMockSession } from "../../setup/mock-session";
import {
  callRoute,
  createTestLibrary,
  createTestMediaItem,
  createTestRuleSet,
  createTestServer,
  createTestUser,
} from "../../setup/test-helpers";

const backupDir = await fs.mkdtemp(path.join(os.tmpdir(), "librariarr-restore-safety-"));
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
// The real one empties the worker's artwork cache directory.
vi.mock("@/lib/image-cache/image-cache", () => ({ clearImageCache: vi.fn(async () => {}) }));

// Failure injection inside the restore's transaction: the Tracearr walk
// restart is its last step, after every TRUNCATE and insert.
const inject = vi.hoisted(() => ({ deadlocks: 0 as number }));
vi.mock("@/lib/media/watch-evidence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/media/watch-evidence")>();
  const { Prisma } = await import("@/generated/prisma/client");
  return {
    ...actual,
    restartTracearrBackfillWithoutPlays: vi.fn(async (...args: Parameters<typeof actual.restartTracearrBackfillWithoutPlays>) => {
      if (inject.deadlocks > 0) {
        inject.deadlocks--;
        // The error the incident streamed, as Prisma raises it.
        throw new Prisma.PrismaClientKnownRequestError(
          "Failed to clear table logEntry: Invalid `prisma.$executeRawUnsafe()` invocation:\n\n" +
            "Raw query failed. Code: `40P01`. Message: `deadlock detected`",
          { code: "P2010", clientVersion: "test", meta: { code: "40P01", message: "deadlock detected" } },
        );
      }
      return actual.restartTracearrBackfillWithoutPlays(...args);
    }),
  };
});

const { POST } = await import("@/app/api/backup/restore/route");
const { createBackup, restoreBackup, BACKUP_TABLE_ORDER, BACKUP_EXCLUDED_TABLES, SETUP_ALREADY_COMPLETED_MESSAGE } =
  await import("@/lib/backup/backup-service");
const { RestoreError, RESTORE_FAILED_UNCHANGED_MESSAGE, BACKUP_CORRUPT_MESSAGE } = await import(
  "@/lib/backup/restore-errors"
);
const { RESTORE_ADVISORY_LOCK_KEY, RESTORE_IN_PROGRESS_MESSAGE } = await import("@/lib/backup/restore-lock");
const { restartTracearrBackfillWithoutPlays } = await import("@/lib/media/watch-evidence");

const prisma = getTestPrisma();
const ALL_TABLES = [...BACKUP_TABLE_ORDER, ...BACKUP_EXCLUDED_TABLES];

beforeEach(async () => {
  await cleanDatabase();
  inject.deadlocks = 0;
});

afterAll(async () => {
  await cleanDatabase();
  await disconnectTestDb();
  await fs.rm(backupDir, { recursive: true, force: true });
});

type StreamEvent = { type: string; message?: string; phase?: string };

async function restoreThroughRoute(userId: string, filename: string): Promise<StreamEvent[]> {
  setMockSession({ userId, isLoggedIn: true, authenticatedAt: Date.now() });
  const response = await callRoute(POST, { url: "/api/backup/restore", method: "POST", body: { filename } });
  expect(response.status).toBe(200);
  return (await response.text())
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as StreamEvent);
}

/** Row count of every table the app has, backed up or not. */
async function rowCounts(): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of ALL_TABLES) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    counts[table] = await (prisma as any)[table].count();
  }
  return counts;
}

/** A client error event names no table, no Prisma call and no SQLSTATE. */
function expectNoInternals(events: StreamEvent[]) {
  const errors = events.filter((event) => event.type === "error");
  expect(errors.length).toBeGreaterThan(0);
  for (const { message = "" } of errors) {
    expect(message).not.toMatch(/prisma/i);
    expect(message).not.toMatch(/executeRaw/i);
    expect(message).not.toMatch(/\b(40P01|40001|P\d{4})\b|SQLSTATE|deadlock/i);
    for (const table of ALL_TABLES) {
      const dbName = table.charAt(0).toUpperCase() + table.slice(1);
      expect(message).not.toMatch(new RegExp(`\\b(${table}|${dbName})\\b`, "i"));
    }
  }
}

/** The admin, settings, one server and a rule set; returns the admin. */
async function seed(name: string) {
  const user = await createTestUser({ username: name });
  await prisma.appSettings.create({ data: { userId: user.id } });
  const server = await createTestServer(user.id, { name: `${name}-server` });
  const library = await createTestLibrary(server.id);
  await createTestMediaItem(library.id, { title: `${name}-movie` });
  await createTestRuleSet(user.id, { name: `${name}-rules` });
  return user;
}

async function rewriteBackup(filename: string, edit: (backup: { metadata: Record<string, unknown>; data: Record<string, unknown[]> }) => void) {
  const file = path.join(backupDir, filename);
  const backup = JSON.parse(gunzipSync(await fs.readFile(file)).toString("utf-8"));
  edit(backup);
  const edited = `librariarr-backup-edited-${Date.now()}.json.gz`;
  await fs.writeFile(path.join(backupDir, edited), gzipSync(JSON.stringify(backup)));
  return edited;
}

describe("restore of a valid backup", () => {
  it("replaces every table with the file's rows, the old data gone", async () => {
    const original = await seed("original");
    const filename = await createBackup(undefined, false);
    const fileRows = JSON.parse(gunzipSync(await fs.readFile(path.join(backupDir, filename))).toString("utf-8")).data;

    // State after the backup, which the restore must replace.
    await cleanDatabase();
    const later = await seed("later");

    const events = await restoreThroughRoute(later.id, filename);
    expect(events.at(-1)).toEqual({ type: "complete" });

    for (const table of BACKUP_TABLE_ORDER) {
      // The restore archives and replaces the logs: the table holds the file's rows.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect({ table, count: await (prisma as any)[table].count() }).toEqual({
        table,
        count: (fileRows[table] ?? []).length,
      });
    }
    expect(await prisma.user.findMany({ select: { id: true } })).toEqual([{ id: original.id }]);
    expect(await prisma.mediaServer.findMany({ select: { name: true } })).toEqual([{ name: "original-server" }]);
    expect(await prisma.ruleSet.findMany({ select: { name: true } })).toEqual([{ name: "original-rules" }]);
    expect(await prisma.mediaItem.findMany({ select: { title: true } })).toEqual([{ title: "original-movie" }]);
  });
});

describe("restore of a corrupt or invalid backup changes nothing", () => {
  const cases: Array<[string, (filename: string) => Promise<string>, string]> = [
    [
      "a truncated file",
      async (filename) => {
        const bytes = await fs.readFile(path.join(backupDir, filename));
        const cut = "librariarr-backup-truncated.json.gz";
        await fs.writeFile(path.join(backupDir, cut), bytes.subarray(0, Math.floor(bytes.length / 2)));
        return cut;
      },
      BACKUP_CORRUPT_MESSAGE,
    ],
    [
      "a file that is not JSON",
      async () => {
        const bad = "librariarr-backup-notjson.json.gz";
        await fs.writeFile(path.join(backupDir, bad), gzipSync("{ not json"));
        return bad;
      },
      BACKUP_CORRUPT_MESSAGE,
    ],
    [
      "a table whose rows disagree with the metadata",
      (filename) => rewriteBackup(filename, (backup) => {
        backup.data.mediaServer = [];
      }),
      BACKUP_CORRUPT_MESSAGE,
    ],
    [
      "a table that is not a list",
      (filename) => rewriteBackup(filename, (backup) => {
        (backup.data as Record<string, unknown>).ruleSet = { oops: true };
      }),
      BACKUP_CORRUPT_MESSAGE,
    ],
    [
      "an unsupported format version",
      (filename) => rewriteBackup(filename, (backup) => {
        backup.metadata.version = 99;
      }),
      "This backup's format is not supported by this version of Librariarr.",
    ],
    [
      "a backup with no account",
      (filename) => rewriteBackup(filename, (backup) => {
        backup.data.user = [];
        (backup.metadata.tables as Record<string, number>).user = 0;
      }),
      "The backup holds no account — restoring it would leave no way to sign in.",
    ],
  ];

  for (const [label, make, message] of cases) {
    it(`refuses ${label} before touching the database`, async () => {
      const user = await seed("live");
      const filename = await make(await createBackup(undefined, false));
      await prisma.logEntry.create({ data: { level: "INFO", source: "test", message: "kept" } });
      const before = await rowCounts();

      const events = await restoreThroughRoute(user.id, filename);

      expect(events.at(-1)).toEqual({ type: "error", message });
      expect(events.some((event) => event.phase === "truncate")).toBe(false);
      expectNoInternals(events);
      expect(await rowCounts()).toEqual(before);
      expect(await prisma.mediaServer.findMany({ select: { name: true } })).toEqual([{ name: "live-server" }]);
    });
  }
});

describe("a failure inside the restore's transaction", () => {
  it("rolls back whole, streams only the generic error, and a later restore succeeds", async () => {
    const original = await seed("original");
    const filename = await createBackup(undefined, false);
    await cleanDatabase();
    const live = await seed("live");
    const before = await rowCounts();

    // Every attempt deadlocks after the TRUNCATEs and inserts.
    inject.deadlocks = Number.MAX_SAFE_INTEGER;
    const events = await restoreThroughRoute(live.id, filename);

    expect(events.at(-1)).toEqual({ type: "error", message: RESTORE_FAILED_UNCHANGED_MESSAGE });
    expectNoInternals(events);
    // Retried, bounded: three attempts in all.
    expect(restartTracearrBackfillWithoutPlays).toHaveBeenCalledTimes(3);
    expect(events.filter((event) => event.message?.startsWith("The database was busy"))).toHaveLength(2);
    expect(await rowCounts()).toEqual(before);
    expect(await prisma.user.findMany({ select: { id: true } })).toEqual([{ id: live.id }]);
    expect(await prisma.mediaServer.findMany({ select: { name: true } })).toEqual([{ name: "live-server" }]);

    // The database is as it was, so the restore can simply be run again.
    inject.deadlocks = 0;
    const retried = await restoreThroughRoute(live.id, filename);
    expect(retried.at(-1)).toEqual({ type: "complete" });
    expect(await prisma.user.findMany({ select: { id: true } })).toEqual([{ id: original.id }]);
    expect(await prisma.mediaServer.findMany({ select: { name: true } })).toEqual([{ name: "original-server" }]);
  });

  it("retries a deadlock on its own and completes", async () => {
    const original = await seed("original");
    const filename = await createBackup(undefined, false);
    await cleanDatabase();
    const live = await seed("live");

    inject.deadlocks = 1;
    const events = await restoreThroughRoute(live.id, filename);

    expect(events.at(-1)).toEqual({ type: "complete" });
    expect(restartTracearrBackfillWithoutPlays).toHaveBeenCalledTimes(2);
    expect(await prisma.user.findMany({ select: { id: true } })).toEqual([{ id: original.id }]);
    expect(await prisma.mediaServer.findMany({ select: { name: true } })).toEqual([{ name: "original-server" }]);
    expect(await prisma.ruleSet.findMany({ select: { name: true } })).toEqual([{ name: "original-rules" }]);
  });

  it("rolls back when a key table would not hold every row of the file", async () => {
    const live = await seed("live");
    // The same server twice: the second insert is skipped as a duplicate.
    const filename = await rewriteBackup(await createBackup(undefined, true), (backup) => {
      backup.data.mediaServer = [backup.data.mediaServer[0], backup.data.mediaServer[0]];
      (backup.metadata.tables as Record<string, number>).mediaServer = 2;
    });
    const before = await rowCounts();

    const events = await restoreThroughRoute(live.id, filename);

    expect(events.at(-1)).toEqual({ type: "error", message: RESTORE_FAILED_UNCHANGED_MESSAGE });
    expectNoInternals(events);
    expect(await rowCounts()).toEqual(before);
  });
});

describe("one restore at a time", () => {
  it("refuses a restore while another holds the advisory lock, leaving the database alone", async () => {
    const user = await seed("live");
    const filename = await createBackup(undefined, false);
    await prisma.mediaServer.updateMany({ data: { name: "changed-after-backup" } });
    const before = await rowCounts();

    let releaseHolder!: () => void;
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const holder = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RESTORE_ADVISORY_LOCK_KEY})`;
      held();
      await new Promise<void>((resolve) => (releaseHolder = resolve));
    });
    await holding;

    try {
      const failure = await restoreBackup(filename).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(RestoreError);
      expect((failure as Error).message).toBe(RESTORE_IN_PROGRESS_MESSAGE);
      expect(await rowCounts()).toEqual(before);
      expect(await prisma.mediaServer.findMany({ select: { name: true } })).toEqual([{ name: "changed-after-backup" }]);
    } finally {
      releaseHolder();
      await holder;
    }

    const events = await restoreThroughRoute(user.id, filename);
    expect(events.at(-1)).toEqual({ type: "complete" });
    expect(await prisma.mediaServer.findMany({ select: { name: true } })).toEqual([{ name: "live-server" }]);
  });

  it("two simultaneous requests: one restores, the other gets 409", async () => {
    const user = await seed("live");
    const filename = await createBackup(undefined, false);

    setMockSession({ userId: user.id, isLoggedIn: true, authenticatedAt: Date.now() });
    const request = () =>
      callRoute(POST, { url: "/api/backup/restore", method: "POST", body: { filename } });
    const [a, b] = await Promise.all([request(), request()]);

    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    const accepted = a.status === 200 ? a : b;
    const refused = a.status === 200 ? b : a;
    expect(await refused.json()).toEqual({ error: RESTORE_IN_PROGRESS_MESSAGE });
    const events = (await accepted.text()).split("\n").filter(Boolean).map((line) => JSON.parse(line));
    expect(events.at(-1)).toEqual({ type: "complete" });
  });
});

describe("a setup-time restore", () => {
  it("never restores over an account, checked inside the transaction", async () => {
    await seed("original");
    const filename = await createBackup(undefined, false);
    await cleanDatabase();
    // An admin created after the setup route's own checks.
    await seed("live");
    const before = await rowCounts();

    const failure = await restoreBackup(filename, undefined, undefined, { requireNoAccount: true }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(RestoreError);
    expect((failure as Error).message).toBe(SETUP_ALREADY_COMPLETED_MESSAGE);
    expect(await rowCounts()).toEqual(before);
    expect(await prisma.mediaServer.findMany({ select: { name: true } })).toEqual([{ name: "live-server" }]);
  });

  it("restores into a database with no account", async () => {
    const original = await seed("original");
    const filename = await createBackup(undefined, false);
    await cleanDatabase();

    await restoreBackup(filename, undefined, undefined, { requireNoAccount: true });
    expect(await prisma.user.findMany({ select: { id: true } })).toEqual([{ id: original.id }]);
  });
});
