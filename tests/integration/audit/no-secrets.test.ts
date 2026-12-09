/**
 * No credential reaches the audit trail: every field that holds one is pushed
 * through every write the extension logs — create, update, upsert, the bulk
 * forms, a nested relation write, a JSON copy, a URL carrying one, a failed
 * write — and no line, no line's meta and no console note may contain it.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { createTestUser } from "../../setup/test-helpers";
import { withAuditTrail, logAuditChange, describeAuditError } from "@/lib/audit/prisma-audit";
import { markAuditSignedIn, withAuditRequestScope } from "@/lib/audit/context";
import { MASKED } from "@/lib/audit/diff";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const written: string[] = [];
const sink = vi.fn((message: string, meta: Record<string, unknown>) => {
  written.push(JSON.stringify({ message, meta }));
});
const audited = withAuditTrail(getTestPrisma(), sink);
let consoleOutput: string[] = [];
const secrets: string[] = [];

/** A credential value that must never be seen again. */
function secret(label: string): string {
  const value = `SECRET-${label}-${randomUUID()}`;
  secrets.push(value);
  return value;
}

async function asAdmin<T>(fn: () => Promise<T>): Promise<T> {
  return withAuditRequestScope(new Request("http://localhost/api/test", { method: "PUT" }), async () => {
    markAuditSignedIn();
    return fn();
  });
}

/** The lines are written after the write returns. */
async function settled(atLeast: number) {
  await vi.waitFor(() => expect(written.length).toBeGreaterThanOrEqual(atLeast));
  await new Promise((resolve) => setTimeout(resolve, 30));
}

beforeEach(async () => {
  await cleanDatabase();
  written.length = 0;
  secrets.length = 0;
  consoleOutput = [];
  for (const level of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      consoleOutput.push(args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(" "));
    });
  }
});

afterEach(() => {
  const everything = [...written, ...consoleOutput].join("\n");
  for (const value of secrets) expect(everything).not.toContain(value);
  vi.restoreAllMocks();
});

afterAll(async () => {
  await cleanDatabase();
  await disconnectTestDb();
});

describe("the audit trail never prints a credential", () => {
  it("User: the Plex token and password hash, through create, update, upsert, the bulk forms and delete", async () => {
    await asAdmin(async () => {
      const user = await audited.user.create({
        data: { username: "admin", plexId: "p1", plexToken: secret("plex"), passwordHash: secret("hash") },
      });
      await audited.user.update({ where: { id: user.id }, data: { plexToken: secret("plex2"), passwordHash: { set: secret("hash2") } } });
      await audited.user.update({ where: { id: user.id }, data: { plexToken: null } });
      await audited.user.upsert({ where: { id: user.id }, create: { username: "x" }, update: { plexToken: secret("plex3") } });
      await audited.user.updateMany({ where: { id: user.id }, data: { passwordHash: secret("hash3") } });
      await audited.user.createMany({ data: [{ username: "b", plexId: "p2", plexToken: secret("plex4") }] });
      await audited.user.deleteMany({ where: { plexId: "p2" } });
      await audited.user.delete({ where: { id: user.id } });
    });
    await settled(8);
    expect(written.join("\n")).toContain(MASKED);
  });

  it("AppSettings: every credential, the JSON copy of the SSO secret, and a URL carrying one", async () => {
    const user = await createTestUser();
    await asAdmin(async () => {
      const settings = await audited.appSettings.create({
        data: {
          userId: user.id,
          discordWebhookUrl: `https://discord.com/api/webhooks/1/${secret("webhook")}`,
          oidcClientSecret: secret("oidc"),
          backupEncryptionPassword: secret("backup"),
          aiApiKey: secret("ai"),
          aiBaseUrl: `https://user:${secret("url-pass")}@llm.lan/v1?key=${secret("url-key")}`,
        },
      });
      await audited.appSettings.update({
        where: { id: settings.id },
        data: {
          oidcClientSecret: secret("oidc2"),
          previousSsoConfig: { ssoMode: "oidc", oidcClientSecret: secret("oidc-copy"), nested: [{ apiKey: secret("deep") }] },
          aiBaseUrl: `https://llm.lan/v2?token=${secret("url-token")}#${secret("url-frag")}`,
          discordWebhookUrl: `https://discord.com/api/webhooks/2/${secret("webhook2")}`,
        },
      });
      await audited.appSettings.updateMany({ where: { userId: user.id }, data: { aiApiKey: secret("ai2") } });
      // A nested relation write through the user.
      await audited.user.update({
        where: { id: user.id },
        data: { appSettings: { update: { backupEncryptionPassword: secret("backup2"), aiApiKey: secret("ai3") } } },
      });
      await audited.appSettings.delete({ where: { id: settings.id } });
    });
    await settled(5);
  });

  it("media servers and every integration: the token or key, and a URL carrying one", async () => {
    const user = await createTestUser();
    await asAdmin(async () => {
      const server = await audited.mediaServer.create({
        data: {
          userId: user.id,
          name: "Plex",
          type: "PLEX",
          url: `http://plex:32400?X-Plex-Token=${secret("plex-url")}`,
          accessToken: secret("server-token"),
        },
      });
      await audited.mediaServer.update({ where: { id: server.id }, data: { accessToken: secret("server-token2") } });
      await audited.mediaServer.delete({ where: { id: server.id } });

      const url = () => `http://admin:${secret("arr-pass")}@arr.lan:8989`;
      const sonarr = await audited.sonarrInstance.create({ data: { userId: user.id, name: "S", url: url(), apiKey: secret("sonarr") } });
      await audited.sonarrInstance.update({ where: { id: sonarr.id }, data: { apiKey: secret("sonarr2"), url: url() } });
      const radarr = await audited.radarrInstance.create({ data: { userId: user.id, name: "R", url: url(), apiKey: secret("radarr") } });
      await audited.radarrInstance.updateMany({ where: { id: radarr.id }, data: { apiKey: secret("radarr2") } });
      await audited.lidarrInstance.createMany({ data: [{ userId: user.id, name: "L", url: url(), apiKey: secret("lidarr") }] });
      await audited.seerrInstance.create({ data: { userId: user.id, name: "Se", url: url(), apiKey: secret("seerr") } });
      await audited.tracearrInstance.create({ data: { userId: user.id, name: "T", url: url(), apiKey: secret("tracearr") } });
      await audited.sonarrInstance.deleteMany({ where: { userId: user.id } });
    });
    await settled(10);
  });

  it("API keys: the hash, including in a bulk write's where", async () => {
    const user = await createTestUser();
    const keyHash = secret("key-hash");
    await asAdmin(async () => {
      await audited.apiKey.create({ data: { userId: user.id, name: "k", prefix: "lbr_abcdef", keyHash, scopes: ["read"] } });
      // Nothing a bulk write finds is listed with its hash, and its where is masked too.
      await audited.apiKey.updateMany({ where: { keyHash }, data: { name: "renamed" } });
      await audited.apiKey.deleteMany({ where: { keyHash } });
    });
    await settled(3);
  });

  it("a write that fails, and a line that cannot be read or written, leave no credential on the console", async () => {
    const user = await createTestUser();
    const keyHash = secret("dup-hash");
    await audited.apiKey.create({ data: { userId: user.id, name: "a", prefix: "lbr_aaaaaa", keyHash, scopes: [] } });
    await expect(
      audited.apiKey.create({ data: { userId: user.id, name: "b", prefix: "lbr_bbbbbb", keyHash, scopes: [] } }),
    ).rejects.toThrow();

    const failing = withAuditTrail(getTestPrisma(), () => {
      throw new Error(`sink failed for ${keyHash}`.replace(keyHash, "the key"));
    });
    await failing.apiKey.updateMany({ where: { keyHash }, data: { name: "c" } });
    await logAuditChange("ApiKey", "raw write", { keyHash: MASKED }, sink);
    await settled(2);
  });

  it("the console note for a failed line carries the error's first line only", () => {
    const error = Object.assign(new Error(`Invalid \`prisma.apiKey.findMany()\` invocation:\n\n{ where: { keyHash: "${secret("prisma-msg")}" } }`), {
      code: "P2010",
    });
    const note = describeAuditError(error);
    expect(note).toBe("Error P2010: Invalid `prisma.apiKey.findMany()` invocation:");
    consoleOutput.push(note);
  });
});
