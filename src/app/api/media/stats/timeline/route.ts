import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { canColorTimeline, getDimensionMeta } from "@/lib/dashboard/custom-dimensions";
import { resolveStatsScope } from "@/lib/media/stats-scope";
import { parsePlayedBy, playedByCacheKey, userPlayedItemIds } from "@/lib/media/user-played-items";
import { parsePlaySource, playSourceCacheKey } from "@/lib/media/play-scope";
import {
  getTimelineCached,
  ALLOWED_DATE_COLUMNS,
  PLAY_DATE_FIELD,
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

  // An item date, or the plays' own (a timeline of plays).
  const ofPlays = dateField === PLAY_DATE_FIELD;
  if (!dateField || (!ofPlays && !ALLOWED_DATE_COLUMNS.has(dateField))) {
    return NextResponse.json({ error: "Invalid or missing dateField" }, { status: 400 });
  }
  if (!VALID_BINS.has(bin)) {
    return NextResponse.json({ error: "Invalid bin" }, { status: 400 });
  }
  if (!VALID_MEASURES.has(measure) || (ofPlays && measure !== "count")) {
    return NextResponse.json({ error: "Invalid measure" }, { status: 400 });
  }
  if (typeFilter && !VALID_TYPES.has(typeFilter)) {
    return NextResponse.json({ error: "Invalid type" }, { status: 400 });
  }

  const breakdownMeta = breakdownDim ? getDimensionMeta(breakdownDim) : null;
  if (breakdownDim && !breakdownMeta) {
    return NextResponse.json({ error: "Invalid breakdown dimension" }, { status: 400 });
  }
  if (breakdownMeta && !canColorTimeline(dateField, breakdownMeta)) {
    // Refused rather than silently charting an uncoloured total under a
    // "by Genre" card title (or a play's value over items, which have none).
    return NextResponse.json(
      { error: `Cannot break a timeline down by ${breakdownMeta.label}` },
      { status: 400 },
    );
  }

  // A user page's card: only that account's plays or played items (`user`, `since`).
  const playedBy = parsePlayedBy(searchParams);
  if (playedBy === "invalid") {
    return NextResponse.json({ error: "Invalid since" }, { status: 400 });
  }
  // A timeline of plays may keep Tracearr's plays only (`source=tracearr`).
  const tracearrOnly = parsePlaySource(searchParams);
  if (tracearrOnly === "invalid") {
    return NextResponse.json({ error: "Invalid source" }, { status: 400 });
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
    // A play belongs to the copy that was played: plays, and one account's
    // items, are never deduplicated.
    dedupEnabled: scope.dedupEnabled && !playedBy && !ofPlays,
    ...(ofPlays
      ? {
          // The account narrows the plays themselves.
          plays: { username: playedBy?.username, since: playedBy?.since, tracearrOnly },
          playsKey: `${playedByCacheKey(playedBy)}${playSourceCacheKey(tracearrOnly)}`,
        }
      : playedBy && {
          items: {
            key: playedByCacheKey(playedBy),
            load: () => userPlayedItemIds(session.userId, playedBy, scope.serverIds),
          },
        }),
  });

  return NextResponse.json(result);
});
