import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { getDimensionMeta, canCrossTabulate } from "@/lib/dashboard/custom-dimensions";
import { appCache } from "@/lib/cache/memory-cache";
import { resolveStatsScope } from "@/lib/media/stats-scope";
import { computeCrossTab } from "@/lib/media/cross-tab";
import { parsePlayedBy, playedByCacheKey, userPlayedItemIds } from "@/lib/media/user-played-items";

export const GET = withSession(async (session, request: NextRequest) => {
  const { searchParams } = request.nextUrl;
  const dim1Id = searchParams.get("dimension1");
  const dim2Id = searchParams.get("dimension2");
  const serverId = searchParams.get("serverId");

  if (!dim1Id || !dim2Id) {
    return NextResponse.json({ error: "Missing dimension1 or dimension2" }, { status: 400 });
  }
  if (dim1Id === dim2Id) {
    return NextResponse.json({ error: "Dimensions must differ" }, { status: 400 });
  }

  const meta1 = getDimensionMeta(dim1Id);
  const meta2 = getDimensionMeta(dim2Id);
  if (!meta1 || !meta2) {
    return NextResponse.json({ error: "Invalid dimension" }, { status: 400 });
  }

  if (!canCrossTabulate(meta1, meta2)) {
    return NextResponse.json({ error: "Cannot cross two stream dimensions" }, { status: 400 });
  }

  // A user page's card: only the items that account played (`user`, `since`).
  const playedBy = parsePlayedBy(searchParams);
  if (playedBy === "invalid") {
    return NextResponse.json({ error: "Invalid since" }, { status: 400 });
  }

  const scope = await resolveStatsScope(session.userId, serverId);
  if (scope === "server-not-found") {
    return NextResponse.json({ error: "Server not found" }, { status: 404 });
  }

  if (scope.serverIds.length === 0) {
    return NextResponse.json({ rows: [] });
  }

  // A play belongs to the copy that was played: one account's items are never deduplicated.
  const dedupEnabled = scope.dedupEnabled && !playedBy;
  const cacheKey = `cross-tab:${dim1Id}:${dim2Id}:${[...scope.serverIds].sort().join(",")}:${dedupEnabled ? "dedup" : "raw"}${playedByCacheKey(playedBy)}`;
  const expensive = ["json_unnest", "stream_group"];
  const ttl = (expensive.includes(meta1.category) || expensive.includes(meta2.category))
    ? 120_000 : 60_000;

  const rows = await appCache.getOrSet(
    cacheKey,
    async () =>
      computeCrossTab(
        meta1,
        meta2,
        scope.serverIds,
        dedupEnabled,
        playedBy ? await userPlayedItemIds(session.userId, playedBy, scope.serverIds) : null,
      ),
    ttl,
  );
  return NextResponse.json({ rows });
});
