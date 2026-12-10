/**
 * The startup pass over stored credentials: encrypts what an earlier release
 * (or a manual edit) left as plaintext, decrypts everything again when
 * encryption is switched off, and never touches a value it cannot read unless
 * told to clear it.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";

const { logWarn, logError } = vi.hoisted(() => ({ logWarn: vi.fn(), logError: vi.fn() }));

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: logWarn, error: logError },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { apiLogger } from "@/lib/logger";
import { resetEncryptionKeyForTests } from "@/lib/secrets/key";
import { prepareStoredSecrets } from "@/lib/secrets/startup";
import {
  decryptStoredSecret,
  isEncryptedSecret,
  markSecretsUnreadable,
  secretEncryptionStatus,
} from "@/lib/secrets/stored-secrets";

const prisma = getTestPrisma();
const OTHER_KEY = "a-different-encryption-key-of-32-chars!";

/** A plaintext install: every credential column and the SSO undo snapshot filled in. */
async function seedPlaintext() {
  const user = await prisma.user.create({ data: { username: "admin", plexToken: "plex-token" } });
  await prisma.appSettings.create({
    data: {
      userId: user.id,
      oidcClientSecret: "oidc-secret",
      aiApiKey: "ai-key",
      backupEncryptionPassword: "backup-pass",
      discordWebhookUrl: "https://discord.example/hook",
      previousSsoConfig: { ssoMode: "OIDC", oidcClientSecret: "previous-secret" },
    },
  });
  const server = await prisma.mediaServer.create({
    data: { userId: user.id, name: "Plex", url: "http://plex.test", accessToken: "server-token" },
  });
  const instance = { userId: user.id, name: "i", url: "http://arr.test", apiKey: "arr-key" };
  await prisma.sonarrInstance.create({ data: instance });
  await prisma.radarrInstance.create({ data: instance });
  await prisma.lidarrInstance.create({ data: instance });
  await prisma.seerrInstance.create({ data: instance });
  await prisma.tracearrInstance.create({ data: { ...instance, apiKey: "" } });
  return { user, server };
}

async function storedValues() {
  const user = await prisma.user.findFirstOrThrow();
  const settings = await prisma.appSettings.findFirstOrThrow();
  const server = await prisma.mediaServer.findFirstOrThrow();
  const snapshot = settings.previousSsoConfig as Record<string, unknown> | null;
  return {
    plexToken: user.plexToken,
    oidcClientSecret: settings.oidcClientSecret,
    aiApiKey: settings.aiApiKey,
    backupEncryptionPassword: settings.backupEncryptionPassword,
    discordWebhookUrl: settings.discordWebhookUrl,
    snapshotSecret: snapshot?.oidcClientSecret,
    snapshotMode: snapshot?.ssoMode,
    accessToken: server.accessToken,
    sonarr: (await prisma.sonarrInstance.findFirstOrThrow()).apiKey,
    radarr: (await prisma.radarrInstance.findFirstOrThrow()).apiKey,
    lidarr: (await prisma.lidarrInstance.findFirstOrThrow()).apiKey,
    seerr: (await prisma.seerrInstance.findFirstOrThrow()).apiKey,
    tracearr: (await prisma.tracearrInstance.findFirstOrThrow()).apiKey,
  };
}

const PLAINTEXT = {
  plexToken: "plex-token",
  oidcClientSecret: "oidc-secret",
  aiApiKey: "ai-key",
  backupEncryptionPassword: "backup-pass",
  discordWebhookUrl: "https://discord.example/hook",
  snapshotSecret: "previous-secret",
  snapshotMode: "OIDC",
  accessToken: "server-token",
  sonarr: "arr-key",
  radarr: "arr-key",
  lidarr: "arr-key",
  seerr: "arr-key",
  tracearr: "",
};

beforeEach(async () => {
  await cleanDatabase();
  vi.clearAllMocks();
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

describe("prepareStoredSecrets", () => {
  it("does nothing on an empty database", async () => {
    expect(await prepareStoredSecrets()).toEqual({ encrypted: 0, decrypted: 0, unreadable: 0, cleared: 0 });
  });

  it("encrypts every plaintext credential, once", async () => {
    await seedPlaintext();

    expect(await prepareStoredSecrets()).toEqual({ encrypted: 11, decrypted: 0, unreadable: 0, cleared: 0 });

    const stored = await storedValues();
    for (const [name, value] of Object.entries(stored)) {
      if (name === "tracearr") expect(value).toBe("");
      else if (name === "snapshotMode") expect(value).toBe("OIDC");
      else expect(isEncryptedSecret(value), name).toBe(true);
    }
    expect(decryptStoredSecret("accessToken", stored.accessToken)).toBe("server-token");
    expect(decryptStoredSecret("oidcClientSecret", stored.snapshotSecret as string)).toBe("previous-secret");
    expect(apiLogger.info).toHaveBeenCalledWith(
      "Audit",
      expect.stringContaining("Stored credentials encrypted at rest (11 value(s))"),
      expect.objectContaining({ count: 11 }),
    );

    // A second start finds nothing left to do and rewrites nothing.
    expect(await prepareStoredSecrets()).toEqual({ encrypted: 0, decrypted: 0, unreadable: 0, cleared: 0 });
    expect(await storedValues()).toEqual(stored);
    expect(secretEncryptionStatus()).toEqual({ mode: "active", unreadable: false });
  });

  it("decrypts everything back when encryption is switched off", async () => {
    await seedPlaintext();
    await prepareStoredSecrets();

    vi.stubEnv("DISABLE_SECRET_ENCRYPTION", "true");
    expect(await prepareStoredSecrets()).toEqual({ encrypted: 0, decrypted: 11, unreadable: 0, cleared: 0 });
    expect(await storedValues()).toEqual(PLAINTEXT);
    expect(await prepareStoredSecrets()).toEqual({ encrypted: 0, decrypted: 0, unreadable: 0, cleared: 0 });
  });

  it("leaves a credential another key encrypted exactly as it is, and says so", async () => {
    await seedPlaintext();
    await prepareStoredSecrets();
    const stored = await storedValues();

    vi.stubEnv("ENCRYPTION_KEY", OTHER_KEY);
    resetEncryptionKeyForTests();
    expect(await prepareStoredSecrets()).toEqual({ encrypted: 0, decrypted: 0, unreadable: 11, cleared: 0 });
    expect(await storedValues()).toEqual(stored);
    expect(secretEncryptionStatus().unreadable).toBe(true);
    expect(logError).toHaveBeenCalledWith("Secrets", expect.stringContaining("11 stored credential(s) cannot be decrypted"));
    const said = JSON.stringify(logError.mock.calls);
    expect(said).toContain("RESET_UNREADABLE_SECRETS");
    expect(said).not.toContain("enc:v1:");
  });

  it("encrypts new plaintext beside values it cannot read, without touching those", async () => {
    const { user } = await seedPlaintext();
    await prepareStoredSecrets();
    const before = await storedValues();

    vi.stubEnv("ENCRYPTION_KEY", OTHER_KEY);
    resetEncryptionKeyForTests();
    await prisma.radarrInstance.create({ data: { userId: user.id, name: "new", url: "u", apiKey: "added-later" } });

    expect(await prepareStoredSecrets()).toEqual({ encrypted: 1, decrypted: 0, unreadable: 11, cleared: 0 });
    expect(await storedValues()).toEqual(before);
    const added = await prisma.radarrInstance.findFirstOrThrow({ where: { name: "new" } });
    expect(decryptStoredSecret("apiKey", added.apiKey)).toBe("added-later");
  });

  it("clears unreadable credentials only when RESET_UNREADABLE_SECRETS is set", async () => {
    await seedPlaintext();
    await prepareStoredSecrets();
    vi.clearAllMocks();

    vi.stubEnv("ENCRYPTION_KEY", OTHER_KEY);
    vi.stubEnv("RESET_UNREADABLE_SECRETS", "true");
    resetEncryptionKeyForTests();
    expect(await prepareStoredSecrets()).toEqual({ encrypted: 0, decrypted: 0, unreadable: 11, cleared: 11 });

    // Nullable columns become "not set"; required ones become empty.
    expect(await storedValues()).toEqual({
      plexToken: null,
      oidcClientSecret: null,
      aiApiKey: null,
      backupEncryptionPassword: null,
      discordWebhookUrl: null,
      snapshotSecret: null,
      snapshotMode: "OIDC",
      accessToken: "",
      sonarr: "",
      radarr: "",
      lidarr: "",
      seerr: "",
      tracearr: "",
    });
    expect(secretEncryptionStatus().unreadable).toBe(false);
    expect(logError).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledWith("Secrets", expect.stringContaining("Cleared 11 stored credential(s)"));
    const audit = vi.mocked(apiLogger.info).mock.calls.filter(([source]) => source === "Audit").map(([, message]) => message);
    expect(audit).toHaveLength(11);
    expect(audit).toContainEqual(expect.stringMatching(/^MediaServer \[.+\] accessToken cleared/));
    expect(audit).toContainEqual(expect.stringMatching(/^AppSettings \[.+\] previousSsoConfig\.oidcClientSecret cleared/));

    // With nothing left to clear, the next start changes nothing — and says the variable is still set.
    vi.clearAllMocks();
    expect(await prepareStoredSecrets()).toEqual({ encrypted: 0, decrypted: 0, unreadable: 0, cleared: 0 });
    expect(logWarn).toHaveBeenCalledWith("Secrets", expect.stringContaining("RESET_UNREADABLE_SECRETS is set and there was nothing to clear"));
  });

  it("does not overwrite a credential saved while it was working", async () => {
    const { server } = await seedPlaintext();
    // The pass read "server-token"; a request replaces it before the pass writes.
    const original = prisma.$executeRawUnsafe.bind(prisma);
    const interleaved = async (query: string, ...values: unknown[]) => {
      if (query.includes('"MediaServer"')) {
        await prisma.mediaServer.update({ where: { id: server.id }, data: { accessToken: "saved-meanwhile" } });
      }
      return original(query, ...values);
    };
    const spy = vi
      .spyOn(prisma, "$executeRawUnsafe")
      .mockImplementation(interleaved as unknown as typeof prisma.$executeRawUnsafe);
    try {
      const summary = await prepareStoredSecrets();
      expect(summary.encrypted).toBe(10);
    } finally {
      spy.mockRestore();
    }
    expect((await prisma.mediaServer.findFirstOrThrow()).accessToken).toBe("saved-meanwhile");
  });
});
