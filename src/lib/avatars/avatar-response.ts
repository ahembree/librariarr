import { NextResponse } from "next/server";

// What an image the app serves may do if opened on its own: nothing. The
// routes are also listed in next.config.ts's image-route entry, which is the
// one that decides the policy a response carries.
const IMAGE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
};

/**
 * An avatar proxy's answer: the WebP, or for any failure the same 404, so a
 * route says nothing about what the address it tried holds.
 */
export function avatarResponse(data: Buffer | null): NextResponse {
  if (!data) {
    return NextResponse.json(
      { error: "Not found" },
      // Not kept by the browser: the server already remembers a failure for
      // ten minutes, and a browser-cached 404 would outlive a fix (a restart,
      // a corrected server) for as long again.
      { status: 404, headers: { ...IMAGE_HEADERS, "Cache-Control": "no-store" } },
    );
  }
  return new NextResponse(new Uint8Array(data), {
    headers: {
      ...IMAGE_HEADERS,
      "Content-Type": "image/webp",
      "Content-Disposition": "inline",
      "Cache-Control": "private, max-age=3600",
    },
  });
}
