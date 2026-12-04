import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { prisma } from "@/lib/db";
import { validateRequest, addedAtSettingsSchema } from "@/lib/validation";
import { clearAddedAtLedger } from "@/lib/sync/original-added-at";
import { logger } from "@/lib/logger";

/**
 * Original date added (`src/lib/sync/original-added-at.ts`): keep the earliest
 * date added through file replacements, and optionally write it back to Plex.
 * Both off by default.
 */
export const GET = withSession(async (session) => {
  const settings = await prisma.appSettings.findUnique({
    where: { userId: session.userId },
    select: { preserveOriginalAddedAt: true, restorePlexAddedAt: true },
  });

  return NextResponse.json({
    preserveOriginalAddedAt: settings?.preserveOriginalAddedAt ?? false,
    restorePlexAddedAt: settings?.restorePlexAddedAt ?? false,
  });
});

export const PUT = withSession(async (session, request: NextRequest) => {
  const { data, error } = await validateRequest(request, addedAtSettingsSchema);
  if (error) return error;
  const { preserveOriginalAddedAt, restorePlexAddedAt } = data;

  const previous = await prisma.appSettings.findUnique({
    where: { userId: session.userId },
    select: { preserveOriginalAddedAt: true },
  });

  await prisma.appSettings.upsert({
    where: { userId: session.userId },
    update: { preserveOriginalAddedAt, restorePlexAddedAt },
    create: { userId: session.userId, preserveOriginalAddedAt, restorePlexAddedAt },
  });

  // Turned off: the dates it recorded would otherwise come back, stale, the
  // next time it is turned on.
  if (previous?.preserveOriginalAddedAt && !preserveOriginalAddedAt) {
    await clearAddedAtLedger();
  }

  if ((previous?.preserveOriginalAddedAt ?? false) !== preserveOriginalAddedAt) {
    logger.info("Settings", `Preserve original date added ${preserveOriginalAddedAt ? "enabled" : "disabled"}`);
  }

  return NextResponse.json({ preserveOriginalAddedAt, restorePlexAddedAt });
});
