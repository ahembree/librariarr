import { randomUUID } from "crypto";
import { prisma } from "@/lib/db";
import { withDeadlockRetry } from "@/lib/db-retry";
import type { MediaMetadataItem } from "@/lib/media-server/types";
import { editionOf, mediaVersions } from "@/lib/media/versions";

/**
 * Stores the versions of the items a sync writes (`MediaItemVersion`): the
 * full set of every item with two or more, none for the rest. The facts of
 * one file are read by `sync-server.ts` (`fileFactsOf`), which also writes the
 * main version's into the item's own columns.
 */

/** One version's columns, in the order the server lists the versions. */
export interface ItemVersionRow {
  edition: string | null;
  name: string | null;
  resolution: string | null;
  videoWidth: number | null;
  videoHeight: number | null;
  videoCodec: string | null;
  videoProfile: string | null;
  videoBitDepth: number | null;
  videoBitrate: number | null;
  dynamicRange: string | null;
  audioCodec: string | null;
  audioProfile: string | null;
  audioChannels: number | null;
  container: string | null;
  fileSize: bigint | null;
  filePath: string | null;
  duration: number | null;
}

const VERSION_COLUMNS = [
  "edition", "name", "resolution", "videoWidth", "videoHeight", "videoCodec", "videoProfile",
  "videoBitDepth", "videoBitrate", "dynamicRange", "audioCodec", "audioProfile", "audioChannels",
  "container", "fileSize", "filePath", "duration",
] as const satisfies ReadonlyArray<keyof ItemVersionRow>;

const INSERT_COLUMNS = ["id", "mediaItemId", "position", ...VERSION_COLUMNS, "createdAt"];

/** Rows per INSERT, far under Postgres' bind-parameter limit. */
const INSERT_ROWS = 1000;

/**
 * Replaces the stored versions of `items` (each written by this batch) with
 * the ones given. An item with fewer than two versions keeps no row.
 */
export async function writeItemVersions(
  items: ReadonlyArray<{ mediaItemId: string; versions: readonly ItemVersionRow[] }>,
  now: Date,
): Promise<void> {
  if (items.length === 0) return;
  const rows = items.flatMap(({ mediaItemId, versions }) =>
    versions.length < 2
      ? []
      : versions.map((version, position) => [
          randomUUID(),
          mediaItemId,
          position,
          ...VERSION_COLUMNS.map((column) => {
            const value = version[column];
            return typeof value === "bigint" ? value.toString() : value;
          }),
          now,
        ]),
  );
  const ids = items.map((item) => item.mediaItemId);
  const clear = () =>
    prisma.$executeRawUnsafe(`DELETE FROM "MediaItemVersion" WHERE "mediaItemId" = ANY($1::text[])`, ids);

  if (rows.length === 0) {
    await clear();
    return;
  }
  const columns = INSERT_COLUMNS.map((c) => `"${c}"`).join(",");
  const casts = INSERT_COLUMNS.map((c) => (c === "fileSize" ? "::bigint" : ""));
  // One transaction: a reader never finds an item between its two sets.
  await withDeadlockRetry("writeItemVersions", () => {
    const statements = [clear()];
    for (let start = 0; start < rows.length; start += INSERT_ROWS) {
      const slice = rows.slice(start, start + INSERT_ROWS);
      const values = slice.map(
        (_, r) => `(${casts.map((cast, c) => `$${r * casts.length + c + 1}${cast}`).join(",")})`,
      );
      statements.push(
        prisma.$executeRawUnsafe(
          `INSERT INTO "MediaItemVersion" (${columns}) VALUES ${values.join(",")}`,
          ...slice.flat(),
        ),
      );
    }
    return prisma.$transaction(statements);
  });
}

/**
 * Whether a Plex item otherwise unchanged on the server must be read again for
 * its versions: the listing names another number of them than is stored. A
 * listing without `Media` says nothing about a row already counted.
 */
export function versionsChanged(item: MediaMetadataItem, storedCount: number | null | undefined): boolean {
  const listed = mediaVersions(item.Media).length;
  if (storedCount == null) return listed > 1;
  return item.Media != null && listed !== storedCount;
}

/**
 * Fills `versionCount` and `edition` of stored rows no sync has counted yet,
 * from the listing alone. Only for items of at most one version, which have
 * nothing else to store (`versionsChanged` sends the others through the
 * detail fetch), so an upgrade needs no second read of the whole library.
 */
export async function fillVersionCounts(
  libraryId: string,
  libraryType: "MOVIE" | "SERIES" | "MUSIC",
  items: readonly MediaMetadataItem[],
): Promise<void> {
  if (items.length === 0) return;
  const versions = items.map((item) => mediaVersions(item.Media));
  await prisma.$executeRawUnsafe(
    `UPDATE "MediaItem" mi SET "versionCount" = v."count", "edition" = v."edition"
       FROM unnest($2::text[], $3::int[], $4::text[]) AS v("ratingKey", "count", "edition")
      WHERE mi."libraryId" = $1 AND mi."ratingKey" = v."ratingKey" AND mi."versionCount" IS NULL`,
    libraryId,
    items.map((item) => item.ratingKey),
    versions.map((v) => v.length),
    items.map((item, i) =>
      libraryType === "MUSIC"
        ? null
        : editionOf({
            editionTitle: item.editionTitle,
            path: versions[i][0]?.Part?.[0]?.file,
            isMovie: libraryType === "MOVIE",
            several: false,
          }),
    ),
  );
}

/**
 * Per enabled server, how many of its items of `type` in an enabled library no
 * sync has counted the versions of yet. `serverIds` limits the count to those
 * servers (a rule set's); empty or omitted means every server.
 */
export async function countPendingVersions(
  userId: string,
  type: "MOVIE" | "SERIES" | "MUSIC",
  serverIds?: readonly string[],
): Promise<Array<{ name: string; pending: number }>> {
  const scoped = serverIds && serverIds.length > 0;
  const rows = await prisma.$queryRawUnsafe<Array<{ name: string; pending: bigint }>>(
    `SELECT s."name", COUNT(*) AS "pending"
       FROM "MediaItem" mi
       JOIN "Library" l ON l."id" = mi."libraryId"
       JOIN "MediaServer" s ON s."id" = l."mediaServerId"
      WHERE s."userId" = $1 AND s."enabled" AND l."enabled"
        AND mi."type"::text = $2
        AND mi."versionCount" IS NULL
        ${scoped ? `AND s."id" = ANY($3::text[])` : ""}
      GROUP BY s."id", s."name"
      ORDER BY s."name"`,
    userId, type, ...(scoped ? [[...serverIds!]] : []),
  );
  return rows.map((row) => ({ name: row.name, pending: Number(row.pending) }));
}
