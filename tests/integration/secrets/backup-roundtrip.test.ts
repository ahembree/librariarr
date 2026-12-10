/**
 * Backups and encrypted credentials. A backup is read through the app's
 * client, so it holds the credentials themselves — it restores on an install
 * with a different encryption key — and a restore writes through the same
 * client, so the restored rows are encrypted again under the key in use.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import zlib from "zlib";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";

const backupDir = await fs.mkdtemp(path.join(os.tmpdir(), "librariarr-backup-secrets-"));
process.env.BACKUP_DIR = backupDir;

// The app's client for the backup service; the tests read the table through the plain one.
vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  const { withStoredSecrets } = await import("@/lib/secrets/prisma-secrets");
  return { prisma: withStoredSecrets(getTestPrisma()) };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { prisma: db } = await import("@/lib/db");
const { createBackup, restoreBackup } = await import("@/lib/backup/backup-service");
const { resetEncryptionKeyForTests } = await import("@/lib/secrets/key");
const { isEncryptedSecret, markSecretsUnreadable } = await import("@/lib/secrets/stored-secrets");
const raw = getTestPrisma();

async function seed() {
  const user = await db.user.create({ data: { username: "admin", plexToken: "plex-token" } });
  await db.appSettings.create({
    data: {
      userId: user.id,
      oidcClientSecret: "oidc-secret",
      previousSsoConfig: { ssoMode: "OIDC", oidcClientSecret: "previous-secret" },
    },
  });
  await db.mediaServer.create({ data: { userId: user.id, name: "Plex", url: "http://plex.test", accessToken: "server-token" } });
  await db.sonarrInstance.create({ data: { userId: user.id, name: "Sonarr", url: "http://sonarr.test", apiKey: "arr-key" } });
}

beforeEach(async () => {
  await cleanDatabase();
  for (const file of await fs.readdir(backupDir)) await fs.rm(path.join(backupDir, file));
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetEncryptionKeyForTests();
  markSecretsUnreadable(false);
});

afterAll(async () => {
  await cleanDatabase();
  await disconnectTestDb();
  await fs.rm(backupDir, { recursive: true, force: true });
});

describe("backup and restore with encrypted credentials", () => {
  it("writes the credentials themselves to the backup, never this install's ciphertext", async () => {
    await seed();
    expect(isEncryptedSecret((await raw.mediaServer.findFirstOrThrow()).accessToken)).toBe(true);

    const filename = await createBackup();
    const contents = zlib.gunzipSync(await fs.readFile(path.join(backupDir, filename))).toString("utf8");
    expect(contents).not.toContain("enc:v1:");
    for (const credential of ["plex-token", "oidc-secret", "previous-secret", "server-token", "arr-key"]) {
      expect(contents).toContain(credential);
    }
  });

  it("restores under a different key, encrypting every credential again", async () => {
    await seed();
    const filename = await createBackup();

    // A new install: another key, and none of the old rows.
    await cleanDatabase();
    vi.stubEnv("ENCRYPTION_KEY", "a-different-encryption-key-of-32-chars!");
    resetEncryptionKeyForTests();

    await restoreBackup(filename);

    const settings = await raw.appSettings.findFirstOrThrow();
    expect(isEncryptedSecret((await raw.user.findFirstOrThrow()).plexToken)).toBe(true);
    expect(isEncryptedSecret(settings.oidcClientSecret)).toBe(true);
    expect(isEncryptedSecret((settings.previousSsoConfig as Record<string, unknown>).oidcClientSecret)).toBe(true);
    expect(isEncryptedSecret((await raw.mediaServer.findFirstOrThrow()).accessToken)).toBe(true);
    expect(isEncryptedSecret((await raw.sonarrInstance.findFirstOrThrow()).apiKey)).toBe(true);

    expect((await db.user.findFirstOrThrow()).plexToken).toBe("plex-token");
    expect((await db.mediaServer.findFirstOrThrow()).accessToken).toBe("server-token");
    expect((await db.sonarrInstance.findFirstOrThrow()).apiKey).toBe("arr-key");
    const restored = await db.appSettings.findFirstOrThrow();
    expect(restored.oidcClientSecret).toBe("oidc-secret");
    expect(restored.previousSsoConfig).toEqual({ ssoMode: "OIDC", oidcClientSecret: "previous-secret" });
  });

  it("refuses to write a backup while a credential cannot be read", async () => {
    await seed();
    vi.stubEnv("ENCRYPTION_KEY", "a-different-encryption-key-of-32-chars!");
    resetEncryptionKeyForTests();

    await expect(createBackup()).rejects.toThrow(/could not be decrypted/);
    expect((await fs.readdir(backupDir)).filter((file) => file.includes("librariarr-backup"))).toEqual([]);
  });
});
