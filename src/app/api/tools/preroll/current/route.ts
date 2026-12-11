import { NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { prisma } from "@/lib/db";
import { PlexClient } from "@/lib/plex/client";
import { isUnreachable } from "@/lib/media-server/health-cache";

/**
 * The preroll currently set on Plex. Servers are asked in a fixed order (the
 * oldest first) and the first that answers is reported: a `findFirst` with no
 * order picks whichever row Postgres returns, so with two Plex servers the
 * value could come from either from one load to the next, and one that is
 * down would hide the value of one that is up.
 */
export const GET = withSession(async (session) => {
  const servers = await prisma.mediaServer.findMany({
    where: { userId: session.userId, type: "PLEX", enabled: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { url: true, accessToken: true, tlsSkipVerify: true },
  });

  for (const server of servers) {
    if (isUnreachable(server.url)) continue;
    try {
      const client = new PlexClient(server.url, server.accessToken, {
        skipTlsVerify: server.tlsSkipVerify,
      });
      const currentPreroll = await client.getPrerollSetting();
      return NextResponse.json({ currentPreroll, available: true });
    } catch {
      // Try the next server.
    }
  }

  return NextResponse.json({ currentPreroll: "", available: false });
});
