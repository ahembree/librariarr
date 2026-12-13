import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import type { MediaServerClient } from "@/lib/media-server/client";
import { jellyfinPersonIdOf } from "./person-key";

/**
 * Jellyfin/Emby identify a person by an item id of their own server, so the
 * same person on two such servers has two ids. Their TMDB and IMDb ids, read
 * from the person items, are what joins them (`recomputePersonLinks`).
 *
 * Each person is asked for once (`externalIdsCheckedAt`), a batch per request.
 * A failed batch is left unasked, for the next sync.
 *
 * A batch whose answer names none of the people asked for is ambiguous: a
 * server that does not answer this lookup with person items looks the same
 * as people the server no longer has. It is held back until another batch of
 * the run is answered — proof the lookup works, so the held people are marked
 * as asked — and left unasked when none is, so nobody stays unlinked for good.
 */

/** Unanswered batches in a row, none answered, before the lookup is taken not to work. */
const UNANSWERED_BATCHES_BEFORE_GIVING_UP = 3;

async function markChecked(
  rows: ReadonlyArray<{ id: string }>,
  idsOf: (row: { id: string }) => { tmdbId?: string; imdbId?: string } | undefined,
): Promise<void> {
  if (rows.length === 0) return;
  await prisma.$executeRawUnsafe(
    `UPDATE "PersonSource" ps
        SET "tmdbId" = NULLIF(u."tmdbId", ''), "imdbId" = NULLIF(u."imdbId", ''), "externalIdsCheckedAt" = $4
       FROM unnest($1::text[], $2::text[], $3::text[]) AS u("id","tmdbId","imdbId")
      WHERE ps."id" = u."id"`,
    rows.map((row) => row.id), rows.map((row) => cleanId(idsOf(row)?.tmdbId)), rows.map((row) => cleanId(idsOf(row)?.imdbId)), new Date(),
  );
}

/** People asked for per request. */
export const PERSON_EXTERNAL_ID_BATCH = 100;
/** Most people asked for in one sync; the rest wait for the next. */
export const PERSON_EXTERNAL_ID_MAX_PER_RUN = 20_000;
const MAX_EXTERNAL_ID_LENGTH = 64;

function cleanId(value: string | undefined): string {
  return value && value.length <= MAX_EXTERNAL_ID_LENGTH ? value : "";
}

export async function fillPersonExternalIds(
  client: { getPersonExternalIds?: MediaServerClient["getPersonExternalIds"] },
  serverId: string,
): Promise<{ checked: number; failed: number }> {
  if (!client.getPersonExternalIds) return { checked: 0, failed: 0 };
  const pending = await prisma.$queryRawUnsafe<Array<{ id: string; key: string }>>(
    `SELECT "id","key" FROM "PersonSource"
      WHERE "mediaServerId" = $1 AND "externalIdsCheckedAt" IS NULL AND "key" LIKE 'jf:%'
      ORDER BY "id" LIMIT $2`,
    serverId, PERSON_EXTERNAL_ID_MAX_PER_RUN,
  );
  let checked = 0;
  let failed = 0;
  // Whether any batch of this run named someone asked for.
  let answered = false;
  let unanswered: Array<{ id: string }> = [];
  for (let i = 0; i < pending.length; i += PERSON_EXTERNAL_ID_BATCH) {
    const batch = pending.slice(i, i + PERSON_EXTERNAL_ID_BATCH);
    const personIdOf = new Map<string, string>();
    for (const row of batch) {
      const personId = jellyfinPersonIdOf(row.key, serverId);
      if (personId) personIdOf.set(row.id, personId);
    }
    let found: Map<string, { tmdbId?: string; imdbId?: string }>;
    try {
      found = await client.getPersonExternalIds!([...personIdOf.values()]);
    } catch (error) {
      failed += batch.length;
      logger.debug("Sync", "A batch of people's external ids could not be read", { error: String(error) });
      // The server is refusing or unreachable: the rest would fail the same way.
      if (failed >= PERSON_EXTERNAL_ID_BATCH * 3 && checked === 0) break;
      continue;
    }
    const namesSomeone = [...personIdOf.values()].some((personId) => found.has(personId));
    if (!namesSomeone && !answered) {
      unanswered.push(...batch);
      if (unanswered.length >= PERSON_EXTERNAL_ID_BATCH * UNANSWERED_BATCHES_BEFORE_GIVING_UP) {
        logger.debug("Sync", "Lookups of people's external ids named none of the people asked for");
        break;
      }
      continue;
    }
    answered = true;
    // The lookup works, so the people an earlier batch did not name have no item.
    await markChecked(unanswered, () => undefined);
    checked += unanswered.length;
    unanswered = [];
    await markChecked(batch, (row) => found.get(personIdOf.get(row.id) ?? ""));
    checked += batch.length;
  }
  failed += unanswered.length;
  if (failed > 0) {
    logger.warn("Sync", `People: the external ids of ${failed} person(s) could not be read; retried next sync`);
  }
  return { checked, failed };
}
