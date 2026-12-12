import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { getSeerrUserAvatar } from "@/lib/seerr/user-avatar";

// What an image the app serves may do if opened on its own: nothing.
const IMAGE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "Cache-Control": "private, max-age=3600",
};

/**
 * A Seerr requester's avatar, fetched and re-encoded on the server
 * (`src/lib/seerr/avatar-proxy.ts`). Every failure answers the same 404, so
 * the route says nothing about what the address it tried holds.
 */
export const GET = withSession(async (
  session,
  _request: NextRequest,
  { params }: { params: Promise<{ userKey: string }> }
) => {
  // Already decoded by Next.js (see the sibling requests route).
  const { userKey } = await params;
  const data = await getSeerrUserAvatar(session.userId, userKey);
  if (!data) {
    return NextResponse.json(
      { error: "Not found" },
      { status: 404, headers: { ...IMAGE_HEADERS, "Cache-Control": "private, max-age=600" } },
    );
  }
  return new NextResponse(new Uint8Array(data), {
    headers: { ...IMAGE_HEADERS, "Content-Type": "image/webp", "Content-Disposition": "inline" },
  });
});
