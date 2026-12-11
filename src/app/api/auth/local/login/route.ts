import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { rotateSession } from "@/lib/auth/session";
import bcrypt from "bcryptjs";
import { apiLogger } from "@/lib/logger";
import { validateRequest, authLoginSchema } from "@/lib/validation";
import { peekAuthRateLimit, reserveAuthAttempt } from "@/lib/rate-limit/rate-limiter";
import { loadPasswordSignInState, passwordSignInEnabled } from "@/lib/auth/password-sign-in";
import { userHasServers } from "@/lib/api/has-servers";
import { auditMeta, logSignInFailure } from "@/lib/auth/audit";
import { withAuditRequest } from "@/lib/audit/context";

/**
 * A real cost-12 bcrypt hash of a throwaway string. Compared against on the
 * unknown-username path purely to equalise timing; nothing ever matches it.
 */
const UNKNOWN_USER_DUMMY_HASH =
  "$2b$12$Hx3w06n5Vs5p8Ajdvdz9FuOw0kR7BGtKcAGI4PyfqiNglFBMsoFY6";

const LOGIN_BUCKET = "login";

export const POST = withAuditRequest(async function POST(request: NextRequest) {
  try {
    // Charged only on a failed sign-in (see `reserveAuthAttempt`): refused
    // early without counting, reserved before the credentials are checked —
    // a malformed body is not an attempt — and given back on success.
    const limited = peekAuthRateLimit(request, LOGIN_BUCKET);
    if (limited) return limited;

    const { data, error } = await validateRequest(request, authLoginSchema);
    if (error) return error;
    const { username, password } = data;

    const attempt = reserveAuthAttempt(request, LOGIN_BUCKET);
    if (attempt.refused) return attempt.refused;

    // Gate before credential check: the login page hides the local form when
    // localAuthEnabled is false or when SSO is usable (SSO hides local). Without
    // this check, a direct POST would bypass those toggles entirely — a real
    // auth-bypass for anyone with valid credentials. Return the same generic
    // 401 as a credential mismatch so we don't leak which toggle is off.
    //
    // SSO_DISABLE_OVERRIDE bypasses the localAuthEnabled toggle here for the
    // same reason check-setup re-surfaces the local form: an admin who had
    // localAuthEnabled=false because they were using SSO would otherwise be
    // locked out when SSO is down even though they have valid local
    // credentials. ssoUsable is already false under override
    // (getSsoSettings forces ssoEnabled=false), so that part of the gate
    // takes care of itself.
    //
    // The rule lives in password-sign-in.ts: every other place a password is
    // proof (the API-key step-up, "Confirm it's you", a credential change)
    // applies the same one, so a password the login refuses counts for
    // nothing anywhere.
    if (!passwordSignInEnabled(await loadPasswordSignInState())) {
      logSignInFailure(request, "password", "password sign-in is turned off");
      return NextResponse.json(
        { error: "Invalid username or password" },
        { status: 401 }
      );
    }

    const user = await prisma.user.findUnique({
      where: { localUsername: username.trim().toLowerCase() },
      // Not the Plex token: a password sign-in never uses it, and one that
      // cannot be decrypted (a lost encryption key) must not stop the sign-in.
      omit: { plexToken: true },
    });

    if (!user || !user.passwordHash) {
      // Burn the same bcrypt cost the known-user path pays, so the response
      // time does not tell the caller whether the username exists (a cost-12
      // compare is ~250ms; skipping it made an unknown name answer in ~5ms).
      await bcrypt.compare(password, UNKNOWN_USER_DUMMY_HASH);
      logSignInFailure(request, "password", user ? "the account has no password" : "unknown username");
      return NextResponse.json(
        { error: "Invalid username or password" },
        { status: 401 }
      );
    }

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) {
      logSignInFailure(request, "password", "wrong password");
      return NextResponse.json(
        { error: "Invalid username or password" },
        { status: 401 }
      );
    }

    attempt.succeeded();

    // Discards whatever the visitor was carrying (a stale OIDC handshake, a
    // pre-seeded cookie) before writing the login in.
    const session = await rotateSession();
    session.userId = user.id;
    session.isLoggedIn = true;
    session.sessionVersion = user.sessionVersion;
    await session.save();

    apiLogger.info("Auth", `Local login: "${user.username}"`, auditMeta(request));

    return NextResponse.json({
      authenticated: true,
      user: { id: user.id, username: user.username },
      // Where the login page goes next (see `userHasServers`).
      hasServers: await userHasServers(user.id),
    });
  } catch (error) {
    apiLogger.error("Auth", "Local login failed", { error: String(error) });
    return NextResponse.json(
      { error: "Login failed" },
      { status: 500 }
    );
  }
});
