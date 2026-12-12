import { NextRequest, NextResponse } from "next/server";
import { invalidateAccountAvatar } from "@/lib/plex/account-avatar";
import { getPlexUser } from "@/lib/plex/auth";
import { prisma } from "@/lib/db";
import { rotateSession } from "@/lib/auth/session";
import { apiLogger } from "@/lib/logger";
import { validateRequest, plexTokenSchema } from "@/lib/validation";
import { peekAuthRateLimit, reserveAuthAttempt } from "@/lib/rate-limit/rate-limiter";
import { isSsoOverrideActive } from "@/lib/sso/config";
import { installedVersion } from "@/lib/version/whats-new";
import { userHasServers } from "@/lib/api/has-servers";
import { auditMeta, logSignInFailure } from "@/lib/auth/audit";
import { withAuditRequest } from "@/lib/audit/context";

const PLEX_TOKEN_BUCKET = "plex-token";

export const POST = withAuditRequest(async function POST(request: NextRequest) {
  try {
    // Charged only on a failed sign-in (see `reserveAuthAttempt`).
    const limited = peekAuthRateLimit(request, PLEX_TOKEN_BUCKET);
    if (limited) return limited;

    const { data, error } = await validateRequest(request, plexTokenSchema);
    if (error) return error;

    const attempt = reserveAuthAttempt(request, PLEX_TOKEN_BUCKET);
    if (attempt.refused) return attempt.refused;

    const { authToken } = data;
    const plexUser = await getPlexUser(authToken);
    const plexIdStr = plexUser.id.toString();

    // Reject the login flow when the admin has disabled Plex login (but only
    // after setup is complete — first-user creation via Plex always works).
    // The /api/auth/plex/link endpoint used by Settings → Connect Plex Account
    // is unaffected by this check, so admins can still link/relink Plex while
    // keeping the login button hidden on the public login page.
    const initialCount = await prisma.user.count();
    if (initialCount > 0) {
      const settings = await prisma.appSettings.findFirst({
        select: { plexLoginEnabled: true },
      });
      // SSO_DISABLE_OVERRIDE bypasses this gate — the override is a recovery
      // mode and the login page surfaces the Plex button under it, so the
      // server must accept the login or the UI would be misleading.
      if (
        settings &&
        settings.plexLoginEnabled === false &&
        !isSsoOverrideActive()
      ) {
        logSignInFailure(request, "Plex", "Plex sign-in is turned off");
        return NextResponse.json(
          { error: "Plex login is disabled by the administrator." },
          { status: 403 }
        );
      }
    }

    const existingUser = await prisma.user.findUnique({
      where: { plexId: plexIdStr },
      // Not the stored Plex token: it is replaced below, and one that cannot be
      // decrypted (a lost encryption key) must not stop the sign-in that renews it.
      omit: { plexToken: true },
    });

    if (existingUser) {
      // Existing Plex user — update token and log in
      await prisma.user.update({
        where: { id: existingUser.id },
        data: {
          plexToken: authToken,
          email: plexUser.email,
          username: plexUser.username,
        },
      });
      // The account's picture may have changed with it.
      invalidateAccountAvatar();

      attempt.succeeded();

      // Destroy first to clear any transient state (e.g. SSO handshake fields
      // from an abandoned OIDC init) before replacing with the authenticated
      // session — matches the pattern in local/login and the SSO callback.
      // The token itself stays in the User row (`getStoredPlexToken`), never
      // in the cookie.
      const session = await rotateSession();
      session.userId = existingUser.id;
      session.isLoggedIn = true;
      session.sessionVersion = existingUser.sessionVersion;
      await session.save();

      apiLogger.info("Auth", `Plex login: "${plexUser.username}"`, auditMeta(request));

      return NextResponse.json({
        authenticated: true,
        user: { id: existingUser.id, username: plexUser.username },
        // Where the login page goes next (see `userHasServers`).
        hasServers: await userHasServers(existingUser.id),
      });
    }

    // No user with this Plex ID — single-admin app, so reject if any user
    // already exists. (Initial check above bounced the post-setup case; this
    // path is for the initial-setup flow.)
    if (initialCount > 0) {
      // The name is plex.tv's answer for a token it accepted, not caller text.
      logSignInFailure(request, "Plex", `the Plex account "${plexUser.username}" is not linked to the admin`);
      return NextResponse.json(
        { error: "This Plex account is not linked to the admin user. Use Settings > Authentication to link your Plex account." },
        { status: 403 }
      );
    }

    // First-user creation. Serializable transaction so two concurrent setup
    // requests can't both pass the userCount check and both create admins
    // (which would silently produce two users with different plexIds, since
    // the unique constraint is on plexId, not on "being the singleton admin").
    // PostgreSQL SSI will commit one and fail the other with a serialization
    // error — the loser sees a 500 and can retry.
    //
    // Also creates the AppSettings row in the same transaction. Without this,
    // Plex-first deployments end up with no AppSettings — and routes like
    // /api/settings/sso (which uses findUnique-then-update) return 404, so
    // the admin couldn't configure SSO at all until they happened to save
    // some other setting that uses upsert. The /api/auth/setup local-first
    // path already creates AppSettings; this brings the Plex-first path in
    // line. localAuthEnabled defaults to false here since the admin signed
    // up via Plex.
    const user = await prisma.$transaction(
      async (tx) => {
        const inner = await tx.user.count();
        if (inner > 0) return null;
        const created = await tx.user.create({
          data: {
            plexId: plexIdStr,
            plexToken: authToken,
            email: plexUser.email,
            username: plexUser.username,
          },
        });
        await tx.appSettings.create({
          data: { userId: created.id, localAuthEnabled: false, lastSeenVersion: installedVersion() },
        });
        return created;
      },
      { isolationLevel: "Serializable" }
    );

    if (!user) {
      // Another request beat us during setup — surface the same error the
      // post-setup path would.
      return NextResponse.json(
        { error: "This Plex account is not linked to the admin user. Use Settings > Authentication to link your Plex account." },
        { status: 403 }
      );
    }

    attempt.succeeded();

    // Rotating clears any transient state (e.g. SSO handshake fields from an
    // abandoned OIDC init) before establishing the authenticated session —
    // matches the pattern in the existing-user branch above and in local/login
    // and the SSO callback.
    const session = await rotateSession();
    session.userId = user.id;
    session.isLoggedIn = true;
    session.sessionVersion = 0;
    await session.save();

    apiLogger.info("Auth", `Setup completed: Plex user "${user.username}" created`, auditMeta(request));

    return NextResponse.json({
      authenticated: true,
      user: { id: user.id, username: user.username },
      // The account was created just now: it has no server yet.
      hasServers: false,
    });
  } catch (error) {
    // Reached when plex.tv rejects the token as well as on a real fault: either
    // way the attempt stays charged, and the address belongs on the line.
    apiLogger.error("Auth", "Plex token auth failed", { error: String(error), ...auditMeta(request) });
    return NextResponse.json(
      { error: "Authentication failed" },
      { status: 500 }
    );
  }
});
