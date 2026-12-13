import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { getDimensionMeta, supportsTimelineBreakdown } from "@/lib/dashboard/custom-dimensions";
import { resolveStatsScope } from "@/lib/media/stats-scope";
import { parsePlayedBy, playedByCacheKey, userPlayedItemIds } from "@/lib/media/user-played-items";
import {
  getTimelineCached,
  ALLOWED_DATE_COLUMNS,
  VALID_BINS,
  VALID_MEASURES,
  VALID_TYPES,
} from "@/lib/media/timeline";

// Re-exported for consumers that imported the type from the route (e.g. charts).
export type { TimelinePoint } from "@/lib/media/timeline";

export const GET = withSession(async (session, request: NextRequest) => {
  const { searchParams } = request.nextUrl;
  const dateField = searchParams.get("dateField");
  const bin = searchParams.get("bin") ?? "month";
  const measure = searchParams.get("measure") ?? "count";
  const breakdownDim = searchParams.get("breakdown");
  const serverId = searchParams.get("serverId");
  const typeFilter = searchParams.get("type");
  const topNParam = searchParams.get("topN");
  const topN = topNParam ? parseInt(topNParam, 10) : null;

  if (!dateField || !ALLOWED_DATE_COLUMNS.has(dateField)) {
    return NextResponse.json({ error: "Invalid or missing dateField" }, { status: 400 });
  }
  if (!VALID_BINS.has(bin)) {
    return NextResponse.json({ error: "Invalid bin" }, { status: 400 });
  }
  if (!VALID_MEASURES.has(measure)) {
    return NextResponse.json({ error: "Invalid measure" }, { status: 400 });
  }
  if (typeFilter && !VALID_TYPES.has(typeFilter)) {
    return NextResponse.json({ error: "Invalid type" }, { status: 400 });
  }

  const breakdownMeta = breakdownDim ? getDimensionMeta(breakdownDim) : null;
  if (breakdownDim && !breakdownMeta) {
    return NextResponse.json({ error: "Invalid breakdown dimension" }, { status: 400 });
  }
  if (breakdownMeta && !supportsTimelineBreakdown(breakdownMeta)) {
    // Refused rather than silently charting an uncoloured total under a
    // "by Genre" card title.
    return NextResponse.json(
      { error: `Cannot break a timeline down by ${breakdownMeta.label}` },
      { status: 400 },
    );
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
    return NextResponse.json({ points: [], series: [] });
  }

  const result = await getTimelineCached({
    dateField,
    bin,
    measure,
    breakdownMeta: breakdownMeta ?? null,
    breakdownDim,
    serverIds: scope.serverIds,
    typeFilter,
    topN,
    // A play belongs to the copy that was played: one account's items are never deduplicated.
    dedupEnabled: scope.dedupEnabled && !playedBy,
    ...(playedBy && {
      items: {
        key: playedByCacheKey(playedBy),
        load: () => userPlayedItemIds(session.userId, playedBy, scope.serverIds),
      },
    }),
  });

  return NextResponse.json(result);
});
