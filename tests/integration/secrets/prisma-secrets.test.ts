/**
 * Stored-secret encryption against a real database, layered with the audit
 * trail the way `src/lib/db.ts` builds the app's client: credentials are
 * ciphertext in the table and plaintext to every caller, at any depth of a
 * write or read, and the audit trail still compares what the caller wrote.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { Prisma } from "@/generated/prisma/client";
import { withAuditTrail } from "@/lib/audit/prisma-audit";
import { resetEncryptionKeyForTests } from "@/lib/secrets/key";
import { withStoredSecrets } from "@/lib/secrets/prisma-secrets";
import { StoredSecretError, isEncryptedSecret, markSecretsUnreadable } from "@/lib/secrets/stored-secrets";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

/** The table as it is stored. */
const raw = getTestPrisma();
interface Line {
  message: string;
  meta: Record<string, unknown>;
}
const lines: Line[] = [];
/** The app's client: audit trail outside, encryption inside. */
const db = withAuditTrail(raw, (message, meta) => void lines.push({ message, meta }), withStoredSecrets);

async function auditLines(): Promise<Line[]> {
  // The lines are written after the write returns.
  await new Promise((resolve) => setTimeout(resolve, 50));
  return lines;
}

async function seed() {
  const user = await db.user.create({ data: { username: "admin", plexToken: "plex-account-token" } });
  const server = await db.mediaServer.create({
    data: { userId: user.id, name: "Plex", url: "http://plex.test:32400", accessToken: "server-token" },
  });
  return { user, server };
}

beforeEach(async () => {
  await cleanDatabase();
  lines.length = 0;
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

describe("stored credentials through the Prisma client", () => {
  it("stores ciphertext and returns plaintext", async () => {
    const { user, server } = await seed();
    expect(user.plexToken).toBe("plex-account-token");
    expect(server.accessToken).toBe("server-token");

    const storedUser = await raw.user.findUniqueOrThrow({ where: { id: user.id } });
    const storedServer = await raw.mediaServer.findUniqueOrThrow({ where: { id: server.id } });
    expect(isEncryptedSecret(storedUser.plexToken)).toBe(true);
    expect(isEncryptedSecret(storedServer.accessToken)).toBe(true);
    expect(storedServer.name).toBe("Plex");

    expect((await db.mediaServer.findUniqueOrThrow({ where: { id: server.id } })).accessToken).toBe("server-token");
    expect((await db.mediaServer.findMany()).map((s) => s.accessToken)).toEqual(["server-token"]);
  });

  it("encrypts every integration's key and the settings' credentials", async () => {
    const { user } = await seed();
    const data = { userId: user.id, name: "i", url: "http://arr.test", apiKey: "arr-key" };
    await db.sonarrInstance.create({ data });
    await db.radarrInstance.create({ data });
    await db.lidarrInstance.create({ data });
    await db.seerrInstance.create({ data });
    await db.tracearrInstance.create({ data });
    await db.appSettings.create({
      data: {
        userId: user.id,
        oidcClientSecret: "oidc-secret",
        aiApiKey: "ai-key",
        backupEncryptionPassword: "backup-pass",
        discordWebhookUrl: "https://discord.example/api/webhooks/1/abc",
      },
    });

    for (const stored of [
      await raw.sonarrInstance.findFirstOrThrow(),
      await raw.radarrInstance.findFirstOrThrow(),
      await raw.lidarrInstance.findFirstOrThrow(),
      await raw.seerrInstance.findFirstOrThrow(),
      await raw.tracearrInstance.findFirstOrThrow(),
    ]) {
      expect(isEncryptedSecret(stored.apiKey)).toBe(true);
    }
    const settings = await raw.appSettings.findFirstOrThrow();
    for (const field of ["oidcClientSecret", "aiApiKey", "backupEncryptionPassword", "discordWebhookUrl"] as const) {
      expect(isEncryptedSecret(settings[field]), field).toBe(true);
    }
    // No stored value anywhere in the row is one of the credentials.
    expect(JSON.stringify(settings)).not.toMatch(/oidc-secret|ai-key|backup-pass|discord\.example/);

    const read = await db.appSettings.findFirstOrThrow({
      select: { oidcClientSecret: true, aiApiKey: true, backupEncryptionPassword: true, discordWebhookUrl: true },
    });
    expect(read).toEqual({
      oidcClientSecret: "oidc-secret",
      aiApiKey: "ai-key",
      backupEncryptionPassword: "backup-pass",
      discordWebhookUrl: "https://discord.example/api/webhooks/1/abc",
    });
  });

  it("reads a plaintext row from before encryption, and encrypts it on its next save", async () => {
    const user = await raw.user.create({ data: { username: "admin", plexToken: "legacy-token" } });
    const legacy = await raw.sonarrInstance.create({
      data: { userId: user.id, name: "Sonarr", url: "http://sonarr.test", apiKey: "legacy-key" },
    });
    expect((await db.sonarrInstance.findUniqueOrThrow({ where: { id: legacy.id } })).apiKey).toBe("legacy-key");
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).plexToken).toBe("legacy-token");

    await db.sonarrInstance.update({ where: { id: legacy.id }, data: { apiKey: "legacy-key" } });
    expect(isEncryptedSecret((await raw.sonarrInstance.findUniqueOrThrow({ where: { id: legacy.id } })).apiKey)).toBe(true);
  });

  it("keeps null and an empty credential as they are", async () => {
    const user = await db.user.create({ data: { username: "admin", plexToken: null } });
    await db.sonarrInstance.create({ data: { userId: user.id, name: "s", url: "u", apiKey: "" } });
    expect((await raw.user.findFirstOrThrow()).plexToken).toBeNull();
    expect((await raw.sonarrInstance.findFirstOrThrow()).apiKey).toBe("");
    await db.user.update({ where: { id: user.id }, data: { plexToken: "tok" } });
    await db.user.update({ where: { id: user.id }, data: { plexToken: null } });
    expect((await raw.user.findFirstOrThrow()).plexToken).toBeNull();
  });

  it("covers update, updateMany, upsert and createMany", async () => {
    const { user, server } = await seed();
    await db.mediaServer.update({ where: { id: server.id }, data: { accessToken: { set: "second" } } });
    expect((await db.mediaServer.findFirstOrThrow()).accessToken).toBe("second");
    await db.mediaServer.updateMany({ where: { userId: user.id }, data: { accessToken: "third" } });
    expect(isEncryptedSecret((await raw.mediaServer.findFirstOrThrow()).accessToken)).toBe(true);
    expect((await db.mediaServer.findFirstOrThrow()).accessToken).toBe("third");

    const upsert = {
      where: { userId: user.id },
      create: { userId: user.id, aiApiKey: "created" },
      update: { aiApiKey: "updated" },
    };
    expect((await db.appSettings.upsert(upsert)).aiApiKey).toBe("created");
    expect((await db.appSettings.upsert(upsert)).aiApiKey).toBe("updated");
    expect(isEncryptedSecret((await raw.appSettings.findFirstOrThrow()).aiApiKey)).toBe(true);

    await db.radarrInstance.createMany({
      data: [
        { userId: user.id, name: "a", url: "u", apiKey: "k1" },
        { userId: user.id, name: "b", url: "u", apiKey: "k2" },
      ],
    });
    const stored = await raw.radarrInstance.findMany({ orderBy: { name: "asc" } });
    expect(stored.every((row) => isEncryptedSecret(row.apiKey))).toBe(true);
    expect((await db.radarrInstance.findMany({ orderBy: { name: "asc" } })).map((r) => r.apiKey)).toEqual(["k1", "k2"]);
    const returned = await db.radarrInstance.createManyAndReturn({ data: [{ userId: user.id, name: "c", url: "u", apiKey: "k3" }] });
    expect(returned[0].apiKey).toBe("k3");
    expect((await db.radarrInstance.delete({ where: { id: returned[0].id } })).apiKey).toBe("k3");
  });

  it("covers nested writes and nested reads", async () => {
    const user = await db.user.create({
      data: {
        username: "admin",
        plexToken: "account",
        mediaServers: { create: { name: "Plex", url: "http://plex.test", accessToken: "nested-token" } },
        sonarrInstances: { create: [{ name: "Sonarr", url: "http://sonarr.test", apiKey: "nested-key" }] },
      },
      include: { mediaServers: true, sonarrInstances: true },
    });
    expect(user.mediaServers[0].accessToken).toBe("nested-token");
    expect(user.sonarrInstances[0].apiKey).toBe("nested-key");
    expect(isEncryptedSecret((await raw.mediaServer.findFirstOrThrow()).accessToken)).toBe(true);
    expect(isEncryptedSecret((await raw.sonarrInstance.findFirstOrThrow()).apiKey)).toBe(true);

    const library = await db.library.create({
      data: { mediaServerId: user.mediaServers[0].id, key: "1", title: "Movies", type: "MOVIE" },
      include: { mediaServer: { include: { user: true } } },
    });
    expect(library.mediaServer?.accessToken).toBe("nested-token");
    expect(library.mediaServer?.user.plexToken).toBe("account");

    const selected = await db.library.findFirstOrThrow({
      select: { title: true, mediaServer: { select: { accessToken: true, user: { select: { plexToken: true } } } } },
    });
    expect(selected).toEqual({ title: "Movies", mediaServer: { accessToken: "nested-token", user: { plexToken: "account" } } });

    await db.library.update({
      where: { id: library.id },
      data: { mediaServer: { update: { accessToken: "rotated" } } },
    });
    expect(isEncryptedSecret((await raw.mediaServer.findFirstOrThrow()).accessToken)).toBe(true);
    const fluent = await db.user.findUnique({ where: { id: user.id } }).mediaServers();
    expect(fluent?.map((server) => server.accessToken)).toEqual(["rotated"]);
  });

  it("covers interactive and batch transactions", async () => {
    const { server } = await seed();
    const inside = await db.$transaction(async (tx) => {
      await tx.mediaServer.update({ where: { id: server.id }, data: { accessToken: "in-transaction" } });
      return (await tx.mediaServer.findUniqueOrThrow({ where: { id: server.id } })).accessToken;
    });
    expect(inside).toBe("in-transaction");
    expect(isEncryptedSecret((await raw.mediaServer.findFirstOrThrow()).accessToken)).toBe(true);

    const [, rows] = await db.$transaction([
      db.mediaServer.update({ where: { id: server.id }, data: { accessToken: "batched" } }),
      db.mediaServer.findMany(),
    ]);
    expect(rows[0].accessToken).toBe("batched");
    expect(isEncryptedSecret((await raw.mediaServer.findFirstOrThrow()).accessToken)).toBe(true);
  });

  it("encrypts the client secret inside the SSO undo snapshot", async () => {
    const { user } = await seed();
    await db.appSettings.create({
      data: {
        userId: user.id,
        previousSsoConfig: { ssoMode: "OIDC", oidcClientId: "client", oidcClientSecret: "previous-secret" },
      },
    });
    const stored = (await raw.appSettings.findFirstOrThrow()).previousSsoConfig as Record<string, unknown>;
    expect(isEncryptedSecret(stored.oidcClientSecret)).toBe(true);
    expect(stored.oidcClientId).toBe("client");

    const read = await db.appSettings.findFirstOrThrow({ select: { previousSsoConfig: true } });
    expect(read.previousSsoConfig).toEqual({ ssoMode: "OIDC", oidcClientId: "client", oidcClientSecret: "previous-secret" });

    await db.appSettings.update({ where: { userId: user.id }, data: { previousSsoConfig: Prisma.JsonNull } });
    expect((await raw.appSettings.findFirstOrThrow()).previousSsoConfig).toBeNull();
  });
});

describe("the audit trail over encrypted credentials", () => {
  it("logs nothing for a save that keeps the same credential", async () => {
    const { server } = await seed();
    await auditLines();
    lines.length = 0;

    await db.mediaServer.update({ where: { id: server.id }, data: { accessToken: "server-token" } });
    await db.mediaServer.updateMany({ where: { id: server.id }, data: { accessToken: "server-token" } });
    expect(await auditLines()).toEqual([]);
  });

  it("logs a changed credential as changed, with neither the value nor its ciphertext", async () => {
    const { server } = await seed();
    await db.mediaServer.update({ where: { id: server.id }, data: { accessToken: "rotated-token", name: "Renamed" } });
    await db.$transaction(async (tx) => {
      await tx.mediaServer.update({ where: { id: server.id }, data: { accessToken: "rotated-again" } });
    });

    const all = await auditLines();
    const updates = all.filter((line) => line.meta.operation === "update");
    expect(updates).toHaveLength(2);
    expect(updates[0].message).toContain("accessToken: changed");
    expect(updates[0].message).toContain('name: "Plex" → "Renamed"');
    expect(updates[1].message).toContain("accessToken: changed");
    const everything = JSON.stringify(all);
    expect(everything).not.toMatch(/server-token|rotated-token|rotated-again|plex-account-token|enc:v1:/);
  });
});

describe("a credential the key in use cannot read", () => {
  async function seedUnderAnotherKey() {
    const seeded = await seed();
    vi.stubEnv("ENCRYPTION_KEY", "a-different-encryption-key-of-32-chars!");
    resetEncryptionKeyForTests();
    return seeded;
  }

  it("fails the read instead of returning the ciphertext or nothing", async () => {
    const { server } = await seedUnderAnotherKey();
    await expect(db.mediaServer.findUniqueOrThrow({ where: { id: server.id } })).rejects.toThrow(StoredSecretError);
    await expect(db.library.findMany({ include: { mediaServer: true } })).resolves.toEqual([]);
    // A read that does not ask for the credential is unaffected.
    await expect(db.mediaServer.findMany({ select: { name: true } })).resolves.toEqual([{ name: "Plex" }]);
  });

  it("records a write that went through even though its returned row could not be read", async () => {
    const { user } = await seed();
    await db.appSettings.create({ data: { userId: user.id, aiApiKey: "ai-key", discordWebhookUrl: "https://discord.example/old" } });
    await auditLines();
    lines.length = 0;
    vi.stubEnv("ENCRYPTION_KEY", "a-different-encryption-key-of-32-chars!");
    resetEncryptionKeyForTests();

    // No `select`: the returned row holds the AI key, which this key cannot read.
    const failure = await db.appSettings
      .update({ where: { userId: user.id }, data: { maintenanceMessage: "back soon" } })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(StoredSecretError);
    expect((failure as StoredSecretError).afterWrite).toBe(true);
    // A failed read is not a write.
    const read = await db.appSettings.findFirst().then(() => null, (error: unknown) => error);
    expect((read as StoredSecretError).afterWrite).toBe(false);

    expect((await raw.appSettings.findFirstOrThrow()).maintenanceMessage).toBe("back soon");
    const logged = await auditLines();
    expect(logged).toHaveLength(1);
    expect(logged[0].message).toContain("AppSettings");
    // Neither the previous row nor the returned one could be read; the change is still named.
    expect(logged[0].message).toContain("previous values unavailable");
    expect(logged[0].message).toMatch(/maintenanceMessage: .*"back soon"/);
    expect(JSON.stringify(logged)).not.toContain("enc:v1:");
  });

  it("drops that record when the transaction it ran in rolls back", async () => {
    const { user } = await seed();
    await db.appSettings.create({ data: { userId: user.id, aiApiKey: "ai-key" } });
    await auditLines();
    lines.length = 0;
    vi.stubEnv("ENCRYPTION_KEY", "a-different-encryption-key-of-32-chars!");
    resetEncryptionKeyForTests();

    await expect(
      db.$transaction(async (tx) => {
        await tx.appSettings.update({ where: { userId: user.id }, data: { maintenanceMessage: "never saved" } });
      }),
    ).rejects.toThrow(StoredSecretError);
    expect((await raw.appSettings.findFirstOrThrow()).maintenanceMessage).toBe("");
    expect(await auditLines()).toEqual([]);
  });

  it("can still be replaced, and the write is not failed by the unreadable previous value", async () => {
    const { server } = await seedUnderAnotherKey();
    const updated = await db.mediaServer.update({
      where: { id: server.id },
      data: { accessToken: "entered-again" },
      select: { id: true, accessToken: true },
    });
    expect(updated.accessToken).toBe("entered-again");
    expect((await db.mediaServer.findUniqueOrThrow({ where: { id: server.id } })).accessToken).toBe("entered-again");
  });
});
