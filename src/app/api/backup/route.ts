import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { createBackup, getBackupPassphrase, listBackups } from "@/lib/backup/backup-service";
import { validateRequest, backupCreateSchema } from "@/lib/validation";
import { sanitizeErrorDetail } from "@/lib/api/sanitize";
import { encryptionKeyId } from "@/lib/secrets/stored-secrets";

export const GET = withSession(async () => {
  const backups = await listBackups();
  // Whether a backup written without a password keeps its credentials
  // encrypted (under this install's key), for the panel's wording.
  return NextResponse.json({ backups, credentialsEncryptedWithoutPassword: encryptionKeyId() !== null });
});

// No recent sign-in is asked for: a backup made here is the one the schedule
// makes on its own — protected by the saved backup encryption password or,
// without one, with its credentials encrypted under the install's key — and
// the request cannot choose what protects it. Reading one is what is guarded:
// downloading and restoring each need a recent sign-in, and so does changing
// the saved password.
export const POST = withSession(async (_session, request: NextRequest) => {
  const { data, error } = await validateRequest(request, backupCreateSchema);
  if (error) return error;

  try {
    const configOnly = !data.includeMediaData;
    // Without a saved password the credentials in the file stay encrypted
    // under this install's key; `createBackup` warns when it has neither.
    const filename = await createBackup(await getBackupPassphrase(), configOnly);
    return NextResponse.json({ success: true, filename });
  } catch (error) {
    return NextResponse.json(
      { error: sanitizeErrorDetail(error instanceof Error ? error.message : "Backup failed") },
      { status: 500 }
    );
  }
});
