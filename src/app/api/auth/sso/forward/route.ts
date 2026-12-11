import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { rotateSession } from "@/lib/auth/session";
import { currentSsoIssuer, getSsoSettings, isForwardAuthMissingSecret, isSsoUsable } from "@/lib/sso/config";
import { apiLogger } from "@/lib/logger";
import { auditMeta } from "@/lib/auth/audit";
import { reserveAuthAttempt } from "@/lib/rate-limit/rate-limiter";
import { getExternalBaseUrl, isSameOriginRequest } from "@/lib/url";
import { sanitizeEmail, sanitizeUsername } from "@/lib/sso/identity-claims";
import {
  hasForwardAuthSecret,
  isForwardAuthCredentialHeader,
  FORWARD_AUTH_PROXY_HEADER,
} from "@/lib/sso/forward-secret";
import { withAuditRequest } from "@/lib/audit/context";

/**
 * Forward-auth login: trusts identity headers injected by an upstream reverse
 * proxy (Authelia, Authentik, oauth2-proxy, etc.). A request proves it came
 * through that proxy with `FORWARD_AUTH_SECRET` (see forward-secret.ts), which
 * is required: without it anyone who reaches the app's port directly could
 * send the headers themselves.
 *
 * GET so it can be linked from the login page as a normal anchor.
 */
export const GET = withAuditRequest(async function GET(request: NextRequest) {
  const baseUrl = getExternalBaseUrl(request);

  // Block cross-site CSRF where a malicious page force-triggers this route.
  // Strict mode rejects requests with neither Origin nor Referer (only
  // reachable here via an attacker page setting `Referrer-Policy:
  // no-referrer`). The route is only ever invoked from the "Sign in with
  // SSO" anchor on /login, which always carries a same-origin Referer —
  // no legitimate flow lands here without one.
  if (!isSameOriginRequest(request, { strict: true })) {
    return NextResponse.redirect(new URL("/login?sso_error=csrf_blocked", baseUrl));
  }

  // Charged only on a refused sign-in (see `reserveAuthAttempt`).
  const attempt = reserveAuthAttempt(request, "sso-forward");
  if (attempt.refused) return attempt.refused;

  const settings = await getSsoSettings();
  // Named before the general "not configured", so the login page can say
  // exactly what is missing to the admin who turned forward-auth on before
  // the secret was required.
  if (isForwardAuthMissingSecret(settings)) {
    apiLogger.warn("Auth", "Forward-auth login refused: FORWARD_AUTH_SECRET is not set");
    return NextResponse.redirect(new URL("/login?sso_error=forward_auth_unconfigured", baseUrl));
  }
  if (!isSsoUsable(settings) || settings?.ssoMode !== "FORWARD_AUTH") {
    return NextResponse.redirect(new URL("/login?sso_error=sso_not_configured", baseUrl));
  }

  // Only a request that came through the proxy (which adds the secret) may
  // use the identity header at all.
  if (!hasForwardAuthSecret(request.headers)) {
    apiLogger.warn(
      "Auth",
      `Forward-auth login rejected: the ${FORWARD_AUTH_PROXY_HEADER} header is missing or wrong — the request did not come through the configured proxy`,
      auditMeta(request),
    );
    return NextResponse.redirect(new URL("/login?sso_error=untrusted_proxy", baseUrl));
  }

  // A header the proxy uses for credentials is never read (forward-secret.ts).
  // The settings schema refuses one; this covers a value stored before that
  // or restored from a backup. As the subject it would also be logged below.
  if (isForwardAuthCredentialHeader(settings.forwardAuthUserHeader)) {
    apiLogger.warn(
      "Auth",
      "Forward-auth login refused: the configured user header is one that carries a credential",
    );
    return NextResponse.redirect(new URL("/login?sso_error=sso_not_configured", baseUrl));
  }

  const rawSubject = request.headers.get(settings.forwardAuthUserHeader);
  // Trim — proxies that emit `Remote-User: alice ` (trailing space) would
  // otherwise fail to match the stored ssoSubject="alice".
  const subject = rawSubject?.trim() ?? "";
  if (!subject) {
    apiLogger.warn(
      "Auth",
      `Forward-auth login rejected: missing ${settings.forwardAuthUserHeader} header`
    );
    return NextResponse.redirect(new URL("/login?sso_error=missing_user_header", baseUrl));
  }

  // Manual-linking policy: subject must match an existing user with ssoEnabled.
  // Composite (sub, issuer) match in the WHERE prevents a stranger's
  // "same username" from a different forward-auth setup matching the
  // linked admin row and then being rejected — the row only matches if
  // the issuer also lines up (or is null for legacy backfill).
  const expectedIssuer = currentSsoIssuer(settings)!;
  const user = await prisma.user.findFirst({
    where: {
      ssoSubject: subject,
      OR: [{ ssoIssuer: expectedIssuer }, { ssoIssuer: null }],
    },
    // Not the Plex token: an SSO sign-in never uses it, and one that cannot be
    // decrypted (a lost encryption key) must not stop the sign-in.
    omit: { plexToken: true },
  });
  if (!user || !user.ssoEnabled) {
    apiLogger.warn(
      "Auth",
      `Forward-auth login rejected: no linked account for "${subject}"`,
      auditMeta(request),
    );
    return NextResponse.redirect(new URL("/login?sso_error=not_linked", baseUrl));
  }

  if (user.ssoIssuer === null) {
    // Legacy row from before the ssoIssuer column existed — backfill once.
    await prisma.user.update({
      where: { id: user.id },
      data: { ssoIssuer: expectedIssuer },
      select: { id: true },
    });
  }

  // Optional identity claims from the proxy. Sync into the User record so
  // the display name + email track the IdP. Run through the shared
  // sanitizer (rejects control chars, oversize values, bogus emails) —
  // these headers come from an external trust boundary and a hostile or
  // misconfigured proxy could otherwise write log-injecting strings or
  // multi-MB blobs into the User row. A setting that names a credential
  // header is skipped: the account's username and email are read back by
  // any signed-in session.
  const claim = (header: string) =>
    isForwardAuthCredentialHeader(header) ? null : request.headers.get(header);
  const email = sanitizeEmail(claim(settings.forwardAuthEmailHeader));
  const name = sanitizeUsername(claim(settings.forwardAuthNameHeader));
  const updateData: { email?: string; username?: string } = {};
  if (email && email !== user.email) updateData.email = email;
  if (name && name !== user.username) updateData.username = name;
  if (Object.keys(updateData).length > 0) {
    await prisma.user.update({ where: { id: user.id }, data: updateData, select: { id: true } });
  }

  attempt.succeeded();

  const session = await rotateSession();
  session.userId = user.id;
  session.isLoggedIn = true;
  session.sessionVersion = user.sessionVersion;
  await session.save();

  apiLogger.info("Auth", `SSO (forward-auth) login: "${user.username}"`, auditMeta(request));

  return NextResponse.redirect(new URL("/", baseUrl));
});
