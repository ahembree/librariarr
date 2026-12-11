/**
 * A lost encryption key must not lock the admin out. With the stored Plex
 * token unreadable, the sign-in routes that never use it still work — which
 * is what lets the admin reach the banner and Settings at all.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import bcrypt from "bcryptjs";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { clearMockSession, getMockSession, setMockSession } from "../../setup/mock-session";
import { callRoute, expectJson } from "../../setup/test-helpers";

const { mockSucceeded } = vi.hoisted(() => ({ mockSucceeded: vi.fn() }));
vi.mock("@/lib/rate-limit/rate-limiter", () => ({
  peekAuthRateLimit: vi.fn((): Response | null => null),
  reserveAuthAttempt: vi.fn(() => ({ refused: null, succeeded: mockSucceeded })),
  getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
}));

// The app's client: these routes must work through the encryption layer.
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

import { POST as login } from "@/app/api/auth/local/login/route";
import { POST as logout } from "@/app/api/auth/logout/route";
import { prisma as db } from "@/lib/db";
import { resetEncryptionKeyForTests } from "@/lib/secrets/key";
import { StoredSecretError, markSecretsUnreadable } from "@/lib/secrets/stored-secrets";

const raw = getTestPrisma();

/** An admin with a password and a Plex token, then a start under another key. */
async function adminUnderLostKey() {
  const user = await db.user.create({
    data: {
      username: "admin",
      localUsername: "admin",
      passwordHash: await bcrypt.hash("correct horse battery", 4),
      plexId: "plex-1",
      plexToken: "plex-token",
    },
  });
  await db.appSettings.create({ data: { userId: user.id, localAuthEnabled: true } });
  vi.stubEnv("ENCRYPTION_KEY", "a-different-encryption-key-of-32-chars!");
  resetEncryptionKeyForTests();
  // The token really is unreadable now.
  await expect(db.user.findUniqueOrThrow({ where: { id: user.id } })).rejects.toThrow(StoredSecretError);
  return user;
}

beforeEach(async () => {
  await cleanDatabase();
  clearMockSession();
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

describe("signing in while the stored Plex token cannot be decrypted", () => {
  it("accepts the password", async () => {
    const user = await adminUnderLostKey();

    const response = await callRoute(login, {
      url: "/api/auth/local/login",
      method: "POST",
      body: { username: "admin", password: "correct horse battery" },
    });
    const body = await expectJson<{ authenticated: boolean; user: { id: string } }>(response, 200);
    expect(body.authenticated).toBe(true);
    expect(body.user.id).toBe(user.id);
    expect(getMockSession()).toMatchObject({ userId: user.id, isLoggedIn: true });
  });

  it("still refuses a wrong password", async () => {
    await adminUnderLostKey();
    const response = await callRoute(login, {
      url: "/api/auth/local/login",
      method: "POST",
      body: { username: "admin", password: "not the password" },
    });
    await expectJson(response, 401);
  });

  it("signs out and revokes the session", async () => {
    const user = await adminUnderLostKey();
    setMockSession({ userId: user.id, isLoggedIn: true, sessionVersion: 0 });

    const response = await callRoute(logout, { url: "/api/auth/logout", method: "POST" });
    expect(response.status).toBeLessThan(400);
    expect((await raw.user.findUniqueOrThrow({ where: { id: user.id } })).sessionVersion).toBe(1);
  });
});
