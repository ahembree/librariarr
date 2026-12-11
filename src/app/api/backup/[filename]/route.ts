import { NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { getBackupFilePath, deleteBackup } from "@/lib/backup/backup-service";
import { hasRecentLogin } from "@/lib/auth/recent-login";
import { reauthRequired } from "@/lib/auth/reauth";
import fs from "fs/promises";
import { logSecurityChange } from "@/lib/auth/audit";

export const GET = withSession(async (
  session,
  request: Request,
  { params }: { params: Promise<{ filename: string }> }
) => {
  // The file carries the Plex token (User.plexToken) and every server's and
  // integration's credentials — behind the saved backup password, encrypted
  // under the install's key, or in the clear where there is neither — along
  // with the account's password hash. Whoever holds the Plex token can sign in
  // with it and pass every recent-login check, so taking a copy needs a recent
  // sign-in, whoever made the file (a scheduled backup sits in the same
  // directory). Creating one does not: nothing leaves the server. Settings
  // renews it in place (`fetchWithReauth`).
  if (!hasRecentLogin(session)) {
    return reauthRequired(session.userId, "Downloading a backup");
  }

  const { filename } = await params;
  const filepath = getBackupFilePath(filename);
  if (!filepath) {
    return NextResponse.json({ error: "Invalid filename" }, { status: 400 });
  }

  try {
    const data = await fs.readFile(filepath);
    // The file holds every stored credential: who took a copy is on record.
    logSecurityChange(request, `Backup downloaded: ${filename}`);
    const isGz = filename.endsWith(".gz");
    return new NextResponse(data, {
      headers: {
        "Content-Type": isGz ? "application/gzip" : "application/json",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": String(data.length),
        // Holds the instance's credentials: never kept by a browser or proxy cache.
        "Cache-Control": "no-store",
      },
    });
  } catch {
    return NextResponse.json({ error: "Backup not found" }, { status: 404 });
  }
});

export const DELETE = withSession(async (
  session,
  request: Request,
  { params }: { params: Promise<{ filename: string }> }
) => {
  const { filename } = await params;
  const deleted = await deleteBackup(filename);
  if (!deleted) {
    return NextResponse.json({ error: "Backup not found" }, { status: 404 });
  }

  logSecurityChange(request, `Backup deleted: ${filename}`);
  return NextResponse.json({ success: true });
});
