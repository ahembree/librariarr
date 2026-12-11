import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { clearMockSession, getMockSession } from "../../setup/mock-session";
import { callRoute, expectJson, createTestUser, createTestServer } from "../../setup/test-helpers";

// Mock bcrypt
const mockCompare = vi.hoisted(() => vi.fn());

vi.mock("bcryptjs", () => ({
  default: { compare: mockCompare },
  compare: mockCompare,
}));

// Mock rate limiter. The route reserves an attempt before the credential
// check and gives it back on success (see tests/integration/auth/login-lockout.test.ts
// for the real limiter).
const { mockPeek, mockReserve, mockSucceeded } = vi.hoisted(() => {
  const mockSucceeded = vi.fn();
  return {
    mockPeek: vi.fn((): Response | null => null),
    mockReserve: vi.fn(
      (): { refused: Response } | { refused: null; succeeded: () => void } => ({ refused: null, succeeded: mockSucceeded }),
    ),
    mockSucceeded,
  };
});
vi.mock("@/lib/rate-limit/rate-limiter", () => ({
  peekAuthRateLimit: mockPeek,
  reserveAuthAttempt: mockReserve,
  getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
}));

// Critical: redirect prisma to test database
vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});

// Suppress logger DB writes
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Import route handler AFTER mocks
import { POST } from "@/app/api/auth/local/login/route";
import { apiLogger } from "@/lib/logger";

describe("POST /api/auth/local/login", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
    vi.clearAllMocks();
    // clearAllMocks keeps implementations: a test's `mockResolvedValue(true)`
    // would otherwise answer every compare in the tests after it.
    mockCompare.mockReset().mockResolvedValue(false);
    // Default: not rate limited
    mockPeek.mockReturnValue(null);
    mockReserve.mockReturnValue({ refused: null, succeeded: mockSucceeded });
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  it("returns 400 on invalid body (missing fields)", async () => {
    const response = await callRoute(POST, {
      url: "/api/auth/local/login",
      method: "POST",
      body: {},
    });
    const body = await expectJson<{ error: string; details: string[] }>(response, 400);
    expect(body.error).toBe("Validation failed");
    expect(body.details).toEqual([
      "username: Invalid input: expected string, received undefined",
      "password: Invalid input: expected string, received undefined",
    ]);
  });

  it("returns 400 on empty username", async () => {
    const response = await callRoute(POST, {
      url: "/api/auth/local/login",
      method: "POST",
      body: { username: "", password: "somepassword" },
    });
    const body = await expectJson<{ error: string; details: string[] }>(response, 400);
    expect(body.error).toBe("Validation failed");
    expect(body.details).toEqual(["username: Username is required"]);
  });

  it("returns 401 when user is not found", async () => {
    // Local login on, or the toggle gate answers before the lookup is reached.
    await getTestPrisma().appSettings.create({
      data: { userId: (await createTestUser()).id, localAuthEnabled: true },
    });

    const response = await callRoute(POST, {
      url: "/api/auth/local/login",
      method: "POST",
      body: { username: "nonexistent", password: "password123" },
    });
    const body = await expectJson<{ error: string }>(response, 401);
    expect(body.error).toBe("Invalid username or password");
  });

  it("burns a bcrypt compare for an unknown username so timing does not reveal existence", async () => {
    await getTestPrisma().appSettings.create({
      data: { userId: (await createTestUser()).id, localAuthEnabled: true },
    });
    mockCompare.mockResolvedValue(false);

    const response = await callRoute(POST, {
      url: "/api/auth/local/login",
      method: "POST",
      body: { username: "nobody-here", password: "whatever" },
    });

    await expectJson(response, 401);
    expect(mockCompare).toHaveBeenCalledTimes(1);
    expect(mockCompare).toHaveBeenCalledWith("whatever", expect.stringMatching(/^\$2[aby]\$12\$/));
  });

  it("returns 401 when user has no password hash", async () => {
    // A local username but no passwordHash (a Plex/SSO-only account), with
    // local login on so the lookup is what answers.
    const prisma = getTestPrisma();
    const user = await createTestUser({ username: "plexuser" });
    await prisma.user.update({ where: { id: user.id }, data: { localUsername: "plexuser" } });
    await prisma.appSettings.create({ data: { userId: user.id, localAuthEnabled: true } });

    const response = await callRoute(POST, {
      url: "/api/auth/local/login",
      method: "POST",
      body: { username: "plexuser", password: "password123" },
    });
    const body = await expectJson<{ error: string }>(response, 401);
    expect(body.error).toBe("Invalid username or password");
    // Answered like an unknown name: the dummy compare, never a sign-in.
    expect(mockCompare).toHaveBeenCalledTimes(1);
    expect(mockCompare).toHaveBeenCalledWith("password123", expect.stringMatching(/^\$2[aby]\$12\$/));
    expect(mockSucceeded).not.toHaveBeenCalled();
    expect(getMockSession().isLoggedIn).toBe(false);
  });

  it("returns 401 when password does not match", async () => {
    const prisma = getTestPrisma();
    const user = await createTestUser({ username: "localuser" });
    await prisma.user.update({
      where: { id: user.id },
      data: {
        localUsername: "localuser",
        passwordHash: "hashed_correctpassword",
      },
    });
    // The route now gates on AppSettings.localAuthEnabled before doing the
    // bcrypt check (an auth-bypass-prevention measure for the case where
    // the admin disabled local login but a direct POST would otherwise
    // still authenticate). Tests that exercise the credential-check path
    // must opt into local auth.
    await prisma.appSettings.create({
      data: { userId: user.id, localAuthEnabled: true },
    });

    mockCompare.mockResolvedValue(false);

    const response = await callRoute(POST, {
      url: "/api/auth/local/login",
      method: "POST",
      // file deepcode ignore NoHardcodedPasswords/test: test file
      body: { username: "localuser", password: "wrongpassword" },
    });
    const body = await expectJson<{ error: string }>(response, 401);
    expect(body.error).toBe("Invalid username or password");
    expect(mockCompare).toHaveBeenCalledWith("wrongpassword", "hashed_correctpassword");
    // A failed sign-in stays charged.
    expect(mockReserve).toHaveBeenCalledTimes(1);
    expect(mockSucceeded).not.toHaveBeenCalled();
  });

  // A guessing run against the one admin account used to leave no record.
  describe("failed sign-ins are logged with the client address, never the credentials", () => {
    async function localAccount() {
      const prisma = getTestPrisma();
      const user = await createTestUser({ username: "localuser" });
      await prisma.user.update({
        where: { id: user.id },
        data: { localUsername: "localuser", passwordHash: "hashed_correctpassword" },
      });
      await prisma.appSettings.create({ data: { userId: user.id, localAuthEnabled: true } });
      return user;
    }
    const attempt = (body: Record<string, string>) =>
      callRoute(POST, {
        url: "/api/auth/local/login",
        method: "POST",
        headers: { "x-forwarded-for": "198.51.100.23" },
        body,
      });
    const failures = () => vi.mocked(apiLogger.warn).mock.calls;

    it("logs a wrong password", async () => {
      await localAccount();
      await expectJson(await attempt({ username: "localuser", password: "hunter2-wrong" }), 401);
      expect(failures()).toEqual([
        ["Auth", "Failed sign-in (password): wrong password", { address: "198.51.100.23" }],
      ]);
      expect(JSON.stringify(failures())).not.toContain("hunter2-wrong");
    });

    it("logs an unknown username without repeating it", async () => {
      await localAccount();
      await expectJson(await attempt({ username: "MyRealPassw0rd!", password: "x" }), 401);
      expect(failures()).toEqual([
        ["Auth", "Failed sign-in (password): unknown username", { address: "198.51.100.23" }],
      ]);
      expect(JSON.stringify(failures())).not.toContain("MyRealPassw0rd!");
    });

    it("logs an attempt made while password sign-in is off", async () => {
      const user = await createTestUser();
      await getTestPrisma().appSettings.create({ data: { userId: user.id, localAuthEnabled: false } });
      await expectJson(await attempt({ username: "localuser", password: "x" }), 401);
      expect(failures()).toEqual([
        ["Auth", "Failed sign-in (password): password sign-in is turned off", { address: "198.51.100.23" }],
      ]);
    });

    it("logs the address of a successful sign-in", async () => {
      await localAccount();
      mockCompare.mockResolvedValue(true);
      await expectJson(await attempt({ username: "localuser", password: "correctpassword" }), 200);
      expect(failures()).toEqual([]);
      expect(apiLogger.info).toHaveBeenCalledWith("Auth", 'Local login: "localuser"', { address: "198.51.100.23" });
    });
  });

  it("returns 200 on valid credentials", async () => {
    const prisma = getTestPrisma();
    const user = await createTestUser({ username: "localuser" });
    await prisma.user.update({
      where: { id: user.id },
      data: {
        localUsername: "localuser",
        passwordHash: "hashed_password",
      },
    });
    await prisma.appSettings.create({
      data: { userId: user.id, localAuthEnabled: true },
    });

    mockCompare.mockResolvedValue(true);

    const response = await callRoute(POST, {
      url: "/api/auth/local/login",
      method: "POST",
      body: { username: "localuser", password: "correctpassword" },
    });
    const body = await expectJson<{ authenticated: boolean; user: { id: string; username: string } }>(response, 200);
    expect(body.authenticated).toBe(true);
    expect(body.user.id).toBe(user.id);
    expect(body.user.username).toBe("localuser");
    expect(mockCompare).toHaveBeenCalledWith("correctpassword", "hashed_password");
    // A sign-in that succeeded is given back to the budget.
    expect(mockSucceeded).toHaveBeenCalledTimes(1);
    const session = getMockSession();
    expect(session).toMatchObject({ userId: user.id, isLoggedIn: true, sessionVersion: user.sessionVersion });
    // The cookie carries the identity only — never the Plex token (it stays
    // in the User row, see `SessionData`).
    expect("plexToken" in session).toBe(false);
  });

  it("handles case-insensitive username lookup", async () => {
    const prisma = getTestPrisma();
    const user = await createTestUser({ username: "LocalUser" });
    await prisma.user.update({
      where: { id: user.id },
      data: {
        localUsername: "localuser",
        passwordHash: "hashed_password",
      },
    });
    await prisma.appSettings.create({
      data: { userId: user.id, localAuthEnabled: true },
    });

    mockCompare.mockResolvedValue(true);

    const response = await callRoute(POST, {
      url: "/api/auth/local/login",
      method: "POST",
      body: { username: "LocalUser", password: "correctpassword" },
    });
    const body = await expectJson<{ authenticated: boolean }>(response, 200);
    expect(body.authenticated).toBe(true);
    expect(getMockSession().userId).toBe(user.id);
  });

  it("says whether the user has a media server, so the login page knows where to go", async () => {
    const prisma = getTestPrisma();
    const user = await createTestUser({ username: "localuser" });
    await prisma.user.update({
      where: { id: user.id },
      data: { localUsername: "localuser", passwordHash: "hashed_password" },
    });
    await prisma.appSettings.create({ data: { userId: user.id, localAuthEnabled: true } });
    mockCompare.mockResolvedValue(true);
    const login = async () =>
      expectJson<{ hasServers: boolean }>(
        await callRoute(POST, {
          url: "/api/auth/local/login",
          method: "POST",
          body: { username: "localuser", password: "correctpassword" },
        }),
        200,
      );

    expect((await login()).hasServers).toBe(false);
    await createTestServer(user.id, { enabled: false });
    expect((await login()).hasServers).toBe(true);
  });

  it("returns 429 when rate limited, before reading the body", async () => {
    mockPeek.mockReturnValue(
      Response.json(
        { error: "Too many attempts. Try again later." },
        { status: 429, headers: { "Retry-After": "60" } }
      )
    );

    // A body that would fail validation: answered 429, not 400, so the
    // limiter is consulted before the body is read.
    const response = await callRoute(POST, {
      url: "/api/auth/local/login",
      method: "POST",
      body: {},
    });
    const body = await expectJson<{ error: string }>(response, 429);
    expect(body.error).toBe("Too many attempts. Try again later.");
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(mockReserve).not.toHaveBeenCalled();
  });

  it("returns 429 when the reservation is refused, without comparing", async () => {
    const refused = Response.json({ error: "Too many attempts. Try again later." }, { status: 429 });
    mockReserve.mockReturnValue({ refused });
    mockCompare.mockResolvedValue(true);

    const response = await callRoute(POST, {
      url: "/api/auth/local/login",
      method: "POST",
      body: { username: "anyuser", password: "anypassword" },
    });
    await expectJson(response, 429);
    expect(mockCompare).not.toHaveBeenCalled();
  });

  it("does not reserve an attempt for a malformed body", async () => {
    const response = await callRoute(POST, { url: "/api/auth/local/login", method: "POST", body: {} });
    await expectJson(response, 400);
    expect(mockReserve).not.toHaveBeenCalled();
  });

  // Auth-bypass-prevention gate
  //
  // The login page hides the local form when the admin disables local auth
  // OR when SSO is active. Without these server-side checks, a direct POST
  // would still authenticate anyone with valid credentials — an auth-bypass
  // for the toggles the admin thought they had control over.

  it("returns 401 with generic error when localAuthEnabled is false (form hidden)", async () => {
    const prisma = getTestPrisma();
    const user = await createTestUser({ username: "localuser" });
    await prisma.user.update({
      where: { id: user.id },
      data: { localUsername: "localuser", passwordHash: "hashed_correct" },
    });
    await prisma.appSettings.create({
      data: { userId: user.id, localAuthEnabled: false },
    });
    mockCompare.mockResolvedValue(true);

    const response = await callRoute(POST, {
      url: "/api/auth/local/login",
      method: "POST",
      body: { username: "localuser", password: "correct" },
    });

    const body = await expectJson<{ error: string }>(response, 401);
    expect(body.error).toBe("Invalid username or password");
    // Bcrypt must NOT be reached — the gate rejects before credential check.
    expect(mockCompare).not.toHaveBeenCalled();
  });

  it("returns 401 with generic error when SSO is usable (SSO replaces local)", async () => {
    const prisma = getTestPrisma();
    const user = await createTestUser({ username: "localuser" });
    await prisma.user.update({
      where: { id: user.id },
      data: {
        localUsername: "localuser",
        passwordHash: "hashed_correct",
        ssoSubject: "abc",
        ssoIssuer: "https://idp.example.com",
        ssoEnabled: true,
      },
    });
    await prisma.appSettings.create({
      data: {
        userId: user.id,
        localAuthEnabled: true,
        ssoEnabled: true,
        ssoMode: "OIDC",
        oidcIssuer: "https://idp.example.com",
        oidcClientId: "client-1",
      },
    });
    mockCompare.mockResolvedValue(true);

    const response = await callRoute(POST, {
      url: "/api/auth/local/login",
      method: "POST",
      body: { username: "localuser", password: "correct" },
    });

    const body = await expectJson<{ error: string }>(response, 401);
    expect(body.error).toBe("Invalid username or password");
    expect(mockCompare).not.toHaveBeenCalled();
  });

  it("bypasses the localAuthEnabled gate when SSO_DISABLE_OVERRIDE is active", async () => {
    const originalOverride = process.env.SSO_DISABLE_OVERRIDE;
    process.env.SSO_DISABLE_OVERRIDE = "true";
    try {
      const prisma = getTestPrisma();
      const user = await createTestUser({ username: "localuser" });
      await prisma.user.update({
        where: { id: user.id },
        data: { localUsername: "localuser", passwordHash: "hashed_correct" },
      });
      // Toggle off in DB — but override should bypass.
      await prisma.appSettings.create({
        data: { userId: user.id, localAuthEnabled: false },
      });
      mockCompare.mockResolvedValue(true);

      const response = await callRoute(POST, {
        url: "/api/auth/local/login",
        method: "POST",
        body: { username: "localuser", password: "correct" },
      });

      const body = await expectJson<{ authenticated: boolean }>(response, 200);
      expect(body.authenticated).toBe(true);
      expect(mockCompare).toHaveBeenCalledExactlyOnceWith("correct", "hashed_correct");
    } finally {
      if (originalOverride === undefined) {
        delete process.env.SSO_DISABLE_OVERRIDE;
      } else {
        process.env.SSO_DISABLE_OVERRIDE = originalOverride;
      }
    }
  });
});
