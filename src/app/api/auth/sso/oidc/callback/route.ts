import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { prisma } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import { getSession, rotateSession } from "@/lib/auth/session";
import { currentSsoIssuer, getSsoSettings, isSsoUsable } from "@/lib/sso/config";
import {
  discoverOidc,
  exchangeCodeForToken,
  fetchUserInfo,
  readIdTokenClaims,
  resolveRedirectUri,
  type OidcIdTokenClaims,
  type OidcUserInfo,
} from "@/lib/sso/oidc-client";
import {
  OIDC_REAUTH_ALLOW_UNVERIFIED_ENV,
  allowsUnverifiedOidcReauth,
  clearOidcHandshake,
  isOidcHandshakeFresh,
  reauthFreshness,
} from "@/lib/sso/handshake";
import { sanitizeEmail, sanitizeUsername } from "@/lib/sso/identity-claims";
import { apiLogger } from "@/lib/logger";
import { auditMeta } from "@/lib/auth/audit";
import { reserveAuthAttempt } from "@/lib/rate-limit/rate-limiter";
import { getExternalBaseUrl } from "@/lib/url";
import { reauthNonceFromState, ssoIdentityMatches } from "@/lib/auth/reauth";
import { withAuditRequest } from "@/lib/audit/context";

/** Constant-time comparison for the OIDC state value. Lengths differ → false. */
function statesEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function redirectToLogin(request: NextRequest, error: string) {
  const url = new URL("/login", getExternalBaseUrl(request));
  url.searchParams.set("sso_error", error);
  return NextResponse.redirect(url);
}

function redirectToSsoSettings(request: NextRequest, params: Record<string, string>) {
  // Settings page → Authentication tab → SSO section. The hash matches the
  // tab navigation in src/app/(authenticated)/settings/page.tsx.
  const url = new URL("/settings", getExternalBaseUrl(request));
  url.hash = "authentication";
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return NextResponse.redirect(url);
}

/**
 * An in-place identity confirmation runs in a popup; /login/reauth tells the
 * page that opened it how it went and closes itself.
 */
function redirectAfterReauth(
  request: NextRequest,
  params: { status: "ok" } | { error: string },
) {
  const url = new URL("/login/reauth", getExternalBaseUrl(request));
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  // Addressed to the attempt that started this popup: the nonce comes from
  // the `state` the IdP handed back, never from the session, which a newer
  // attempt may since have overwritten.
  const nonce = reauthNonceFromState(new URL(request.url).searchParams.get("state"));
  if (nonce) url.searchParams.set("nonce", nonce);
  return NextResponse.redirect(url);
}

export const GET = withAuditRequest(async function GET(request: NextRequest) {
  // Rate-limit the callback too, not just /login init. Each callback hits the
  // IdP for token exchange + userinfo (and discovery if not cached), so an
  // attacker pounding this endpoint with stale code/state values would burn
  // IdP-side resources even though we'd reject every request. Charged only
  // when the callback fails (see `reserveAuthAttempt`).
  const attempt = reserveAuthAttempt(request, "sso-oidc-callback");
  if (attempt.refused) return attempt.refused;

  const settings = await getSsoSettings();
  // For login: SSO must be usable (enabled + configured). For link: only the
  // OIDC config needs to be valid -- ssoEnabled can still be false because
  // the admin is mid-setup.
  const session = await getSession();
  const isLinkFlow =
    session.oidcFlow === "link" && session.isLoggedIn && !!session.userId;
  const isReauthFlow =
    session.oidcFlow === "reauth" && session.isLoggedIn && !!session.userId;
  // A confirmation that can no longer finish: its session was revoked while
  // the popup was out (signed out elsewhere, password changed), or its cookie
  // was cleared since (a sign-out in another tab of this browser), or another
  // handshake replaced it. Handled as a login or a link, the popup would sign
  // in, land on /login or the settings page, and the page waiting on it would
  // never hear back. Recognised by the session's flow while the cookie lasts,
  // and otherwise by its `state`: only a confirmation's carries a nonce
  // (`<random>.<nonce>`), which a login's or a link's never does.
  const returnedState = new URL(request.url).searchParams.get("state");
  const isReauthAttempt =
    session.oidcFlow === "reauth" || reauthNonceFromState(returnedState) !== undefined;
  if (isReauthAttempt && !isReauthFlow) {
    // Clears only a confirmation's own handshake — another flow's belongs to
    // that flow's callback.
    if (session.oidcFlow === "reauth") {
      clearOidcHandshake(session);
      await session.save();
    }
    return redirectAfterReauth(request, {
      error: session.isLoggedIn ? "state_mismatch" : "session_lost",
    });
  }
  // Where a failure returns to, by flow.
  const fail = (error: string) =>
    isLinkFlow
      ? redirectToSsoSettings(request, { ssoLinkError: error })
      : isReauthFlow
        ? redirectAfterReauth(request, { error })
        : redirectToLogin(request, error);

  if (!settings || settings.ssoMode !== "OIDC") {
    return fail("sso_not_configured");
  }
  if (!isLinkFlow && !isSsoUsable(settings)) {
    return fail("sso_not_configured");
  }
  if (isLinkFlow && (!settings.oidcIssuer || !settings.oidcClientId)) {
    return redirectToSsoSettings(request, { ssoLinkError: "sso_not_configured" });
  }

  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const providerError = url.searchParams.get("error");

  if (providerError) {
    // Anyone can call this URL with any `error`: the logger flattens it to one
    // line, and only the length an OAuth error code could need is repeated.
    apiLogger.warn("Auth", `OIDC provider returned error: ${providerError.slice(0, 200)}`, auditMeta(request));
    return fail(providerError);
  }
  if (!code || !state) {
    return fail("missing_params");
  }

  const expectedState = session.oidcState;
  const verifier = session.oidcVerifier;
  const startedAt = session.oidcStartedAt;
  const linkFlowUserId = isLinkFlow ? session.userId! : null;
  const reauthUserId = isReauthFlow ? session.userId! : null;

  // Always wipe the transient handshake fields, even if the exchange fails —
  // they're single-use and shouldn't outlive the redirect they were issued for.
  clearOidcHandshake(session);
  await session.save();

  if (!expectedState || !verifier || !statesEqual(state, expectedState)) {
    apiLogger.warn("Auth", "OIDC state mismatch on callback", auditMeta(request));
    return fail("state_mismatch");
  }
  // A handshake is good for ten minutes (handshake.ts): one abandoned and
  // completed later — from a copy of the cookie it was left in — is refused
  // with the code every flow already explains as "expired, try again".
  if (!isOidcHandshakeFresh(startedAt)) {
    apiLogger.warn("Auth", "OIDC callback refused: the sign-in was started more than ten minutes ago", auditMeta(request));
    return fail("state_mismatch");
  }

  let userInfo: OidcUserInfo;
  let idTokenClaims: OidcIdTokenClaims | null;
  try {
    const discovery = await discoverOidc(settings.oidcIssuer!);
    const tokens = await exchangeCodeForToken({
      discovery,
      clientId: settings.oidcClientId!,
      clientSecret: settings.oidcClientSecret,
      code,
      redirectUri: resolveRedirectUri(request),
      codeVerifier: verifier,
    });
    userInfo = await fetchUserInfo(discovery, tokens.access_token);
    idTokenClaims = readIdTokenClaims(tokens.id_token);
  } catch (error) {
    apiLogger.error("Auth", "OIDC code exchange failed", {
      error: String(error),
    });
    return fail("token_exchange_failed");
  }

  const subject = userInfo.sub;
  const currentIssuer = currentSsoIssuer(settings)!;

  if (reauthUserId) {
    // Signed-in admin confirming their identity in place. Only the subject
    // already linked to this user counts; nothing about the account changes
    // beyond the sign-in time.
    const user = await prisma.user.findUnique({
      where: { id: reauthUserId },
      select: { ssoEnabled: true, ssoSubject: true, ssoIssuer: true },
    });
    if (!user) return redirectAfterReauth(request, { error: "session_lost" });
    if (!ssoIdentityMatches(user, subject, currentIssuer)) {
      apiLogger.warn(
        "Auth",
        `OIDC re-authentication refused: sub=${subject} is not the identity linked to this account`
      );
      return redirectAfterReauth(request, { error: "not_linked" });
    }
    // The subject matching proves who the provider has a session for. Whether
    // they authenticated just now is the ID token's `auth_time` (see
    // `reauthFreshness`): the `prompt=login` that asked for it went through
    // the browser and can be dropped from the URL. A token naming someone else
    // than the userinfo answer is not this sign-in's.
    const freshness =
      idTokenClaims?.sub !== undefined && idTokenClaims.sub !== subject
        ? "stale"
        : reauthFreshness(idTokenClaims?.auth_time, startedAt);
    if (freshness === "stale") {
      apiLogger.warn(
        "Auth",
        "OIDC re-authentication refused: the identity provider answered from an existing session instead of signing the user in again",
        auditMeta(request),
      );
      return redirectAfterReauth(request, { error: "not_fresh" });
    }
    if (freshness === "unknown" && !allowsUnverifiedOidcReauth()) {
      apiLogger.warn(
        "Auth",
        `OIDC re-authentication refused: the identity provider did not say when the user signed in (no auth_time in the ID token). Set ${OIDC_REAUTH_ALLOW_UNVERIFIED_ENV}=true if it cannot.`,
        auditMeta(request),
      );
      return redirectAfterReauth(request, { error: "not_fresh" });
    }
    attempt.succeeded();
    session.authenticatedAt = Date.now();
    await session.save();
    apiLogger.info("Auth", "Identity confirmed with SSO (OIDC)");
    return redirectAfterReauth(request, { status: "ok" });
  }

  if (isLinkFlow) {
    // Authenticated admin completing a "verify + capture sub" round-trip.
    // The success of the exchange above proves client_id, client_secret,
    // and redirect URI are all correctly configured. Capture the sub
    // verbatim from the IdP, pin the issuer, mark ssoEnabled on the user.
    // Does NOT enable global SSO -- the admin still does that explicitly
    // in step 3 of the wizard.
    if (!linkFlowUserId) {
      return redirectToSsoSettings(request, { ssoLinkError: "session_lost" });
    }

    // Block linking a sub that's already assigned to a different account
    // (composite key would reject the update anyway; this is a friendlier
    // error). Single-user app so this is mostly defensive.
    const conflict = await prisma.user.findFirst({
      where: {
        ssoSubject: subject,
        ssoIssuer: currentIssuer,
        NOT: { id: linkFlowUserId },
      },
      select: { id: true },
    });
    if (conflict) {
      return redirectToSsoSettings(request, { ssoLinkError: "conflict" });
    }

    let updated;
    try {
      updated = await prisma.user.update({
        where: { id: linkFlowUserId },
        data: {
          ssoSubject: subject,
          ssoIssuer: currentIssuer,
          ssoEnabled: true,
          // Sync the IdP-provided display name + email if non-empty.
          ...syncableFields(userInfo, settings.oidcUsernameClaim),
          // Linking is a credential change → invalidate other sessions.
          sessionVersion: { increment: 1 },
        },
        select: { sessionVersion: true, username: true },
      });
    } catch (err) {
      // Two realistic Prisma error codes to distinguish:
      //   P2025 — user row was deleted between flow start and callback
      //     (e.g. via scripts/reset-auth.js delete-user while the admin
      //     was at the IdP). Maps to session_lost.
      //   P2002 — the composite (ssoSubject, ssoIssuer) unique index was
      //     hit by a concurrent link from another window/tab racing this
      //     one. The defensive findFirst above narrows the window but
      //     can't close it. Maps to conflict so the admin sees the same
      //     message they would on a pre-check hit.
      if (err instanceof Prisma.PrismaClientKnownRequestError) {
        if (err.code === "P2002") {
          apiLogger.warn("Auth", "OIDC link hit composite unique violation");
          return redirectToSsoSettings(request, { ssoLinkError: "conflict" });
        }
        if (err.code === "P2025") {
          apiLogger.warn("Auth", "OIDC link failed: user row missing", {
            userId: linkFlowUserId,
          });
          return redirectToSsoSettings(request, { ssoLinkError: "session_lost" });
        }
      }
      apiLogger.error("Auth", "OIDC link update failed", {
        error: String(err),
      });
      return redirectToSsoSettings(request, { ssoLinkError: "session_lost" });
    }

    attempt.succeeded();

    // Keep the current admin's session alive after the version bump.
    session.sessionVersion = updated.sessionVersion;
    await session.save();

    apiLogger.info(
      "Auth",
      `SSO (OIDC) linked via flow: "${updated.username}" sub=${subject}`
    );

    return redirectToSsoSettings(request, { ssoLinked: "1" });
  }

  // ── Login flow (anonymous user authenticating) ────────────────────────

  // Match on (ssoSubject, ssoIssuer) composite — but also accept legacy rows
  // with ssoIssuer=null (linked before the column existed) and backfill
  // below. Including the issuer in the WHERE rather than fetching first and
  // verifying afterwards means a legitimate cross-issuer same-subject row
  // can't be silently returned and rejected.
  const user = await prisma.user.findFirst({
    where: {
      ssoSubject: subject,
      OR: [{ ssoIssuer: currentIssuer }, { ssoIssuer: null }],
    },
    // Not the Plex token: an SSO sign-in never uses it, and one that cannot be
    // decrypted (a lost encryption key) must not stop the sign-in.
    omit: { plexToken: true },
  });

  if (!user || !user.ssoEnabled) {
    apiLogger.warn(
      "Auth",
      `OIDC login rejected: no linked account for sub=${subject}`,
      auditMeta(request),
    );
    return redirectToLogin(request, "not_linked");
  }

  // Legacy rows (linked before the ssoIssuer column existed) come back with
  // ssoIssuer=null thanks to the OR clause above. Backfill the current
  // issuer so subsequent logins use strict matching.
  if (user.ssoIssuer === null) {
    await prisma.user.update({
      where: { id: user.id },
      data: { ssoIssuer: currentIssuer },
      select: { id: true },
    });
  }

  // Sync configured claims into the User record.
  const sync = syncableFields(userInfo, settings.oidcUsernameClaim);
  const updateData: { username?: string; email?: string } = {};
  if (sync.username && sync.username !== user.username) {
    updateData.username = sync.username;
  }
  if (sync.email && sync.email !== user.email) {
    updateData.email = sync.email;
  }
  if (Object.keys(updateData).length > 0) {
    await prisma.user.update({ where: { id: user.id }, data: updateData, select: { id: true } });
  }

  attempt.succeeded();

  // Replace any prior session data (a pre-seeded cookie, a stale handshake).
  const authenticated = await rotateSession();
  authenticated.userId = user.id;
  authenticated.isLoggedIn = true;
  authenticated.sessionVersion = user.sessionVersion;
  await authenticated.save();

  apiLogger.info("Auth", `SSO (OIDC) login: "${user.username}"`, auditMeta(request));

  return NextResponse.redirect(new URL("/", getExternalBaseUrl(request)));
});

/** Extract username + email from a userinfo payload via the shared
 *  identity-claim sanitizer: rejects non-strings, control chars, oversize
 *  values, and obviously-bogus emails. Returns undefined for unusable
 *  values so the caller leaves the field alone. */
function syncableFields(
  info: OidcUserInfo,
  usernameClaim: string,
): { username?: string; email?: string } {
  const result: { username?: string; email?: string } = {};
  const username = sanitizeUsername(info[usernameClaim]);
  if (username) result.username = username;
  const email = sanitizeEmail(info.email);
  if (email) result.email = email;
  return result;
}
