import { vi } from "vitest";

// ---- Controllable session state ----

export interface MockSessionData {
  userId?: string;
  isLoggedIn: boolean;
  sessionVersion?: number;
  /** Epoch ms of the login; `rotateSession` stamps it like the real one does. */
  authenticatedAt?: number;
  // Transient OIDC handshake fields. The callback reads these to validate
  // state and tell login vs link flows apart, so integration tests for the
  // callback need to seed them. The session object returned by getSession
  // proxies mutations back to `currentSession` so the route can clear them
  // via `session.oidcState = undefined; await session.save();` and the
  // assertion in the test sees the cleared state.
  oidcState?: string;
  oidcVerifier?: string;
  oidcFlow?: "link" | "reauth";
  /** When the handshake began; the callback refuses one older than ten minutes. */
  oidcStartedAt?: number;
}

let currentSession: MockSessionData = { isLoggedIn: false };

export function setMockSession(data: MockSessionData) {
  currentSession = { ...data };
}

export function clearMockSession() {
  currentSession = { isLoggedIn: false };
}

/** Read the post-save session state for assertions. Returns a snapshot so
 *  callers can compare against later state without races. */
export function getMockSession(): MockSessionData {
  return { ...currentSession };
}

// ---- Mock next/headers ----

vi.mock("next/headers", () => ({
  cookies: vi.fn().mockImplementation(async () => {
    const cookieMap = new Map<string, { name: string; value: string }>();
    return {
      get: (name: string) => cookieMap.get(name),
      getAll: () => Array.from(cookieMap.values()),
      has: (name: string) => cookieMap.has(name),
      set: (name: string, value: string) => {
        cookieMap.set(name, { name, value });
      },
      delete: (name: string) => {
        cookieMap.delete(name);
      },
    };
  }),
  headers: vi.fn().mockImplementation(async () => new Map()),
}));

// ---- Mock session module ----

// Return a Proxy so the route's mutations (e.g. `session.oidcState = "x"`,
// `session.userId = "u1"`) write through to the module-level `currentSession`.
// Without this, the spread-then-mutate pattern would mutate a detached copy and
// tests couldn't observe the changes.
function sessionProxy() {
  return new Proxy({} as Record<string, unknown>, {
    get(_target, prop: string | symbol) {
      if (prop === "save") return async () => undefined;
      if (prop === "destroy")
        return () => {
          currentSession = { isLoggedIn: false };
        };
      return (currentSession as unknown as Record<string, unknown>)[prop as string];
    },
    set(_target, prop: string | symbol, value: unknown) {
      (currentSession as unknown as Record<string, unknown>)[prop as string] = value;
      return true;
    },
    // `in`, spreads, JSON.stringify and `delete` must see the session too, or
    // a route reading the session that way would act on an empty object.
    has(_target, prop: string | symbol) {
      return prop in currentSession;
    },
    ownKeys() {
      return Reflect.ownKeys(currentSession);
    },
    getOwnPropertyDescriptor(_target, prop: string | symbol) {
      const descriptor = Object.getOwnPropertyDescriptor(currentSession, prop);
      return descriptor && { ...descriptor, configurable: true };
    },
    deleteProperty(_target, prop: string | symbol) {
      delete (currentSession as unknown as Record<PropertyKey, unknown>)[prop];
      return true;
    },
  });
}

vi.mock("@/lib/auth/session", async () => {
  // Mirrors the real `getSession`: under an API key (a `/api/v1` handler run
  // by `withApiKey` after it authenticated the key) the session IS the key's
  // owner and the cookie session is never consulted. The real branch is
  // covered against the real module in tests/unit/auth/session-api-key.test.ts.
  const { apiKeySession, getApiKeyPrincipal } = await import("@/lib/api-keys/principal");
  // Like the real module, a signed-in read (and every login) marks the
  // request's audit scope as the admin's.
  const { markAuditSignedIn } = await import("@/lib/audit/context");
  return {
    getSession: vi.fn().mockImplementation(async () => {
      const principal = getApiKeyPrincipal();
      if (principal) return apiKeySession(principal);
      if (currentSession.isLoggedIn) markAuditSignedIn();
      return sessionProxy();
    }),
    // Mirrors the real helper: whatever the visitor was carrying is discarded,
    // and the caller gets an empty session to write the new login into. Like
    // the real one it refuses an API key request, so a login flow wrongly
    // exposed under /api/v1 fails here as it would in production.
    rotateSession: vi.fn().mockImplementation(async () => {
      if (getApiKeyPrincipal()) {
        throw new Error("rotateSession() is not available to API key requests");
      }
      currentSession = { isLoggedIn: false, authenticatedAt: Date.now() };
      markAuditSignedIn();
      return sessionProxy();
    }),
    // The real one reads `getSession()`, so an API key request is valid.
    isSessionValid: vi.fn().mockImplementation(async () => {
      if (getApiKeyPrincipal()) return true;
      return currentSession.isLoggedIn && !!currentSession.userId;
    }),
  };
});
