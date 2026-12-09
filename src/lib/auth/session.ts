import {
  getIronSession,
  type IronSession,
  type SessionOptions,
} from "iron-session";
import { cookies, headers } from "next/headers";
import { randomBytes } from "crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { dirname } from "path";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { apiKeySession, getApiKeyPrincipal } from "@/lib/api-keys/principal";
import { sharedSessionRead } from "@/lib/auth/shared-session";
import { markAuditSignedIn } from "@/lib/audit/context";

/**
 * What the sealed cookie carries: WHO is signed in and whether that sign-in is
 * still honoured — never a credential. The Plex account token used to ride in
 * here too, sealed but sent on every request and sitting in every browser's
 * cookie jar; a copy of `SESSION_SECRET` (the env var, or
 * `/config/.session-secret` on the host volume) then unsealed a token that
 * signs in to Librariarr by itself (`POST /api/auth/plex/token`). It lives in
 * `User.plexToken` only, read through `getStoredPlexToken` where needed.
 */
export interface SessionData {
  userId?: string;
  isLoggedIn: boolean;
  sessionVersion?: number;
  /**
   * When this login happened (epoch ms), stamped by `rotateSession()` and so
   * by every login path. Read by actions that want a RECENT login rather than
   * any login — creating an API key on an account with no local password.
   */
  authenticatedAt?: number;
  // Transient SSO OIDC handshake state — present only between the redirect to
  // the IdP and the callback. Cleared once the callback consumes them.
  oidcState?: string;
  oidcVerifier?: string;
  /**
   * Tells the OIDC callback whether this handshake was an anonymous login
   * (default) or an authenticated link flow initiated from the settings
   * page. The link path captures the IdP-issued `sub` directly so admins
   * don't need to find it in logs — and it doubles as live verification
   * that client_id + client_secret + redirect URI all work before SSO is
   * activated. `"reauth"` confirms the signed-in admin's identity in place
   * (`/api/auth/reauth/oidc`) and stamps `authenticatedAt`.
   */
  oidcFlow?: "link" | "reauth";
  /**
   * When the handshake above began (epoch ms). The callback refuses one older
   * than `OIDC_HANDSHAKE_TTL_MS` (`src/lib/sso/handshake.ts`), so an abandoned
   * handshake cannot be completed later from a copy of the cookie.
   */
  oidcStartedAt?: number;
}

const SESSION_SECRET_FILE = "/config/.session-secret";

/** The field older releases sealed the Plex token into; never honoured now. */
const LEGACY_PLEX_TOKEN_FIELD = "plexToken";

/**
 * Resolve the session secret from (in priority order):
 * 1. SESSION_SECRET environment variable
 * 2. Persisted auto-generated secret at /config/.session-secret
 * 3. Newly generated secret (persisted for future restarts)
 */
function resolveSessionSecret(): string {
  // 1. Explicit env var takes priority
  const envSecret = process.env.SESSION_SECRET;
  if (envSecret && envSecret.length >= 32) {
    return envSecret;
  }

  if (envSecret && envSecret.length > 0 && envSecret.length < 32) {
    throw new Error(
      "SESSION_SECRET is set but must be at least 32 characters long. " +
        "Generate one with: openssl rand -hex 32"
    );
  }

  // 2. Check for previously auto-generated secret
  try {
    if (existsSync(SESSION_SECRET_FILE)) {
      const stored = readFileSync(SESSION_SECRET_FILE, "utf-8").trim();
      if (stored.length >= 32) {
        logger.info(
          "session",
          `Using auto-generated session secret from ${SESSION_SECRET_FILE}`
        );
        return stored;
      }
    }
  } catch {
    // File unreadable — fall through to generate a new one
  }

  // 3. Generate and persist a new secret
  const generated = randomBytes(32).toString("hex"); // 64-char hex string
  try {
    mkdirSync(dirname(SESSION_SECRET_FILE), { recursive: true });
    writeFileSync(SESSION_SECRET_FILE, generated + "\n", {
      encoding: "utf-8",
      mode: 0o600,
    });
    logger.info(
      "session",
      `No SESSION_SECRET configured — auto-generated and saved to ${SESSION_SECRET_FILE}`
    );
  } catch (err) {
    // Persist failed (e.g. read-only filesystem) — use the generated value
    // for this process lifetime but warn that sessions won't survive restarts
    logger.warn(
      "session",
      `Auto-generated SESSION_SECRET but could not persist to ${SESSION_SECRET_FILE} — ` +
        "sessions will be invalidated on restart. " +
        "Set SESSION_SECRET in your environment to avoid this.",
      { error: err instanceof Error ? err.message : String(err) }
    );
  }

  return generated;
}

// Lazy-initialised so the module can be imported at build time (next build's
// "Collecting page data" phase) without requiring SESSION_SECRET to exist.
let _sessionOptions: SessionOptions | null = null;

function getSessionOptions(): SessionOptions {
  if (!_sessionOptions) {
    const sessionSecret = resolveSessionSecret();
    _sessionOptions = {
      password: sessionSecret,
      cookieName: "librariarr_session",
      // The seal's own lifetime. iron-session defaults this to 14 days
      // regardless of the cookie's Max-Age, so without it a 30-day cookie
      // carried a seal that stopped unsealing after two weeks — the docs
      // promised 30 days and the cookie said 30 days, but the session died
      // at 14. Keep `ttl` and `maxAge` in lockstep.
      ttl: SESSION_LIFETIME_SECONDS,
      cookieOptions: {
        secure: resolveCookieSecure() ?? false,
        httpOnly: true,
        sameSite: "lax" as const,
        maxAge: SESSION_LIFETIME_SECONDS,
      },
    };
  }
  return _sessionOptions;
}

/** 30 days — the one number both the seal TTL and the cookie Max-Age use. */
export const SESSION_LIFETIME_SECONDS = 60 * 60 * 24 * 30;

/**
 * Per-request session options: the memoized base plus a `Secure` attribute
 * that follows the request when `COOKIE_SECURE` is not set explicitly. A
 * request that arrived over HTTPS (directly, or via a proxy that sets
 * `x-forwarded-proto: https`) gets a Secure cookie, so an HTTPS-fronted
 * deployment no longer leaks its session cookie over a stray plain-HTTP
 * request just because the operator never found the env var.
 */
async function getRequestSessionOptions(): Promise<SessionOptions> {
  const base = getSessionOptions();
  const explicit = resolveCookieSecure();
  if (explicit !== null) return base;
  return {
    ...base,
    cookieOptions: { ...base.cookieOptions, secure: await requestIsHttps() },
  };
}

async function requestIsHttps(): Promise<boolean> {
  try {
    const h = await headers();
    const proto = h.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
    return proto === "https";
  } catch {
    // Outside a request scope (instrumentation, tests) — no way to know.
    return false;
  }
}

/**
 * Resolve the explicit `COOKIE_SECURE` setting: `true`/`1`/`yes` → true, any
 * other value → false, unset → `null` (infer from the request, see
 * `getRequestSessionOptions`).
 *
 * The inferred default exists because a hard `false` left every HTTPS
 * deployment whose operator never found the env var sending its session
 * cookie without `Secure`, while a hard `true` would silently break direct
 * plain-HTTP setups (LAN, http://host:3000 with no proxy) — the browser would
 * refuse to store the cookie and users would never stay logged in. Following
 * `x-forwarded-proto` gets both right; the env var remains the override.
 */
function resolveCookieSecure(): boolean | null {
  const raw = process.env.COOKIE_SECURE;
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes";
}

/**
 * Read the session cookie WITHOUT checking it against the User row. Only the
 * login flows and `getSession` itself should need this — everything that
 * answers a request on behalf of a logged-in user must go through
 * `getSession`, which is what enforces revocation.
 */
export async function getRawSession(): Promise<IronSession<SessionData>> {
  refuseUnderApiKey("getRawSession");
  const cookieStore = await cookies();
  return getIronSession<SessionData>(cookieStore, await getRequestSessionOptions());
}

/**
 * Read the session AND enforce revocation. A cookie that unseals is not
 * enough: the User row is the source of truth for whether it is still
 * honoured. A logged-in session whose `userId` no longer exists, or whose
 * `sessionVersion` no longer matches the row (a credential change, an SSO
 * link/unlink — everything that increments it "to invalidate other
 * sessions"), comes back with `isLoggedIn` false and no `userId`, so
 * `withSession` (`src/lib/auth/with-session.ts`), and every route that still
 * checks `isLoggedIn` inline, refuses it with a 401.
 *
 * This lives in `getSession` itself, rather than in a second helper the
 * routes would have to remember to call, because the check was previously
 * only made by the page layout — and the 170-odd API routes each checked
 * `isLoggedIn` alone. A password change therefore logged the stale cookie out
 * of the HTML pages while it kept full read/write access to every `/api/*`
 * route, including the backup download that carries the Plex token in
 * plaintext. Revocation that only covers the UI is not revocation.
 *
 * The downgrade is in-memory only — nothing is saved — so a route that goes
 * on to `save()` the session (the OIDC login handshake writes its `state`
 * into whatever session the visitor carries) persists the logged-out state,
 * never resurrects the stale one. A session with NO `sessionVersion` is
 * treated as stale too: every login path has stamped one for a long time,
 * and a cookie without one could otherwise never be revoked at all.
 *
 * The DB lookup is a single primary-key read; a DB error is treated as
 * "not valid" (fail closed), matching what `isSessionValid` always did.
 *
 * A cookie sealed by a release that still stored the Plex token in it (see
 * `SessionData`) is not honoured either: the field is dropped from the unsealed
 * object, so no later `save()` re-seals it, and the login is downgraded like a
 * revoked one, so the admin signs in once and the cookie in every browser is
 * re-sealed without the token. Stripping alone would have left the token in
 * every cookie jar for up to 30 days, since a cookie is only rewritten by a
 * route that saves.
 *
 * Under an API key (a `/api/v1` handler, run by `withApiKey` after it has
 * authenticated the key and checked its scope) the cookie is never read: the
 * session is the key's owner, and it refuses every write. See
 * `src/lib/api-keys/principal.ts`.
 */
export async function getSession(): Promise<IronSession<SessionData>> {
  const principal = getApiKeyPrincipal();
  if (principal) return apiKeySession(principal);
  // Inside `withSharedSession` (a route answering several handlers at once)
  // the cookie is unsealed and checked once for all of them.
  const session = await sharedSessionRead(readValidatedSession);
  // A request whose session checks out acts as the admin from here on: the
  // writes it makes are audited as theirs (`src/lib/audit/context.ts`).
  if (session.isLoggedIn) markAuditSignedIn();
  return session;
}

async function readValidatedSession(): Promise<IronSession<SessionData>> {
  const session = await getRawSession();
  const carriedPlexToken = LEGACY_PLEX_TOKEN_FIELD in session;
  if (carriedPlexToken) delete (session as Record<string, unknown>)[LEGACY_PLEX_TOKEN_FIELD];
  if (!session.isLoggedIn) return session;
  const valid =
    !carriedPlexToken &&
    !isPastSessionLifetime(session.authenticatedAt) &&
    (await isUserSessionCurrent(session.userId, session.sessionVersion));
  if (!valid) {
    session.isLoggedIn = false;
    session.userId = undefined;
    session.sessionVersion = undefined;
  }
  return session;
}

/**
 * Whether a login is older than a session may be: 30 days from the last time
 * a credential was presented (`authenticatedAt`, stamped by every login and
 * by every "Confirm it's you").
 *
 * The seal's own 30 days are counted from the last `save()`, and several
 * routes save a signed-in session without any credential — starting an OIDC
 * handshake writes its `state` into whatever session the visitor carries — so
 * a copied cookie could be kept alive indefinitely by one request a month.
 * The age of the login cannot be renewed that way. A session with no
 * `authenticatedAt` (sealed before the stamp existed) cannot show its age and
 * is treated as past it: the admin signs in once.
 */
export function isPastSessionLifetime(authenticatedAt: number | undefined, now = Date.now()): boolean {
  return typeof authenticatedAt !== "number" || now - authenticatedAt > SESSION_LIFETIME_SECONDS * 1000;
}

async function isUserSessionCurrent(
  userId: string | undefined,
  sessionVersion: number | undefined
): Promise<boolean> {
  if (!userId || sessionVersion === undefined) return false;
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { sessionVersion: true },
    });
    return !!user && user.sessionVersion === sessionVersion;
  } catch {
    return false;
  }
}

/**
 * Start a brand-new session for a login, discarding whatever the visitor was
 * carrying first. That discard is the session-fixation defence — a pre-seeded
 * cookie must not survive into the authenticated session — and it is also what
 * drops the transient OIDC handshake fields.
 *
 * The destroy and the write have to happen on two different session objects:
 * iron-session refuses to save a session that was destroyed and then written
 * back into ("saving these fields would restore the cookie you just cleared").
 * Re-reading after the destroy yields an empty session over the same cookie
 * store, which is the supported way to express "sign this visitor out, then
 * sign this user in".
 */
export async function rotateSession(): Promise<IronSession<SessionData>> {
  refuseUnderApiKey("rotateSession");
  const cookieStore = await cookies();
  const options = await getRequestSessionOptions();
  const previous = await getIronSession<SessionData>(cookieStore, options);
  previous.destroy();
  const fresh = await getIronSession<SessionData>(cookieStore, options);
  fresh.authenticatedAt = Date.now();
  // Every login path calls this once the credential is verified: the writes
  // the sign-in makes from here on are the admin's.
  markAuditSignedIn();
  return fresh;
}

/**
 * The cookie-session primitives are for browser logins. An API key request
 * reaching one means a login flow was exposed under `/api/v1` — fail loudly
 * rather than read or write a cookie on its behalf.
 */
function refuseUnderApiKey(fn: string): void {
  if (getApiKeyPrincipal()) {
    throw new Error(`${fn}() is not available to API key requests`);
  }
}

/**
 * Whether the current request carries a session that is still honoured.
 * `getSession` already performs the User-row check, so this is just its
 * verdict — kept as a named helper for the page layout.
 */
export async function isSessionValid(): Promise<boolean> {
  const session = await getSession();
  return session.isLoggedIn === true && !!session.userId;
}
