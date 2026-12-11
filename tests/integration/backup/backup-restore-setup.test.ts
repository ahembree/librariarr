import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb } from "../../setup/test-db";
import { clearMockSession } from "../../setup/mock-session";
import {
  callRoute,
  expectJson,
  createTestUser,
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

// Mock backup service
const { mockRestoreBackup, mockBackupFileExists } = vi.hoisted(() => ({
  mockRestoreBackup: vi.fn(),
  mockBackupFileExists: vi.fn(),
}));

vi.mock("@/lib/backup/backup-service", () => ({
  restoreBackup: mockRestoreBackup,
  backupFileExists: mockBackupFileExists,
}));

// The real limiter is exercised in tests/integration/auth/setup-rate-limit.test.ts;
// here it would make the eleventh request of the file a 429.
vi.mock("@/lib/rate-limit/rate-limiter", () => ({
  SETUP_BUCKET: "setup",
  checkAuthRateLimit: () => null,
}));

// Import route handler AFTER mocks
import { POST } from "@/app/api/backup/restore-setup/route";
import type { RestoreProgress } from "@/lib/backup/backup-service";
import { RestoreError, RESTORE_FAILED_UNCHANGED_MESSAGE } from "@/lib/backup/restore-errors";
import { RESTORE_IN_PROGRESS_MESSAGE } from "@/lib/backup/restore-lock";

// Helper to read NDJSON stream into parsed events
async function readNdjsonStream(response: Response): Promise<unknown[]> {
  const text = await response.text();
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

describe("POST /api/backup/restore-setup", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
    vi.clearAllMocks();
    mockBackupFileExists.mockResolvedValue(true);
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  it("returns 403 when users already exist", async () => {
    await createTestUser();

    const response = await callRoute(POST, {
      url: "/api/backup/restore-setup",
      method: "POST",
      body: { filename: "librariarr-backup-2024-01-01T03-00-00.json.gz" },
    });
    const body = await expectJson<{ error: string }>(response, 403);
    expect(body.error).toBe("Setup already completed");
    expect(mockRestoreBackup).not.toHaveBeenCalled();
  });

  it("returns 400 when filename is missing", async () => {
    const response = await callRoute(POST, {
      url: "/api/backup/restore-setup",
      method: "POST",
      body: {},
    });
    const body = await expectJson<{ error: string; details: string[] }>(response, 400);
    expect(body.error).toBe("Validation failed");
    expect(body.details).toHaveLength(1);
    expect(body.details[0]).toMatch(/^filename: /);
    expect(mockRestoreBackup).not.toHaveBeenCalled();
  });

  it("returns 400 when body is empty string filename", async () => {
    const response = await callRoute(POST, {
      url: "/api/backup/restore-setup",
      method: "POST",
      body: { filename: "" },
    });
    const body = await expectJson<{ error: string; details: string[] }>(response, 400);
    expect(body.error).toBe("Validation failed");
    expect(body.details).toEqual(["filename: Filename is required"]);
    expect(mockRestoreBackup).not.toHaveBeenCalled();
  });

  it("streams progress and complete events on successful restore", async () => {
    mockRestoreBackup.mockImplementation(
      async (
        _filename: string,
        _passphrase: string | undefined,
        onProgress: (progress: RestoreProgress) => void
      ) => {
        onProgress({ phase: "truncate", message: "Clearing existing data..." });
        onProgress({ phase: "restore", message: "Restoring user (1 rows)...", table: "user", tableIndex: 1, tableCount: 23, rowsInserted: 0, totalRows: 1 });
        return { credentialsNotRestored: 0 };
      }
    );

    const response = await callRoute(POST, {
      url: "/api/backup/restore-setup",
      method: "POST",
      body: { filename: "librariarr-backup-2024-01-01T03-00-00.json.gz" },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/x-ndjson");
    expect(response.headers.get("Cache-Control")).toBe("no-cache");

    const events = await readNdjsonStream(response);
    expect(events).toEqual([
      { type: "progress", phase: "truncate", message: "Clearing existing data..." },
      {
        type: "progress",
        phase: "restore",
        message: "Restoring user (1 rows)...",
        table: "user",
        tableIndex: 1,
        tableCount: 23,
        rowsInserted: 0,
        totalRows: 1,
      },
      { type: "complete" },
    ]);
  });

  it("says how many credentials were left out, only when some were", async () => {
    // A backup whose credentials another install's key encrypted.
    mockRestoreBackup.mockResolvedValue({ credentialsNotRestored: 2 });

    const response = await callRoute(POST, {
      url: "/api/backup/restore-setup",
      method: "POST",
      body: { filename: "librariarr-backup-2024-01-01T03-00-00.json.gz" },
    });
    expect(await readNdjsonStream(response)).toEqual([{ type: "complete", credentialsNotRestored: 2 }]);
  });

  it("passes passphrase to restoreBackup", async () => {
    mockRestoreBackup.mockResolvedValue({ credentialsNotRestored: 0 });

    const response = await callRoute(POST, {
      url: "/api/backup/restore-setup",
      method: "POST",
      body: { filename: "librariarr-backup-2024-01-01T03-00-00.json.gz.enc", passphrase: "my-secret" },
    });

    expect(response.status).toBe(200);
    await readNdjsonStream(response); // consume the stream

    expect(mockRestoreBackup).toHaveBeenCalledWith(
      "librariarr-backup-2024-01-01T03-00-00.json.gz.enc",
      "my-secret",
      expect.any(Function),
      // Checked again inside the restore's transaction.
      { requireNoAccount: true },
    );
  });

  it("streams error event when restore fails", async () => {
    mockRestoreBackup.mockRejectedValue(new RestoreError("Decryption failed — wrong passphrase or corrupted backup"));

    const response = await callRoute(POST, {
      url: "/api/backup/restore-setup",
      method: "POST",
      body: { filename: "librariarr-backup-2024-01-01T03-00-00.json.gz.enc" },
    });

    expect(response.status).toBe(200);

    // An error ends the stream: no "complete" after it.
    const events = await readNdjsonStream(response);
    expect(events).toEqual([
      { type: "error", message: "Decryption failed — wrong passphrase or corrupted backup" },
    ]);
  });

  it("streams generic error when non-Error is thrown", async () => {
    mockRestoreBackup.mockRejectedValue("something went wrong");

    const response = await callRoute(POST, {
      url: "/api/backup/restore-setup",
      method: "POST",
      body: { filename: "librariarr-backup-2024-01-01T03-00-00.json.gz" },
    });

    expect(response.status).toBe(200);

    const events = await readNdjsonStream(response);
    expect(events).toEqual([{ type: "error", message: RESTORE_FAILED_UNCHANGED_MESSAGE }]);
  });

  it("never streams an internal error's text", async () => {
    mockRestoreBackup.mockRejectedValue(
      new Error("Failed to clear table logEntry: Invalid `prisma.$executeRawUnsafe()` invocation: Code: `40P01`"),
    );

    const response = await callRoute(POST, {
      url: "/api/backup/restore-setup",
      method: "POST",
      body: { filename: "librariarr-backup-2024-01-01T03-00-00.json.gz" },
    });
    expect(await readNdjsonStream(response)).toEqual([{ type: "error", message: RESTORE_FAILED_UNCHANGED_MESSAGE }]);
  });

  it("returns 400 for a filename that is not in the server's backup list", async () => {
    mockBackupFileExists.mockResolvedValue(false);

    const response = await callRoute(POST, {
      url: "/api/backup/restore-setup",
      method: "POST",
      body: { filename: "librariarr-backup-../../x.json" },
    });
    const body = await expectJson<{ error: string }>(response, 400);
    expect(body.error).toBe("Backup not found");
    expect(mockRestoreBackup).not.toHaveBeenCalled();
  });

  it("answers 409 to a second restore while one is in flight", async () => {
    let finish!: () => void;
    mockRestoreBackup.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve({ credentialsNotRestored: 0 }))),
    );

    const first = await callRoute(POST, {
      url: "/api/backup/restore-setup",
      method: "POST",
      body: { filename: "librariarr-backup-2024-01-01T03-00-00.json.gz" },
    });
    expect(first.status).toBe(200);

    const second = await callRoute(POST, {
      url: "/api/backup/restore-setup",
      method: "POST",
      body: { filename: "librariarr-backup-2024-01-01T03-00-00.json.gz" },
    });
    const body = await expectJson<{ error: string }>(second, 409);
    expect(body.error).toBe(RESTORE_IN_PROGRESS_MESSAGE);
    expect(mockRestoreBackup).toHaveBeenCalledOnce();

    finish();
    expect(await readNdjsonStream(first)).toEqual([{ type: "complete" }]);
  });

  it("does not require authentication (setup endpoint)", async () => {
    mockRestoreBackup.mockResolvedValue({ credentialsNotRestored: 0 });

    // No session set - should still work when no users exist
    const response = await callRoute(POST, {
      url: "/api/backup/restore-setup",
      method: "POST",
      body: { filename: "librariarr-backup-2024-01-01T03-00-00.json.gz" },
    });

    expect(response.status).toBe(200);
    expect(await readNdjsonStream(response)).toEqual([{ type: "complete" }]);
    expect(mockRestoreBackup).toHaveBeenCalledWith(
      "librariarr-backup-2024-01-01T03-00-00.json.gz",
      undefined,
      expect.any(Function),
      { requireNoAccount: true },
    );
  });

  it("returns 403 when an admin appears between the first check and the lease, without restoring", async () => {
    // Runs after the route's first user count and before it takes the lease:
    // a setup (or another setup-time restore) finishing in between.
    mockBackupFileExists.mockImplementation(async () => {
      await createTestUser();
      return true;
    });

    const response = await callRoute(POST, {
      url: "/api/backup/restore-setup",
      method: "POST",
      body: { filename: "librariarr-backup-2024-01-01T03-00-00.json.gz" },
    });
    const body = await expectJson<{ error: string }>(response, 403);
    expect(body.error).toBe("Setup already completed");
    expect(mockRestoreBackup).not.toHaveBeenCalled();

    // The lease was given back.
    await cleanDatabase();
    mockBackupFileExists.mockResolvedValue(true);
    mockRestoreBackup.mockResolvedValue({ credentialsNotRestored: 0 });
    const after = await callRoute(POST, {
      url: "/api/backup/restore-setup",
      method: "POST",
      body: { filename: "librariarr-backup-2024-01-01T03-00-00.json.gz" },
    });
    expect(after.status).toBe(200);
    await readNdjsonStream(after);
  });
});
