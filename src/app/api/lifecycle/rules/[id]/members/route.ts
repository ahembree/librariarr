import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { prisma } from "@/lib/db";
import { memberIdsFromItemData } from "@/lib/lifecycle/group-aggregate";

const MAX_ID_LENGTH = 200;

interface MatchMemberRow {
  id: string;
  title: string;
  albumTitle: string | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
  fileSize: string | null;
}

/** Season (or disc) then episode (or track), unnumbered last, then title. */
function compareMembers(a: MatchMemberRow, b: MatchMemberRow, byAlbum: boolean): number {
  if (byAlbum) {
    const album = (a.albumTitle ?? "").localeCompare(b.albumTitle ?? "");
    if (album !== 0) return album;
  }
  const season = (a.seasonNumber ?? Number.MAX_SAFE_INTEGER) - (b.seasonNumber ?? Number.MAX_SAFE_INTEGER);
  if (season !== 0) return season;
  const episode = (a.episodeNumber ?? Number.MAX_SAFE_INTEGER) - (b.episodeNumber ?? Number.MAX_SAFE_INTEGER);
  if (episode !== 0) return episode;
  return a.title.localeCompare(b.title) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * The episodes (or tracks) a grouped match was selected through: the
 * `memberIds` detection recorded on the stored match, as their current rows.
 * A member deleted since detection is counted in `missing`.
 */
export const GET = withSession(async (
  session,
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) => {
  const { id } = await params;
  const mediaItemId = request.nextUrl.searchParams.get("mediaItemId");
  if (!mediaItemId || mediaItemId.length > MAX_ID_LENGTH) {
    return NextResponse.json({ error: "mediaItemId is required" }, { status: 400 });
  }

  const ruleSet = await prisma.ruleSet.findFirst({
    where: { id, userId: session.userId },
    select: { type: true },
  });
  if (!ruleSet) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const match = await prisma.ruleMatch.findUnique({
    where: { ruleSetId_mediaItemId: { ruleSetId: id, mediaItemId } },
    select: { itemData: true },
  });
  if (!match) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const memberIds = [...new Set(memberIdsFromItemData(match.itemData))];
  // No orderBy: Prisma splits an `in` list longer than one statement's bind
  // parameters only for a plain findMany. Sorted below.
  const rows = memberIds.length === 0
    ? []
    : await prisma.mediaItem.findMany({
        where: { id: { in: memberIds } },
        select: { id: true, title: true, albumTitle: true, seasonNumber: true, episodeNumber: true, fileSize: true },
      });

  const byAlbum = ruleSet.type === "MUSIC";
  const members: MatchMemberRow[] = rows
    .map((row) => ({ ...row, fileSize: row.fileSize != null ? row.fileSize.toString() : null }))
    .sort((a, b) => compareMembers(a, b, byAlbum));

  return NextResponse.json({
    type: ruleSet.type,
    members,
    missing: memberIds.length - members.length,
  });
});
