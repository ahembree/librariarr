import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.unmock("@/lib/auth/session");

/**
 * Session rotation against the REAL iron-session.
 *
 * Every login path (setup, local login, both Plex token branches, the OIDC
 * callback, forward-auth) signs the visitor out before signing the user in, so
 * a pre-seeded cookie can't survive into the authenticated session and a stale
 * Plex token or half-finished OIDC handshake can't leak across logins. The
 * obvious spelling of that — `session.destroy()` then write the new fields then
 * `save()` on the SAME object — is rejected by iron-session, because those
 * writes would restore the very cookie the destroy just cleared.
 *
 * The rest of the suite mocks iron-session, which means it cannot see that
 * rejection: it would pass against a library that throws on every single login.
 * This file therefore drives the real library over an in-memory cookie store,
 * which is the only place the actual sign-out-then-sign-in semantics are
 * checked.
 */

/** Minimal stand-in for the cookie store `next/headers` cookies() returns. */
function makeCookieStore(seed = new Map<string, string>()) {
  const jar = new Map(seed);
  return {
    jar,
    get(name: string) {
      const value = jar.get(name);
      return value === undefined ? undefined : { name, value };
    },
    set(name: string | { name: string; value: string }, value?: string) {
      if (typeof name === "object") jar.set(name.name, name.value);
      else jar.set(name, value ?? "");
    },
    delete(name: string) {
      jar.delete(name);
    },
  };
}

const SECRET = "rotation-secret-that-is-long-enough-for-iron!!";
const ORIG_SECRET = process.env.SESSION_SECRET;

let store: ReturnType<typeof makeCookieStore>;
// `getSession` checks a logged-in cookie against the User row; the tests
// below point this at the version they stamp so the round-trip is honoured.
const mockFindUnique = vi.fn();

type SessionModule = typeof import("@/lib/auth/session");
const load = (): Promise<SessionModule> => import("@/lib/auth/session");

beforeEach(() => {
  vi.resetModules();
  store = makeCookieStore();
  process.env.SESSION_SECRET = SECRET;
  vi.doMock("next/headers", () => ({ cookies: async () => store }));
  mockFindUnique.mockReset();
  vi.doMock("@/lib/db", () => ({ prisma: { user: { findUnique: mockFindUnique } } }));
  vi.doMock("@/lib/logger", () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  }));
});

afterEach(() => {
  vi.doUnmock("next/headers");
  vi.doUnmock("@/lib/db");
  vi.doUnmock("@/lib/logger");
  if (ORIG_SECRET === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = ORIG_SECRET;
});

describe("rotateSession (real iron-session)", () => {
  it("a saved login cookie is refused once the User row's version moves on", async () => {
    const { rotateSession, getSession } = await load();

    const session = await rotateSession();
    session.userId = "user-1";
    session.isLoggedIn = true;
    session.sessionVersion = 4;
    await session.save();

    mockFindUnique.mockResolvedValue({ sessionVersion: 5 });
    const readBack = await getSession();
    expect(readBack.isLoggedIn).toBe(false);
    expect(readBack.userId).toBeUndefined();
  });

  // The OIDC callback tells a confirmation popup its session was revoked by
  // reading the handshake off the downgraded session (see its `session_lost`
  // branch): the downgrade must drop the sign-in, never the handshake.
  it("keeps the OIDC handshake on a session it downgrades as revoked", async () => {
    const { rotateSession, getSession } = await load();

    const session = await rotateSession();
    session.userId = "user-1";
    session.isLoggedIn = true;
    session.sessionVersion = 4;
    session.oidcState = "handshake-state";
    session.oidcVerifier = "handshake-verifier";
    session.oidcFlow = "reauth";
    await session.save();

    mockFindUnique.mockResolvedValue({ sessionVersion: 5 });
    const readBack = await getSession();
    expect(readBack.isLoggedIn).toBe(false);
    expect(readBack.userId).toBeUndefined();
    expect(readBack.oidcFlow).toBe("reauth");
    expect(readBack.oidcState).toBe("handshake-state");
    expect(readBack.oidcVerifier).toBe("handshake-verifier");
  });

  it("stamps when the login happened, and the stamp survives the round trip", async () => {
    const { rotateSession, getSession } = await load();
    const before = Date.now();

    const session = await rotateSession();
    expect(session.authenticatedAt).toBeGreaterThanOrEqual(before);
    expect(session.authenticatedAt).toBeLessThanOrEqual(Date.now());
    session.userId = "user-1";
    session.isLoggedIn = true;
    session.sessionVersion = 4;
    await session.save();

    mockFindUnique.mockResolvedValue({ sessionVersion: 4 });
    const readBack = await getSession();
    expect(readBack.authenticatedAt).toBe(session.authenticatedAt);
  });

  it("writes a saveable session — the login flows' whole shape", async () => {
    const { rotateSession, getSession } = await load();

    const session = await rotateSession();
    session.userId = "user-1";
    session.isLoggedIn = true;
    session.sessionVersion = 4;
    await session.save();

    mockFindUnique.mockResolvedValue({ sessionVersion: 4 });
    const readBack = await getSession();
    expect(readBack.userId).toBe("user-1");
    expect(readBack.isLoggedIn).toBe(true);
    expect(readBack.sessionVersion).toBe(4);
  });

  it("drops everything the visitor was carrying into the login", async () => {
    const { rotateSession, getSession } = await load();

    // A visitor arrives mid-OIDC-handshake, already signed in as someone else.
    const before = await getSession();
    before.userId = "someone-else";
    before.isLoggedIn = true;
    before.oidcState = "handshake-state";
    before.oidcVerifier = "handshake-verifier";
    await before.save();

    const session = await rotateSession();
    expect(session.userId).toBeUndefined();
    expect(session.oidcState).toBeUndefined();
    expect(session.oidcVerifier).toBeUndefined();

    session.userId = "user-2";
    session.isLoggedIn = true;
    session.sessionVersion = 1;
    await session.save();

    mockFindUnique.mockResolvedValue({ sessionVersion: 1 });
    const readBack = await getSession();
    expect(readBack.userId).toBe("user-2");
    expect(readBack.isLoggedIn).toBe(true);
    expect(readBack.oidcState).toBeUndefined();
    expect(readBack.oidcVerifier).toBeUndefined();
  });

  it("is not interchangeable with destroy-then-write on one session object", async () => {
    // The pattern rotateSession() replaced. Kept as a test so the helper is
    // never "simplified" back into it: iron-session rejects the save, which
    // would take down every login path at runtime.
    const { getSession } = await load();

    const session = await getSession();
    session.userId = "prior";
    session.isLoggedIn = true;
    await session.save();

    const reused = await getSession();
    reused.destroy();
    reused.userId = "next";
    reused.isLoggedIn = true;
    await expect(reused.save()).rejects.toThrow(/destroyed session/i);
  });
});

describe("the audit actor (real session module)", () => {
  const scopeFor = async () => {
    const { requestAuditScope } = await import("@/lib/audit/context");
    return requestAuditScope(new Request("http://localhost/api/lifecycle/rules/rs1", { method: "PUT" }));
  };

  it("a valid session read marks the request as the admin's", async () => {
    const { rotateSession, getSession } = await load();
    const { runWithAuditScope, currentAuditActor } = await import("@/lib/audit/context");
    const session = await rotateSession();
    Object.assign(session, { userId: "user-1", isLoggedIn: true, sessionVersion: 4 });
    await session.save();
    mockFindUnique.mockResolvedValue({ sessionVersion: 4 });

    const label = await runWithAuditScope(await scopeFor(), async () => {
      await getSession();
      return currentAuditActor().label;
    });
    expect(label).toBe("admin");
  });

  it("a revoked session leaves it unauthenticated", async () => {
    const { rotateSession, getSession } = await load();
    const { runWithAuditScope, currentAuditActor } = await import("@/lib/audit/context");
    const session = await rotateSession();
    Object.assign(session, { userId: "user-1", isLoggedIn: true, sessionVersion: 4 });
    await session.save();
    mockFindUnique.mockResolvedValue({ sessionVersion: 5 });

    const label = await runWithAuditScope(await scopeFor(), async () => {
      await getSession();
      return currentAuditActor().label;
    });
    expect(label).toBe("unauthenticated request");
  });

  it("a login (rotateSession) marks it as the admin's", async () => {
    const { rotateSession } = await load();
    const { runWithAuditScope, currentAuditActor } = await import("@/lib/audit/context");
    const label = await runWithAuditScope(await scopeFor(), async () => {
      await rotateSession();
      return currentAuditActor().label;
    });
    expect(label).toBe("admin");
  });
});
