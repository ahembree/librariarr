import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { getDimensionMeta, isPlayDimension } from "@/lib/dashboard/custom-dimensions";
import { appCache } from "@/lib/cache/memory-cache";
import { resolveStatsScope } from "@/lib/media/stats-scope";
import { computeBreakdown } from "@/lib/media/breakdown";
import { parsePlayedBy, playedByCacheKey, userPlayedItemIds } from "@/lib/media/user-played-items";
import { parsePlaySource, playSourceCacheKey } from "@/lib/media/play-scope";

export const GET = withSession(async (session, request: NextRequest) => {
  const { searchParams } = request.nextUrl;
  const dimensionId = searchParams.get("dimension");
  const serverId = searchParams.get("serverId");

  if (!dimensionId) {
    return NextResponse.json({ error: "Missing dimension parameter" }, { status: 400 });
  }

  const meta = getDimensionMeta(dimensionId);
  if (!meta) {
    return NextResponse.json({ error: "Invalid dimension" }, { status: 400 });
  }

  // A user page's card: only that account's plays or played items (`user`, `since`).
  const playedBy = parsePlayedBy(searchParams);
  if (playedBy === "invalid") {
    return NextResponse.json({ error: "Invalid since" }, { status: 400 });
  }
  // A play dimension's card may keep Tracearr's plays only (`source=tracearr`).
  const tracearrOnly = parsePlaySource(searchParams);
  if (tracearrOnly === "invalid") {
    return NextResponse.json({ error: "Invalid source" }, { status: 400 });
  }

  const scope = await resolveStatsScope(session.userId, serverId);
  if (scope === "server-not-found") {
    return NextResponse.json({ error: "Server not found" }, { status: 404 });
  }

  if (scope.serverIds.length === 0) {
    return NextResponse.json({ breakdown: [] });
  }

  const ofPlays = isPlayDimension(meta);
  // A play belongs to the copy that was played: plays, and one account's
  // items, are never deduplicated.
  const dedupEnabled = scope.dedupEnabled && !playedBy && !ofPlays;
  const cacheKey = `custom-stats:${dimensionId}:${[...scope.serverIds].sort().join(",")}:${dedupEnabled ? "dedup" : "raw"}${playedByCacheKey(playedBy)}${ofPlays ? playSourceCacheKey(tracearrOnly) : ""}`;
  const breakdown = await appCache.getOrSet(
    cacheKey,
    async () =>
      computeBreakdown(
        meta,
        scope.serverIds,
        dedupEnabled,
        // A play dimension narrows the plays themselves, not the items.
        playedBy && !ofPlays ? await userPlayedItemIds(session.userId, playedBy, scope.serverIds) : null,
        { username: playedBy?.username, since: playedBy?.since, tracearrOnly },
      ),
    60_000,
  );

  return NextResponse.json({ breakdown });
});
