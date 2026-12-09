import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { rotateSession } from "@/lib/auth/session";
import bcrypt from "bcryptjs";
import { apiLogger } from "@/lib/logger";
import { validateRequest, authSetupSchema } from "@/lib/validation";
import { checkAuthRateLimit, SETUP_BUCKET } from "@/lib/rate-limit/rate-limiter";
import { installedVersion } from "@/lib/version/whats-new";
import { withAuditRequest } from "@/lib/audit/context";

export const POST = withAuditRequest(async function POST(request: NextRequest) {
  try {
    // Open to anyone until the first admin exists, and each call costs a
    // bcrypt hash: bounded like a login (see `SETUP_BUCKET`).
    const rateLimited = checkAuthRateLimit(request, SETUP_BUCKET);
    if (rateLimited) return rateLimited;

    // Validate input outside the transaction so a bad payload doesn't even
    // hit the DB (bcrypt is expensive — do it before the lock too).
    const { data, error } = await validateRequest(request, authSetupSchema);
    if (error) return error;
    const { username, password } = data;

    // Cheap up-front guard for the common case (already set up). The
    // authoritative check is inside the Serializable transaction below — two
    // concurrent setup requests must not both succeed.
    const initialCount = await prisma.user.count();
    if (initialCount > 0) {
      return NextResponse.json(
        { error: "Setup has already been completed" },
        { status: 403 }
      );
    }

    const passwordHash = await bcrypt.hash(password, 12);

    // Atomically create the first user + their AppSettings + mark setup
    // complete. PostgreSQL SSI catches the race where two concurrent setup
    // requests both pass the initialCount guard above and both try to create
    // an admin — the loser sees a serialization error (500) and can retry.
    const user = await prisma.$transaction(
      async (tx) => {
        const inner = await tx.user.count();
        if (inner > 0) return null;
        const created = await tx.user.create({
          data: {
            localUsername: username.trim().toLowerCase(),
            passwordHash,
            username: username.trim(),
          },
        });
        await tx.appSettings.create({
          // Local-first setup: enable local auth, and default the Plex login
          // button off since no Plex account is linked yet. (The check-setup
          // endpoint enforces this too — but storing the explicit value
          // means anything that reads it directly sees the truth.)
          data: {
            userId: created.id,
            localAuthEnabled: true,
            plexLoginEnabled: false,
            lastSeenVersion: installedVersion(),
          },
        });
        await tx.systemConfig.upsert({
          where: { id: "singleton" },
          update: { setupCompleted: true },
          create: {
            id: "singleton",
            plexClientId: crypto.randomUUID(),
            setupCompleted: true,
          },
        });
        return created;
      },
      { isolationLevel: "Serializable" }
    );

    if (!user) {
      return NextResponse.json(
        { error: "Setup has already been completed" },
        { status: 403 }
      );
    }

    // Set session (destroy first to clear any stale data, e.g. a pre-seeded cookie)
    const session = await rotateSession();
    session.userId = user.id;
    session.isLoggedIn = true;
    session.sessionVersion = 0;
    await session.save();

    apiLogger.info("Auth", `Setup completed: local user "${username}" created`);

    return NextResponse.json({
      success: true,
      user: { id: user.id, username: user.username },
    });
  } catch (error) {
    apiLogger.error("Auth", "Setup failed", { error: String(error) });
    return NextResponse.json(
      { error: "Setup failed" },
      { status: 500 }
    );
  }
});
