import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { getDimensionMeta, canCrossTabulate, isPlayDimension } from "@/lib/dashboard/custom-dimensions";
import { appCache } from "@/lib/cache/memory-cache";
import { resolveStatsScope } from "@/lib/media/stats-scope";
import { computeCrossTab } from "@/lib/media/cross-tab";
import { parsePlayedBy, playedByCacheKey, userPlayedItemIds } from "@/lib/media/user-played-items";
import { parsePlaySource, playSourceCacheKey } from "@/lib/media/play-scope";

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
    const error = meta1.category === "stream_group" && meta2.category === "stream_group"
      ? "Cannot cross two stream dimensions"
      : "Cannot cross a play dimension with a stream dimension";
    return NextResponse.json({ error }, { status: 400 });
  }

  // A user page's card: only that account's plays or played items (`user`, `since`).
  const playedBy = parsePlayedBy(searchParams);
  if (playedBy === "invalid") {
    return NextResponse.json({ error: "Invalid since" }, { status: 400 });
  }
  // A card over a play dimension may keep Tracearr's plays only (`source=tracearr`).
  const tracearrOnly = parsePlaySource(searchParams);
  if (tracearrOnly === "invalid") {
    return NextResponse.json({ error: "Invalid source" }, { status: 400 });
  }

  const scope = await resolveStatsScope(session.userId, serverId);
  if (scope === "server-not-found") {
    return NextResponse.json({ error: "Server not found" }, { status: 404 });
  }

  if (scope.serverIds.length === 0) {
    return NextResponse.json({ rows: [] });
  }

  // Either dimension read from each play: the cells count plays.
  const ofPlays = isPlayDimension(meta1) || isPlayDimension(meta2);
  // A play belongs to the copy that was played: plays, and one account's
  // items, are never deduplicated.
  const dedupEnabled = scope.dedupEnabled && !playedBy && !ofPlays;
  const cacheKey = `cross-tab:${dim1Id}:${dim2Id}:${[...scope.serverIds].sort().join(",")}:${dedupEnabled ? "dedup" : "raw"}${playedByCacheKey(playedBy)}${ofPlays ? playSourceCacheKey(tracearrOnly) : ""}`;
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
        // Over plays, the account narrows the plays themselves, not the items.
        playedBy && !ofPlays ? await userPlayedItemIds(session.userId, playedBy, scope.serverIds) : null,
        { username: playedBy?.username, since: playedBy?.since, tracearrOnly },
      ),
    ttl,
  );
  return NextResponse.json({ rows });
});
