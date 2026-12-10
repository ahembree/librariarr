/**
 * Backups and stored credentials.
 *
 * With a passphrase the whole file is encrypted and holds the credentials
 * themselves, so it restores anywhere. Without one the file is readable and
 * its credentials stay encrypted under the install's key: it restores them
 * where that key is present, and elsewhere restores everything but them.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import zlib from "zlib";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";

const backupDir = await fs.mkdtemp(path.join(os.tmpdir(), "librariarr-backup-secrets-"));
process.env.BACKUP_DIR = backupDir;

const { logWarn } = vi.hoisted(() => ({ logWarn: vi.fn() }));

// The app's client for the backup service; the tests read the table through the plain one.
vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  const { withStoredSecrets } = await import("@/lib/secrets/prisma-secrets");
  return { prisma: withStoredSecrets(getTestPrisma()) };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: logWarn, error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { prisma: db } = await import("@/lib/db");
const { createBackup, listBackups, restoreBackup } = await import("@/lib/backup/backup-service");
const { resetEncryptionKeyForTests } = await import("@/lib/secrets/key");
const { isEncryptedSecret, markSecretsUnreadable, secretEncryptionStatus } = await import("@/lib/secrets/stored-secrets");
const raw = getTestPrisma();

const CREDENTIALS = ["plex-token", "oidc-secret", "previous-secret", "backup-pass", "server-token", "arr-key"];
const OTHER_KEY = "a-different-encryption-key-of-32-chars!";

async function seed() {
  const user = await db.user.create({ data: { username: "admin", plexToken: "plex-token" } });
  await db.appSettings.create({
    data: {
      userId: user.id,
      oidcClientSecret: "oidc-secret",
      backupEncryptionPassword: "backup-pass",
      maintenanceMessage: "kept",
      previousSsoConfig: { ssoMode: "OIDC", oidcClientSecret: "previous-secret" },
    },
  });
  await db.mediaServer.create({ data: { userId: user.id, name: "Plex", url: "http://plex.test", accessToken: "server-token" } });
  await db.sonarrInstance.create({ data: { userId: user.id, name: "Sonarr", url: "http://sonarr.test", apiKey: "arr-key" } });
}

/** A new install: none of the old rows, and another encryption key. */
async function moveToAnotherInstall() {
  await cleanDatabase();
  vi.stubEnv("ENCRYPTION_KEY", OTHER_KEY);
  resetEncryptionKeyForTests();
}

async function fileContents(filename: string): Promise<string> {
  return zlib.gunzipSync(await fs.readFile(path.join(backupDir, filename))).toString("utf8");
}

beforeEach(async () => {
  await cleanDatabase();
  vi.clearAllMocks();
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

describe("a backup written without a passphrase", () => {
  it("holds no credential in the clear, and says whose key encrypted them", async () => {
    await seed();
    const filename = await createBackup();

    const contents = await fileContents(filename);
    for (const credential of CREDENTIALS) expect(contents, credential).not.toContain(credential);
    const parsed = JSON.parse(contents);
    // Format 2: a release from before it refuses the file rather than restoring ciphertext as the credentials.
    expect(parsed.metadata).toMatchObject({
      version: 2,
      credentialsEncrypted: true,
      credentialKeyId: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
    expect(isEncryptedSecret(parsed.data.user[0].plexToken)).toBe(true);
    expect(isEncryptedSecret(parsed.data.mediaServer[0].accessToken)).toBe(true);
    expect(isEncryptedSecret(parsed.data.sonarrInstance[0].apiKey)).toBe(true);
    expect(isEncryptedSecret(parsed.data.appSettings[0].oidcClientSecret)).toBe(true);
    expect(isEncryptedSecret(parsed.data.appSettings[0].backupEncryptionPassword)).toBe(true);
    expect(isEncryptedSecret(parsed.data.appSettings[0].previousSsoConfig.oidcClientSecret)).toBe(true);
    // Everything that is not a credential is as readable as before.
    expect(parsed.data.mediaServer[0]).toMatchObject({ name: "Plex", url: "http://plex.test" });
    expect(parsed.data.appSettings[0].maintenanceMessage).toBe("kept");

    expect(await listBackups()).toEqual([
      expect.objectContaining({ filename, encrypted: false, credentialsEncrypted: true, credentialsRestorable: true }),
    ]);
    // Not a plaintext backup: no warning.
    expect(logWarn).not.toHaveBeenCalled();
  });

  it("restores its credentials where the same key is present", async () => {
    await seed();
    const filename = await createBackup();
    await cleanDatabase();

    expect(await restoreBackup(filename)).toEqual({ credentialsNotRestored: 0 });

    expect((await db.user.findFirstOrThrow()).plexToken).toBe("plex-token");
    expect((await db.mediaServer.findFirstOrThrow()).accessToken).toBe("server-token");
    expect((await db.sonarrInstance.findFirstOrThrow()).apiKey).toBe("arr-key");
    const settings = await db.appSettings.findFirstOrThrow();
    expect(settings.oidcClientSecret).toBe("oidc-secret");
    expect(settings.backupEncryptionPassword).toBe("backup-pass");
    expect(settings.previousSsoConfig).toEqual({ ssoMode: "OIDC", oidcClientSecret: "previous-secret" });
    // Stored once encrypted, not the backup's ciphertext wrapped a second time.
    const stored = (await raw.mediaServer.findFirstOrThrow()).accessToken;
    expect(isEncryptedSecret(stored)).toBe(true);
    expect(logWarn).not.toHaveBeenCalled();
  });

  it("on an install with another key restores everything but the credentials, and says so", async () => {
    await seed();
    const filename = await createBackup();
    await moveToAnotherInstall();

    // Known before the restore is started.
    expect(await listBackups()).toEqual([
      expect.objectContaining({ filename, credentialsEncrypted: true, credentialsRestorable: false }),
    ]);

    const progress: string[] = [];
    const result = await restoreBackup(filename, undefined, (event) => progress.push(event.message));
    expect(result).toEqual({ credentialsNotRestored: 6 });
    expect(progress.at(-1)).toBe("Restore completed — 6 stored credential(s) need entering again");

    // The rows are all there; the credentials are empty, not unreadable.
    const user = await db.user.findFirstOrThrow();
    expect(user).toMatchObject({ username: "admin", plexToken: null });
    expect(await db.mediaServer.findFirstOrThrow()).toMatchObject({ name: "Plex", url: "http://plex.test", accessToken: "" });
    expect(await db.sonarrInstance.findFirstOrThrow()).toMatchObject({ name: "Sonarr", apiKey: "" });
    const settings = await db.appSettings.findFirstOrThrow();
    expect(settings).toMatchObject({ maintenanceMessage: "kept", oidcClientSecret: null, backupEncryptionPassword: null });
    expect(settings.previousSsoConfig).toEqual({ ssoMode: "OIDC", oidcClientSecret: null });
    expect(secretEncryptionStatus().unreadable).toBe(false);

    const warned = logWarn.mock.calls.map(([, message]) => String(message)).join("\n");
    expect(warned).toContain("6 stored credential(s)");
    expect(warned).toContain("MediaServer.accessToken");
    expect(warned).toContain("AppSettings.previousSsoConfig.oidcClientSecret");
    expect(warned).not.toContain("enc:v1:");
    // SSO was off in this backup: nothing to say about sign-in.
    expect(warned).not.toContain("SSO is still the sign-in method");
  });

  it("says so when the credentials left out include the secret SSO needs", async () => {
    await seed();
    await db.appSettings.updateMany({ data: { ssoEnabled: true } });
    const filename = await createBackup();
    await moveToAnotherInstall();

    await restoreBackup(filename);

    expect((await db.appSettings.findFirstOrThrow()).ssoEnabled).toBe(true);
    const warned = logWarn.mock.calls.map(([, message]) => String(message)).join("\n");
    expect(warned).toContain("SSO is still the sign-in method");
    expect(warned).toContain("SSO_DISABLE_OVERRIDE");
  });

  it("holds them in the clear, with a warning, only when there is no key either", async () => {
    await seed();
    vi.stubEnv("DISABLE_SECRET_ENCRYPTION", "true");

    const filename = await createBackup();
    const contents = await fileContents(filename);
    for (const credential of CREDENTIALS) expect(contents, credential).toContain(credential);
    // Format 1, as every release reads it: the credentials are in it as they are.
    expect(JSON.parse(contents).metadata).toMatchObject({ version: 1 });
    expect(JSON.parse(contents).metadata.credentialsEncrypted).toBeUndefined();
    expect(logWarn).toHaveBeenCalledWith("Backup", expect.stringContaining("UNENCRYPTED and contains plaintext credentials"));
    const [listed] = await listBackups();
    expect(listed.credentialsEncrypted).toBeUndefined();
  });

  it("is listed the same from the file alone, without its sidecar", async () => {
    await seed();
    const filename = await createBackup();
    await fs.rm(path.join(backupDir, `${filename}.meta.json`));
    expect(await listBackups()).toEqual([
      expect.objectContaining({ filename, credentialsEncrypted: true, credentialsRestorable: true }),
    ]);
  });
});

describe("a backup written with a passphrase", () => {
  it("is encrypted whole and restores its credentials under any key", async () => {
    await seed();
    const filename = await createBackup("correct horse battery staple");
    expect(filename.endsWith(".enc")).toBe(true);
    const file = await fs.readFile(path.join(backupDir, filename));
    for (const credential of CREDENTIALS) expect(file.includes(credential), credential).toBe(false);
    expect(await listBackups()).toEqual([expect.objectContaining({ filename, encrypted: true })]);
    expect((await listBackups())[0].credentialsEncrypted).toBeUndefined();

    await moveToAnotherInstall();
    expect(await restoreBackup(filename, "correct horse battery staple")).toEqual({ credentialsNotRestored: 0 });

    expect((await db.user.findFirstOrThrow()).plexToken).toBe("plex-token");
    expect((await db.mediaServer.findFirstOrThrow()).accessToken).toBe("server-token");
    expect((await db.sonarrInstance.findFirstOrThrow()).apiKey).toBe("arr-key");
    expect((await db.appSettings.findFirstOrThrow()).previousSsoConfig).toEqual({ ssoMode: "OIDC", oidcClientSecret: "previous-secret" });
    // Encrypted again, under the key of the install it was restored to.
    expect(isEncryptedSecret((await raw.user.findFirstOrThrow()).plexToken)).toBe(true);
    expect(isEncryptedSecret((await raw.sonarrInstance.findFirstOrThrow()).apiKey)).toBe(true);
    expect(logWarn).not.toHaveBeenCalled();
  });
});

describe("a backup from before credentials were encrypted", () => {
  it("restores its plaintext credentials, encrypting them", async () => {
    await seed();
    vi.stubEnv("DISABLE_SECRET_ENCRYPTION", "true");
    const filename = await createBackup();
    vi.unstubAllEnvs();
    await moveToAnotherInstall();

    expect(await restoreBackup(filename)).toEqual({ credentialsNotRestored: 0 });
    expect((await db.mediaServer.findFirstOrThrow()).accessToken).toBe("server-token");
    expect(isEncryptedSecret((await raw.mediaServer.findFirstOrThrow()).accessToken)).toBe(true);
  });
});

describe("while a stored credential cannot be read", () => {
  it("no backup is written", async () => {
    await seed();
    vi.stubEnv("ENCRYPTION_KEY", OTHER_KEY);
    resetEncryptionKeyForTests();

    await expect(createBackup()).rejects.toThrow(/could not be decrypted/);
    await expect(createBackup("a passphrase")).rejects.toThrow(/could not be decrypted/);
    expect((await fs.readdir(backupDir)).filter((file) => file.includes("librariarr-backup"))).toEqual([]);
  });
});
