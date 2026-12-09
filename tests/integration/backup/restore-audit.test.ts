/**
 * A backup restore through the audited client (`withAuditTrail`): it logs one
 * Audit line for the whole restore, after it commits, never a line per row it
 * replaced, and nothing at all when it fails.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { cleanDatabase, disconnectTestDb } from "../../setup/test-db";
import { createTestRuleSet, createTestUser } from "../../setup/test-helpers";

const backupDir = await fs.mkdtemp(path.join(os.tmpdir(), "librariarr-restore-audit-"));
process.env.BACKUP_DIR = backupDir;

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  const { withAuditTrail } = await import("@/lib/audit/prisma-audit");
  return { prisma: withAuditTrail(getTestPrisma()) };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { createBackup, restoreBackup } = await import("@/lib/backup/backup-service");
const { apiLogger } = await import("@/lib/logger");
const { prisma } = await import("@/lib/db");

function auditLines(): string[] {
  return vi
    .mocked(apiLogger.info)
    .mock.calls.filter(([source]) => source === "Audit")
    .map(([, message]) => String(message));
}

describe("a restore's audit line", () => {
  beforeEach(async () => {
    await cleanDatabase();
  });

  afterAll(async () => {
    await cleanDatabase();
    await disconnectTestDb();
    await fs.rm(backupDir, { recursive: true, force: true });
  });

  it("is one line for the whole restore, never one per row", async () => {
    const user = await createTestUser();
    await createTestRuleSet(user.id, { name: "Kept" });
    await createTestRuleSet(user.id, { name: "Also kept" });
    const filename = await createBackup(undefined, true);
    await prisma.ruleSet.updateMany({ data: { enabled: false } });
    await vi.waitFor(() => expect(auditLines().length).toBeGreaterThan(0));
    vi.mocked(apiLogger.info).mockClear();

    await restoreBackup(filename);

    await vi.waitFor(() => expect(auditLines()).toHaveLength(1));
    // Nothing more arrives once the restore's lines have settled.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const lines = auditLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(new RegExp(`^Backup "${filename.replace(/[.]/g, "\\.")}" restored — every table replaced by system`));
    expect(await prisma.ruleSet.count({ where: { enabled: true } })).toBe(2);
  });

  it("is not written when the restore fails", async () => {
    await createTestUser();
    vi.mocked(apiLogger.info).mockClear();
    await expect(restoreBackup("missing.json.gz")).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(auditLines()).toEqual([]);
  });
});
