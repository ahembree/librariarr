import { prisma } from "@/lib/db";
import type { CreditKind } from "./person-key";

/**
 * The credits of one item or one show, as the detail pages read them: who each
 * name in the cast and crew is (`personId`), so it can link to the person.
 */

export interface ItemCredit {
  kind: CreditKind;
  /** The credit's place in its list; for `ACTOR`, its index in `MediaItem.roles`. */
  position: number;
  personId: string;
  name: string;
  character: string | null;
  /** Whether the person's identity carries a photo. */
  hasThumb: boolean;
}

interface CreditRow {
  kind: CreditKind;
  position: number;
  personId: string;
  name: string;
  character: string | null;
  hasThumb: boolean;
}

/** A movie's or episode's own credits, in list order per kind. */
export async function loadItemCredits(mediaItemId: string): Promise<ItemCredit[]> {
  return prisma.$queryRawUnsafe<CreditRow[]>(
    `SELECT c."kind"::text AS "kind", c."position", ps."personId", ps."name", c."character",
            (ps."thumb" IS NOT NULL) AS "hasThumb"
       FROM "MediaItemCredit" c
       JOIN "PersonSource" ps ON ps."id" = c."personSourceId"
      WHERE c."mediaItemId" = $1
      ORDER BY c."kind", c."position"`,
    mediaItemId,
  );
}

/**
 * The credits of the show an episode belongs to, or null when no sync has
 * stored that show yet (the caller then has only the episode's own credits).
 * An empty list is a show read and found to credit nobody.
 */
export async function loadSeriesCastOf(libraryId: string, showRatingKey: string | null): Promise<ItemCredit[] | null> {
  if (!showRatingKey) return null;
  const cast = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT "id" FROM "SeriesCast" WHERE "libraryId" = $1 AND "showRatingKey" = $2`,
    libraryId, showRatingKey,
  );
  if (!cast[0]) return null;
  return prisma.$queryRawUnsafe<CreditRow[]>(
    `SELECT c."kind"::text AS "kind", c."position", ps."personId", ps."name", c."character",
            (ps."thumb" IS NOT NULL) AS "hasThumb"
       FROM "SeriesCredit" c
       JOIN "PersonSource" ps ON ps."id" = c."personSourceId"
      WHERE c."seriesCastId" = $1
      ORDER BY c."kind", c."position"`,
    cast[0].id,
  );
}

/** The stored photo path of the person credited at one place on an item. */
export async function loadItemCreditThumb(mediaItemId: string, kind: CreditKind, position: number): Promise<string | null> {
  const rows = await prisma.$queryRawUnsafe<Array<{ thumb: string | null }>>(
    `SELECT ps."thumb"
       FROM "MediaItemCredit" c
       JOIN "PersonSource" ps ON ps."id" = c."personSourceId"
      WHERE c."mediaItemId" = $1 AND c."kind" = $2::"CreditKind" AND c."position" = $3`,
    mediaItemId, kind, position,
  );
  return rows[0]?.thumb ?? null;
}

/** The stored photo path of the person credited at one place on a show. */
export async function loadSeriesCreditThumb(
  libraryId: string,
  showRatingKey: string | null,
  kind: CreditKind,
  position: number,
): Promise<string | null> {
  if (!showRatingKey) return null;
  const rows = await prisma.$queryRawUnsafe<Array<{ thumb: string | null }>>(
    `SELECT ps."thumb"
       FROM "SeriesCast" sc
       JOIN "SeriesCredit" c ON c."seriesCastId" = sc."id"
       JOIN "PersonSource" ps ON ps."id" = c."personSourceId"
      WHERE sc."libraryId" = $1 AND sc."showRatingKey" = $2 AND c."kind" = $3::"CreditKind" AND c."position" = $4`,
    libraryId, showRatingKey, kind, position,
  );
  return rows[0]?.thumb ?? null;
}
