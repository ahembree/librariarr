import { NextRequest, NextResponse } from "next/server";
import { invalidateAccountAvatar } from "@/lib/plex/account-avatar";
import { checkPlexPin, getPlexUser } from "@/lib/plex/auth";
import { prisma } from "@/lib/db";
import { withSession } from "@/lib/auth/with-session";
import { apiLogger } from "@/lib/logger";
import { validateRequest, plexLinkSchema } from "@/lib/validation";
import { hasRecentLogin } from "@/lib/auth/recent-login";
import { reauthRequired } from "@/lib/auth/reauth";
import { announceDisplaySettingsChanged } from "@/lib/settings/display-settings-events";
import { clearOidcHandshake } from "@/lib/sso/handshake";

export const POST = withSession(async (session, request: NextRequest) => {
  // Verify user still exists (handles stale sessions after DB reset)
  const currentUser = await prisma.user.findUnique({
    where: { id: session.userId },
    select: { id: true, sessionVersion: true },
  });
  if (!currentUser) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // A linked Plex account is a way to sign in that outlives this session, and
  // any Plex account can be linked here — a stolen cookie must not be enough
  // (see recent-login.ts).
  if (!hasRecentLogin(session)) {
    return reauthRequired(session.userId, "Linking a Plex account");
  }

  try {
    const { data, error } = await validateRequest(request, plexLinkSchema);
    if (error) return error;

    // Resolve the Plex auth token from either direct authToken or pinId
    let plexAuthToken: string;
    if (data.authToken) {
      plexAuthToken = data.authToken;
    } else if (data.pinId) {
      const pin = await checkPlexPin(data.pinId);
      if (!pin.authToken) {
        return NextResponse.json({ linked: false, message: "Plex authentication not yet completed" });
      }
      plexAuthToken = pin.authToken;
    } else {
      return NextResponse.json({ error: "Validation failed" }, { status: 400 });
    }

    const plexUser = await getPlexUser(plexAuthToken);
    const plexIdStr = plexUser.id.toString();

    const existingPlexUser = await prisma.user.findUnique({
      where: { plexId: plexIdStr },
      select: { id: true },
    });

    if (existingPlexUser && existingPlexUser.id !== session.userId) {
      return NextResponse.json(
        { error: "This Plex account is already linked to another user" },
        { status: 409 }
      );
    }

    // Link Plex to the current user
    await prisma.user.update({
      where: { id: session.userId },
      data: {
        plexId: plexIdStr,
        plexToken: plexAuthToken,
        email: plexUser.email || undefined,
      },
    });
    // The sidebar's account picture is this Plex account's from now on.
    invalidateAccountAvatar();

    // Refresh the session version, and clear any transient OIDC handshake
    // fields that might be left over from an abandoned SSO init — they should
    // never outlive the redirect they were issued for, and shouldn't
    // accumulate in long-lived authenticated sessions. The token stays in the
    // User row only (see `SessionData`).
    session.sessionVersion = currentUser.sessionVersion;
    clearOidcHandshake(session);
    await session.save();

    apiLogger.info("Auth", `Plex account linked for user "${session.userId}"`);
    // The user chip names the sign-in method.
    announceDisplaySettingsChanged(session.userId);

    // Whether Plex sign-in is on, so the page can offer to turn it on: linking
    // never changes it, and a setup done with a password leaves it off — the
    // admin who just linked Plex would otherwise find the Plex button missing
    // from the login page with nothing saying why.
    const settings = await prisma.appSettings.findFirst({
      where: { userId: session.userId },
      select: { plexLoginEnabled: true },
    });

    return NextResponse.json({
      linked: true,
      plexUsername: plexUser.username,
      plexLoginEnabled: settings?.plexLoginEnabled ?? true,
    });
  } catch (error) {
    apiLogger.error("Auth", "Plex link failed", { error: String(error) });
    return NextResponse.json(
      { error: "Failed to link Plex account" },
      { status: 500 }
    );
  }
});
