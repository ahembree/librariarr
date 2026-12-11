import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// The global setup file (tests/setup/mock-session.ts) mocks @/lib/auth/session
// for every test. This file is the exception — it tests the REAL module, so opt
// out of that global mock and drive its dependencies instead.
vi.unmock("@/lib/auth/session");

/**
 * Unit tests for the iron-session wrapper. Auth/session handling is security
 * critical, so this exercises every branch of secret resolution, the Secure
 * cookie attribute, and session validation — all with iron-session, next/headers,
 * the DB, and fs mocked (no real cookies/files/DB).
 *
 * `getSessionOptions` memoizes the secret + cookie options on first use, so each
 * test resets the module registry and re-applies mocks via `vi.doMock` (which,
 * unlike hoisted `vi.mock`, applies to the dynamic import that follows a reset).
 */
const mockGetIronSession = vi.fn();
const mockCookies = vi.fn();
const mockHeaders = vi.fn();
const mockUserFindUnique = vi.fn();
const mockFs = {
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
};
const mockLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const ORIG_SECRET = process.env.SESSION_SECRET;
const ORIG_COOKIE_SECURE = process.env.COOKIE_SECURE;
const VALID_SECRET = "x".repeat(40);

type SessionModule = typeof import("@/lib/auth/session");
const load = (): Promise<SessionModule> => import("@/lib/auth/session");

beforeEach(() => {
  vi.resetModules();
  mockGetIronSession.mockReset();
  mockCookies.mockReset().mockResolvedValue({ get: vi.fn(), set: vi.fn() });
  mockHeaders.mockReset().mockResolvedValue(new Headers());
  mockUserFindUnique.mockReset();
  for (const f of Object.values(mockFs)) f.mockReset();
  mockFs.existsSync.mockReturnValue(false);
  for (const f of Object.values(mockLogger)) f.mockReset();

  // doMock (not hoisted) applies to the dynamic import() each test performs
  // after the registry reset above.
  vi.doMock("iron-session", () => ({ getIronSession: mockGetIronSession }));
  vi.doMock("next/headers", () => ({ cookies: mockCookies, headers: mockHeaders }));
  vi.doMock("@/lib/db", () => ({ prisma: { user: { findUnique: mockUserFindUnique } } }));
  vi.doMock("@/lib/logger", () => ({ logger: mockLogger }));
  vi.doMock("fs", () => ({ default: mockFs, ...mockFs }));

  // Default: a valid env secret so getSession() succeeds unless a test overrides.
  process.env.SESSION_SECRET = VALID_SECRET;
  delete process.env.COOKIE_SECURE;
});

afterEach(() => {
  vi.doUnmock("iron-session");
  vi.doUnmock("next/headers");
  vi.doUnmock("@/lib/db");
  vi.doUnmock("@/lib/logger");
  vi.doUnmock("fs");
  if (ORIG_SECRET === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = ORIG_SECRET;
  if (ORIG_COOKIE_SECURE === undefined) delete process.env.COOKIE_SECURE;
  else process.env.COOKIE_SECURE = ORIG_COOKIE_SECURE;
});

/** Read the SessionOptions getSession() passed to getIronSession. */
function lastSessionOptions(): {
  password: string;
  cookieName: string;
  ttl: number;
  cookieOptions: { secure: boolean; httpOnly: boolean; sameSite: string; maxAge: number };
} {
  return mockGetIronSession.mock.calls.at(-1)![1];
}

describe("getSession — session options & secret resolution", () => {
  it("uses SESSION_SECRET from the environment when it is >= 32 chars", async () => {
    mockGetIronSession.mockResolvedValue({});
    const { getSession } = await load();
    await getSession();

    const opts = lastSessionOptions();
    expect(opts.password).toBe(VALID_SECRET);
    expect(opts.cookieName).toBe("librariarr_session");
    expect(opts.cookieOptions.httpOnly).toBe(true);
    expect(opts.cookieOptions.sameSite).toBe("lax");
    expect(opts.cookieOptions.maxAge).toBe(60 * 60 * 24 * 30);
    // The seal TTL must match the cookie's Max-Age: iron-session defaults it
    // to 14 days, which silently ended "30-day" sessions after two weeks.
    expect(opts.ttl).toBe(opts.cookieOptions.maxAge);
    expect(mockFs.existsSync).not.toHaveBeenCalled();
  });

  it("throws when SESSION_SECRET is set but shorter than 32 chars", async () => {
    process.env.SESSION_SECRET = "too-short";
    mockGetIronSession.mockResolvedValue({});
    const { getSession } = await load();
    await expect(getSession()).rejects.toThrow(/at least 32 characters/i);
  });

  it("reads a persisted secret file when no env secret is set", async () => {
    delete process.env.SESSION_SECRET;
    const fileSecret = "f".repeat(64);
    mockFs.existsSync.mockReturnValue(true);
    mockFs.readFileSync.mockReturnValue(`${fileSecret}\n`);
    mockGetIronSession.mockResolvedValue({});

    const { getSession } = await load();
    await getSession();

    expect(lastSessionOptions().password).toBe(fileSecret);
    expect(mockFs.readFileSync).toHaveBeenCalledWith("/config/.session-secret", "utf-8");
    expect(mockLogger.info).toHaveBeenCalledExactlyOnceWith(
      "session",
      "Using auto-generated session secret from /config/.session-secret",
    );
    expect(mockFs.writeFileSync).not.toHaveBeenCalled();
  });

  it("generates and persists a new secret when none exists", async () => {
    delete process.env.SESSION_SECRET;
    mockFs.existsSync.mockReturnValue(false);
    mockGetIronSession.mockResolvedValue({});

    const { getSession } = await load();
    await getSession();

    const opts = lastSessionOptions();
    expect(opts.password).toMatch(/^[0-9a-f]{64}$/);
    expect(mockFs.mkdirSync).toHaveBeenCalledWith("/config", { recursive: true });
    expect(mockFs.writeFileSync).toHaveBeenCalledWith(
      "/config/.session-secret",
      expect.stringMatching(/^[0-9a-f]{64}\n$/),
      expect.objectContaining({ mode: 0o600 }),
    );
    expect(mockLogger.info).toHaveBeenCalledExactlyOnceWith(
      "session",
      "No SESSION_SECRET configured — auto-generated and saved to /config/.session-secret",
    );
  });

  it("falls back to generating a secret when the persisted file is too short", async () => {
    delete process.env.SESSION_SECRET;
    mockFs.existsSync.mockReturnValue(true);
    mockFs.readFileSync.mockReturnValue("short\n");
    mockGetIronSession.mockResolvedValue({});

    const { getSession } = await load();
    await getSession();

    expect(lastSessionOptions().password).toMatch(/^[0-9a-f]{64}$/);
    // The generated secret replaces the short one in the file.
    expect(mockFs.writeFileSync).toHaveBeenCalledExactlyOnceWith(
      "/config/.session-secret",
      `${lastSessionOptions().password}\n`,
      expect.objectContaining({ mode: 0o600 }),
    );
  });

  it("falls back to generating a secret when the file is unreadable", async () => {
    delete process.env.SESSION_SECRET;
    mockFs.existsSync.mockReturnValue(true);
    mockFs.readFileSync.mockImplementation(() => { throw new Error("EACCES"); });
    mockGetIronSession.mockResolvedValue({});

    const { getSession } = await load();
    await getSession();

    expect(lastSessionOptions().password).toMatch(/^[0-9a-f]{64}$/);
  });

  it("still returns a generated secret (with a warning) when persisting fails", async () => {
    delete process.env.SESSION_SECRET;
    mockFs.existsSync.mockReturnValue(false);
    mockFs.writeFileSync.mockImplementation(() => { throw new Error("EROFS: read-only filesystem"); });
    mockGetIronSession.mockResolvedValue({});

    const { getSession } = await load();
    await getSession();

    expect(lastSessionOptions().password).toMatch(/^[0-9a-f]{64}$/);
    expect(mockLogger.warn).toHaveBeenCalledExactlyOnceWith(
      "session",
      expect.stringContaining("could not persist to /config/.session-secret"),
      { error: "EROFS: read-only filesystem" },
    );
  });

  it("memoizes options across calls (single secret resolution)", async () => {
    delete process.env.SESSION_SECRET;
    mockFs.existsSync.mockReturnValue(false);
    mockGetIronSession.mockResolvedValue({});

    const { getSession } = await load();
    await getSession();
    await getSession();

    expect(mockGetIronSession).toHaveBeenCalledTimes(2);
    expect(mockFs.writeFileSync).toHaveBeenCalledTimes(1);
    const [first, second] = mockGetIronSession.mock.calls;
    expect(first[1].password).toBe(second[1].password);
  });
});

describe("getSession — Secure cookie attribute (COOKIE_SECURE)", () => {
  it.each([
    ["true", true],
    ["1", true],
    ["yes", true],
    ["TRUE", true],
    ["  Yes  ", true],
    ["false", false],
    ["0", false],
    ["no", false],
    ["nonsense", false],
  ])("COOKIE_SECURE=%j → secure %s", async (raw, expected) => {
    process.env.COOKIE_SECURE = raw;
    mockGetIronSession.mockResolvedValue({});
    const { getSession } = await load();
    await getSession();
    expect(lastSessionOptions().cookieOptions.secure).toBe(expected);
  });

  it("infers secure=true from x-forwarded-proto: https when COOKIE_SECURE is unset", async () => {
    delete process.env.COOKIE_SECURE;
    mockHeaders.mockResolvedValue(new Headers({ "x-forwarded-proto": "https" }));
    mockGetIronSession.mockResolvedValue({});
    const { getSession } = await load();
    await getSession();
    expect(lastSessionOptions().cookieOptions.secure).toBe(true);
  });

  it("uses the first hop of a chained x-forwarded-proto", async () => {
    delete process.env.COOKIE_SECURE;
    mockHeaders.mockResolvedValue(new Headers({ "x-forwarded-proto": "https, http" }));
    mockGetIronSession.mockResolvedValue({});
    const { getSession } = await load();
    await getSession();
    expect(lastSessionOptions().cookieOptions.secure).toBe(true);
  });

  it("an explicit COOKIE_SECURE=false overrides an HTTPS request", async () => {
    process.env.COOKIE_SECURE = "false";
    mockHeaders.mockResolvedValue(new Headers({ "x-forwarded-proto": "https" }));
    mockGetIronSession.mockResolvedValue({});
    const { getSession } = await load();
    await getSession();
    expect(lastSessionOptions().cookieOptions.secure).toBe(false);
  });

  it("stays insecure when headers() is unavailable (outside a request)", async () => {
    delete process.env.COOKIE_SECURE;
    mockHeaders.mockRejectedValue(new Error("headers() called outside a request scope"));
    mockGetIronSession.mockResolvedValue({});
    const { getSession } = await load();
    await getSession();
    expect(lastSessionOptions().cookieOptions.secure).toBe(false);
  });

  it("defaults secure to false when COOKIE_SECURE is unset and the request is plain HTTP", async () => {
    delete process.env.COOKIE_SECURE;
    mockGetIronSession.mockResolvedValue({});
    const { getSession } = await load();
    await getSession();
    expect(lastSessionOptions().cookieOptions.secure).toBe(false);
  });
});

describe("rotateSession", () => {
  it("destroys the incoming session and hands back a freshly read one", async () => {
    const destroy = vi.fn();
    const previous = { userId: "old", isLoggedIn: true, destroy };
    const fresh = { destroy: vi.fn() };
    mockGetIronSession.mockResolvedValueOnce(previous).mockResolvedValueOnce(fresh);

    const { rotateSession } = await load();
    const before = Date.now();
    const returned = await rotateSession();

    expect(destroy).toHaveBeenCalledTimes(1);
    // The returned session must be the one read AFTER the destroy: iron-session
    // refuses to save a destroyed session that has been written back into.
    expect(returned).toBe(fresh);
    expect(mockGetIronSession).toHaveBeenCalledTimes(2);
    // Every login is stamped with its time, for the recent-sign-in checks.
    expect(returned.authenticatedAt).toBeGreaterThanOrEqual(before);
    expect(returned.authenticatedAt).toBeLessThanOrEqual(Date.now());
    expect(fresh.destroy).not.toHaveBeenCalled();
  });

  it("reads both sessions from the same cookie store with the same options", async () => {
    const cookieStore = { get: vi.fn(), set: vi.fn() };
    mockCookies.mockResolvedValue(cookieStore);
    mockGetIronSession.mockResolvedValue({ destroy: vi.fn() });

    const { rotateSession } = await load();
    await rotateSession();

    const [first, second] = mockGetIronSession.mock.calls;
    expect(first[0]).toBe(cookieStore);
    expect(second[0]).toBe(cookieStore);
    expect(first[1]).toEqual(second[1]);
    expect((first[1] as { password: string }).password).toBe(VALID_SECRET);
  });
});

describe("isSessionValid", () => {
  it("returns false when the session is not logged in", async () => {
    mockGetIronSession.mockResolvedValue({ isLoggedIn: false });
    const { isSessionValid } = await load();
    expect(await isSessionValid()).toBe(false);
    expect(mockUserFindUnique).not.toHaveBeenCalled();
  });

  it("returns false when logged in but there is no userId", async () => {
    mockGetIronSession.mockResolvedValue({ isLoggedIn: true });
    const { isSessionValid } = await load();
    expect(await isSessionValid()).toBe(false);
    expect(mockUserFindUnique).not.toHaveBeenCalled();
  });

  it("returns true when the user exists and the session version matches", async () => {
    mockGetIronSession.mockResolvedValue({ isLoggedIn: true, authenticatedAt: Date.now(), userId: "u1", sessionVersion: 3 });
    mockUserFindUnique.mockResolvedValue({ id: "u1", sessionVersion: 3 });
    const { isSessionValid } = await load();
    expect(await isSessionValid()).toBe(true);
  });

  it("returns false when the session carries no version (unrevocable cookies are not honoured)", async () => {
    mockGetIronSession.mockResolvedValue({ isLoggedIn: true, authenticatedAt: Date.now(), userId: "u1" });
    mockUserFindUnique.mockResolvedValue({ id: "u1", sessionVersion: 7 });
    const { isSessionValid } = await load();
    expect(await isSessionValid()).toBe(false);
    expect(mockUserFindUnique).not.toHaveBeenCalled();
  });

  it("returns false when the session version is stale", async () => {
    mockGetIronSession.mockResolvedValue({ isLoggedIn: true, authenticatedAt: Date.now(), userId: "u1", sessionVersion: 1 });
    mockUserFindUnique.mockResolvedValue({ id: "u1", sessionVersion: 2 });
    const { isSessionValid } = await load();
    expect(await isSessionValid()).toBe(false);
  });

  it("returns false when the user no longer exists", async () => {
    mockGetIronSession.mockResolvedValue({ isLoggedIn: true, authenticatedAt: Date.now(), userId: "ghost", sessionVersion: 1 });
    mockUserFindUnique.mockResolvedValue(null);
    const { isSessionValid } = await load();
    expect(await isSessionValid()).toBe(false);
  });

  it("returns false when the database lookup throws", async () => {
    mockGetIronSession.mockResolvedValue({ isLoggedIn: true, authenticatedAt: Date.now(), userId: "u1", sessionVersion: 1 });
    mockUserFindUnique.mockRejectedValue(new Error("db down"));
    const { isSessionValid } = await load();
    expect(await isSessionValid()).toBe(false);
  });
});

/**
 * The revocation check lives in `getSession` itself so that every
 * `if (!session.isLoggedIn) return 401` in the API refuses a revoked cookie —
 * previously only the page layout checked, and a password change left the
 * stale cookie with full API access.
 */
describe("getSession — enforces revocation against the User row", () => {
  it("passes a current session through untouched", async () => {
    const raw = { isLoggedIn: true, authenticatedAt: Date.now(), userId: "u1", sessionVersion: 3 };
    mockGetIronSession.mockResolvedValue(raw);
    mockUserFindUnique.mockResolvedValue({ sessionVersion: 3 });
    const { getSession } = await load();
    const session = await getSession();
    expect(session.isLoggedIn).toBe(true);
    expect(session.userId).toBe("u1");
    expect(mockUserFindUnique).toHaveBeenCalledWith({
      where: { id: "u1" },
      select: { sessionVersion: true },
    });
  });

  it("downgrades a session whose version is stale to logged-out, without saving", async () => {
    const save = vi.fn();
    mockGetIronSession.mockResolvedValue({
      isLoggedIn: true,
      authenticatedAt: Date.now(),
      userId: "u1",
      sessionVersion: 1,
      save,
    });
    mockUserFindUnique.mockResolvedValue({ sessionVersion: 2 });
    const { getSession } = await load();
    const session = await getSession();
    expect(session.isLoggedIn).toBe(false);
    expect(session.userId).toBeUndefined();
    expect(session.sessionVersion).toBeUndefined();
    expect(save).not.toHaveBeenCalled();
  });

  it("downgrades a session whose user no longer exists", async () => {
    mockGetIronSession.mockResolvedValue({ isLoggedIn: true, authenticatedAt: Date.now(), userId: "ghost", sessionVersion: 1 });
    mockUserFindUnique.mockResolvedValue(null);
    const { getSession } = await load();
    const session = await getSession();
    expect(session.isLoggedIn).toBe(false);
    expect(session.userId).toBeUndefined();
  });

  // Older releases sealed the Plex token into the cookie. Such a cookie is
  // downgraded (the admin signs in once) and the field is dropped, so a later
  // save cannot re-seal the token.
  it("does not honour a cookie sealed with the Plex token in it, and drops the field", async () => {
    const save = vi.fn();
    mockGetIronSession.mockResolvedValue({
      isLoggedIn: true,
      authenticatedAt: Date.now(),
      userId: "u1",
      sessionVersion: 3,
      plexToken: "tok",
      save,
    });
    mockUserFindUnique.mockResolvedValue({ sessionVersion: 3 });
    const { getSession } = await load();
    const session = await getSession();
    expect(session.isLoggedIn).toBe(false);
    expect(session.userId).toBeUndefined();
    expect("plexToken" in session).toBe(false);
    expect(mockUserFindUnique).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("drops the legacy Plex token field from an anonymous cookie too", async () => {
    mockGetIronSession.mockResolvedValue({ isLoggedIn: false, plexToken: "tok" });
    const { getSession } = await load();
    const session = await getSession();
    expect("plexToken" in session).toBe(false);
  });

  it("fails closed when the database lookup throws", async () => {
    mockGetIronSession.mockResolvedValue({ isLoggedIn: true, authenticatedAt: Date.now(), userId: "u1", sessionVersion: 1 });
    mockUserFindUnique.mockRejectedValue(new Error("db down"));
    const { getSession } = await load();
    const session = await getSession();
    expect(session.isLoggedIn).toBe(false);
  });

  it("does not touch the database for an anonymous session", async () => {
    mockGetIronSession.mockResolvedValue({ isLoggedIn: false, oidcState: "abc" });
    const { getSession } = await load();
    const session = await getSession();
    expect(session.isLoggedIn).toBe(false);
    expect(session.oidcState).toBe("abc");
    expect(mockUserFindUnique).not.toHaveBeenCalled();
  });

  it("getRawSession skips the check (login flows only)", async () => {
    mockGetIronSession.mockResolvedValue({ isLoggedIn: true, authenticatedAt: Date.now(), userId: "u1", sessionVersion: 1 });
    mockUserFindUnique.mockResolvedValue({ sessionVersion: 99 });
    const { getRawSession } = await load();
    const session = await getRawSession();
    expect(session.isLoggedIn).toBe(true);
    expect(mockUserFindUnique).not.toHaveBeenCalled();
  });

  // The seal's 30 days count from the last save(), and several routes save a
  // signed-in session without any credential (starting an OIDC handshake
  // writes into whatever session the visitor carries) — so a copied cookie
  // could be kept alive by one request a month. The login's own age cannot.
  describe("a login older than the session lifetime", () => {
    const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;

    it("is not honoured, whatever the seal says, and the row is not even read", async () => {
      mockGetIronSession.mockResolvedValue({
        isLoggedIn: true,
        authenticatedAt: Date.now() - THIRTY_DAYS - 1000,
        userId: "u1",
        sessionVersion: 3,
      });
      mockUserFindUnique.mockResolvedValue({ sessionVersion: 3 });
      const { getSession } = await load();
      const session = await getSession();
      expect(session.isLoggedIn).toBe(false);
      expect(session.userId).toBeUndefined();
      expect(mockUserFindUnique).not.toHaveBeenCalled();
    });

    it("is honoured up to the limit", async () => {
      mockGetIronSession.mockResolvedValue({
        isLoggedIn: true,
        authenticatedAt: Date.now() - THIRTY_DAYS + 60_000,
        userId: "u1",
        sessionVersion: 3,
      });
      mockUserFindUnique.mockResolvedValue({ sessionVersion: 3 });
      const { getSession } = await load();
      expect((await getSession()).isLoggedIn).toBe(true);
    });

    it("includes a session that cannot show when it signed in", async () => {
      mockGetIronSession.mockResolvedValue({ isLoggedIn: true, userId: "u1", sessionVersion: 3 });
      mockUserFindUnique.mockResolvedValue({ sessionVersion: 3 });
      const { getSession } = await load();
      expect((await getSession()).isLoggedIn).toBe(false);
    });

    it("isPastSessionLifetime", async () => {
      const { isPastSessionLifetime, SESSION_LIFETIME_SECONDS } = await load();
      const now = 1_800_000_000_000;
      expect(SESSION_LIFETIME_SECONDS * 1000).toBe(THIRTY_DAYS);
      expect(isPastSessionLifetime(now, now)).toBe(false);
      expect(isPastSessionLifetime(now - THIRTY_DAYS, now)).toBe(false);
      expect(isPastSessionLifetime(now - THIRTY_DAYS - 1, now)).toBe(true);
      expect(isPastSessionLifetime(undefined, now)).toBe(true);
    });
  });
});
