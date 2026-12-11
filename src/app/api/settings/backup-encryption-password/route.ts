import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { prisma } from "@/lib/db";
import { validateRequest, backupEncryptionPasswordSchema } from "@/lib/validation";
import { hasRecentLogin } from "@/lib/auth/recent-login";
import { reauthRequired } from "@/lib/auth/reauth";
import { logSecurityChange } from "@/lib/auth/audit";

export const GET = withSession(async (session) => {
  const settings = await prisma.appSettings.findUnique({
    where: { userId: session.userId },
    select: { backupEncryptionPassword: true },
  });

  return NextResponse.json({
    hasPassword: !!settings?.backupEncryptionPassword,
  });
});

export const PUT = withSession(async (session, request: NextRequest) => {
  // A backup is protected by this password and by nothing the request that
  // makes it names (recent-login.ts), so this route is the one place the
  // passphrase is chosen — for every backup from now on, manual or scheduled.
  // Left open, a stale cookie could set one of its own, which decrypts any
  // copy it later obtains and locks the admin out of restoring, or clear it,
  // which leaves the next backup a readable file (its credentials still
  // encrypted under the install's key, where there is one).
  if (!hasRecentLogin(session)) {
    return reauthRequired(session.userId, "Changing the backup encryption password");
  }

  const { data, error } = await validateRequest(request, backupEncryptionPasswordSchema);
  if (error) return error;

  await prisma.appSettings.upsert({
    where: { userId: session.userId },
    update: { backupEncryptionPassword: data.backupEncryptionPassword },
    create: { userId: session.userId, backupEncryptionPassword: data.backupEncryptionPassword },
  });

  logSecurityChange(
    request,
    data.backupEncryptionPassword
      ? "Backup encryption password set"
      : "Backup encryption password removed — scheduled backups are no longer encrypted",
  );

  return NextResponse.json({
    hasPassword: !!data.backupEncryptionPassword,
  });
});
