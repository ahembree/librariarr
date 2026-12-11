/**
 * The syncs read their MediaServer row with raw SQL, which the Prisma
 * extension never sees: each must decrypt the stored token itself before it
 * builds a client — and must not need it for a server it is about to skip.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { createTestServer, createTestUser } from "../../setup/test-helpers";

const { buildClient } = vi.hoisted(() => ({ buildClient: vi.fn() }));

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/media-server/factory", () => ({ createMediaServerClient: buildClient }));

import { resetEncryptionKeyForTests } from "@/lib/secrets/key";
import { encryptStoredSecret, isEncryptedSecret, markSecretsUnreadable } from "@/lib/secrets/stored-secrets";
import { syncMediaServerItems } from "@/lib/sync/sync-incremental";
import { syncMediaServer } from "@/lib/sync/sync-server";
import { syncWatchHistory } from "@/lib/sync/sync-watch-history";

const prisma = getTestPrisma();
const STOP = "stop: the client was built";

/** A server whose token is stored the way the app's client stores it. */
async function serverWithEncryptedToken(overrides: { enabled?: boolean } = {}) {
  const user = await createTestUser();
  const server = await createTestServer(user.id, {
    accessToken: encryptStoredSecret("accessToken", "the-real-token"),
    ...overrides,
  });
  expect(isEncryptedSecret(server.accessToken)).toBe(true);
  return server;
}

beforeEach(async () => {
  await cleanDatabase();
  vi.clearAllMocks();
  buildClient.mockImplementation(() => {
    throw new Error(STOP);
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetEncryptionKeyForTests();
  markSecretsUnreadable(false);
});

afterAll(async () => {
  await cleanDatabase();
  await disconnectTestDb();
});

describe("raw server reads in the syncs", () => {
  it("the full sync builds its client with the decrypted token", async () => {
    const server = await serverWithEncryptedToken();
    await syncMediaServer(server.id).catch(() => {});
    expect(buildClient).toHaveBeenCalledWith("PLEX", server.url, "the-real-token", expect.anything());
  });

  it("the incremental sync builds its client with the decrypted token", async () => {
    const server = await serverWithEncryptedToken();
    await expect(syncMediaServerItems(server.id, ["1"], [])).rejects.toThrow(STOP);
    expect(buildClient).toHaveBeenCalledWith("PLEX", server.url, "the-real-token", expect.anything());
  });

  it("the watch-history sync builds its client with the decrypted token", async () => {
    const server = await serverWithEncryptedToken();
    await expect(syncWatchHistory(server.id)).rejects.toThrow(STOP);
    expect(buildClient).toHaveBeenCalledWith("PLEX", server.url, "the-real-token", expect.anything());
  });

  it("a plaintext token from before encryption is used as it is", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id, { accessToken: "legacy-token" });
    await expect(syncWatchHistory(server.id)).rejects.toThrow(STOP);
    expect(buildClient).toHaveBeenCalledWith("PLEX", server.url, "legacy-token", expect.anything());
  });

  it("a token that cannot be decrypted fails the sync without reaching the server", async () => {
    const server = await serverWithEncryptedToken();
    vi.stubEnv("ENCRYPTION_KEY", "a-different-encryption-key-of-32-chars!");
    resetEncryptionKeyForTests();

    await expect(syncWatchHistory(server.id)).rejects.toThrow(/accessToken could not be decrypted/);
    await expect(syncMediaServerItems(server.id, ["1"], [])).rejects.toThrow(/accessToken could not be decrypted/);
    await syncMediaServer(server.id).catch(() => {});
    expect(buildClient).not.toHaveBeenCalled();
    const job = await prisma.syncJob.findFirstOrThrow({ where: { mediaServerId: server.id } });
    expect(job.status).toBe("FAILED");
    expect(job.error).toContain("accessToken could not be decrypted");
    expect(job.error).not.toContain("enc:v1:");
  });

  it("a disabled server is skipped without its token being needed", async () => {
    const server = await serverWithEncryptedToken({ enabled: false });
    vi.stubEnv("ENCRYPTION_KEY", "a-different-encryption-key-of-32-chars!");
    resetEncryptionKeyForTests();

    await expect(syncWatchHistory(server.id)).resolves.toEqual({ count: 0 });
    await expect(syncMediaServerItems(server.id, ["1"], [])).resolves.toMatchObject({ status: "skipped" });
    await syncMediaServer(server.id);
    const job = await prisma.syncJob.findFirst({ where: { mediaServerId: server.id } });
    expect(job?.status).toBe("CANCELLED");
    expect(buildClient).not.toHaveBeenCalled();
  });
});
