import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { prisma } from "@/lib/db";
import { validateRequest, userPageLayoutSchema } from "@/lib/validation";
import { isValidUserPageLayout, type UserPageLayout } from "@/lib/user-page/card-registry";
import { staleRevisionBody } from "@/lib/settings/display-settings-events";
import { Prisma } from "@/generated/prisma/client";

/** The media-server user page's layout (null when never saved: the page draws the default) and its revision. */
export const GET = withSession(async (session) => {
  const select = { userPageLayout: true, userPageLayoutRevision: true } as const;
  const settings =
    (await prisma.appSettings.findUnique({ where: { userId: session.userId }, select })) ??
    (await prisma.appSettings.create({ data: { userId: session.userId }, select }));

  return NextResponse.json({
    layout: settings.userPageLayout as UserPageLayout | null,
    revision: settings.userPageLayoutRevision,
  });
});

/**
 * Saves the layout every user's page draws. A body carrying `revision` is
 * saved only while the stored revision still equals it, so a tab whose layout
 * is out of date gets a 409 instead of overwriting the newer one (the save
 * replaces the whole layout). Without `revision` the save is unconditional.
 */
export const PUT = withSession(async (session, request: NextRequest) => {
  const { data, error } = await validateRequest(request, userPageLayoutSchema);
  if (error) return error;

  const { layout, revision } = data;
  if (!isValidUserPageLayout(layout)) {
    return NextResponse.json({ error: "Invalid user page layout" }, { status: 400 });
  }

  const userId = session.userId;
  const jsonLayout = layout as unknown as Prisma.InputJsonValue;
  const stored = await prisma.appSettings.findUnique({
    where: { userId },
    select: { userPageLayoutRevision: true },
  });

  let newRevision: number;
  if (!stored) {
    if (revision !== undefined && revision !== 0) {
      return NextResponse.json(staleRevisionBody("user page layout", 0), { status: 409 });
    }
    try {
      await prisma.appSettings.create({
        data: { userId, userPageLayout: jsonLayout, userPageLayoutRevision: 1 },
        select: { id: true },
      });
    } catch (e) {
      // Another request created the row first: this save was based on nothing.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return conflict(userId);
      throw e;
    }
    newRevision = 1;
  } else {
    const base = stored.userPageLayoutRevision;
    if (revision !== undefined && revision !== base) return conflict(userId);
    // Conditional on the revision read above: a save that landed in between
    // moves it, and this one then matches nothing.
    const { count } = await prisma.appSettings.updateMany({
      where: { userId, userPageLayoutRevision: base },
      data: { userPageLayout: jsonLayout, userPageLayoutRevision: { increment: 1 } },
    });
    if (count === 0) return conflict(userId);
    newRevision = base + 1;
  }

  return NextResponse.json({ layout, revision: newRevision });
});

async function conflict(userId: string) {
  const current = await prisma.appSettings.findUnique({
    where: { userId },
    select: { userPageLayoutRevision: true },
  });
  return NextResponse.json(staleRevisionBody("user page layout", current?.userPageLayoutRevision ?? 0), { status: 409 });
}
