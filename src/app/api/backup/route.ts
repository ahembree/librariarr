import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { createBackup, getBackupPassphrase, listBackups } from "@/lib/backup/backup-service";
import { validateRequest, backupCreateSchema } from "@/lib/validation";
import { sanitizeErrorDetail } from "@/lib/api/sanitize";
import { encryptionKeyId } from "@/lib/secrets/stored-secrets";
import { hasRecentLogin } from "@/lib/auth/recent-login";
import { reauthRequired } from "@/lib/auth/reauth";

export const GET = withSession(async () => {
  const backups = await listBackups();
  // Whether a backup written without a password keeps its credentials
  // encrypted (under this install's key), for the panel's wording.
  return NextResponse.json({ backups, credentialsEncryptedWithoutPassword: encryptionKeyId() !== null });
});

export const POST = withSession(async (session, request: NextRequest) => {
  // A backup holds every credential the instance stores — the Plex token
  // among them — and `passphrase` lets the caller choose the key it is
  // encrypted with. Signing in with that Plex token stamps a fresh
  // `authenticatedAt`, so a stolen cookie that could make and download a
  // backup could also pass every recent-login check (see recent-login.ts).
  if (!hasRecentLogin(session)) {
    return reauthRequired(session.userId, "Creating a backup");
  }

  const { data, error } = await validateRequest(request, backupCreateSchema);
  if (error) return error;

  try {
    const passphrase = data.passphrase ?? (await getBackupPassphrase());
    const configOnly = !data.includeMediaData;
    // Without a passphrase the credentials in the file stay encrypted under
    // this install's key; `createBackup` warns when it has neither.
    const filename = await createBackup(passphrase, configOnly);
    return NextResponse.json({ success: true, filename });
  } catch (error) {
    return NextResponse.json(
      { error: sanitizeErrorDetail(error instanceof Error ? error.message : "Backup failed") },
      { status: 500 }
    );
  }
});
