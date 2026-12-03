import { prisma } from "@/lib/db";
import { invalidateMediaCaches } from "@/lib/cache/invalidate";
import { eventBus } from "@/lib/events/event-bus";
import type { SystemFixId } from "./catalog";

export interface SystemFixResult {
  /** Rows the fix changed; 0 when there was nothing left to fix. */
  changed: number;
}

/**
 * SQL twin of the width-first classification `normalizeResolutionFromDimensions`
 * used before it compared both dimensions: width when non-zero, else height.
 * A row whose stored value equals this was written from its dimensions by
 * that code (never from a Plex label, which it consulted only without
 * dimensions), so it is one the old rule could have demoted.
 */
const LEGACY_DIMENSION_TIER = `CASE
    WHEN COALESCE(mi."videoWidth", 0) <> 0 THEN CASE
      WHEN mi."videoWidth" >= 3000 THEN '4k'
      WHEN mi."videoWidth" >= 1600 THEN '1080'
      WHEN mi."videoWidth" >= 1000 THEN '720'
      WHEN mi."videoWidth" >= 600 THEN '480'
      ELSE 'sd' END
    WHEN COALESCE(mi."videoHeight", 0) <> 0 THEN CASE
      WHEN mi."videoHeight" >= 2000 THEN '4k'
      WHEN mi."videoHeight" >= 900 THEN '1080'
      WHEN mi."videoHeight" >= 600 THEN '720'
      WHEN mi."videoHeight" >= 300 THEN '480'
      ELSE 'sd' END
  END`;

/** SQL twin of the current `normalizeResolutionFromDimensions`: the higher tier of the two dimensions. */
const DIMENSION_TIER = `CASE
    WHEN COALESCE(mi."videoHeight", 0) >= 2000 OR COALESCE(mi."videoWidth", 0) >= 3000 THEN '4k'
    WHEN COALESCE(mi."videoHeight", 0) >= 900 OR COALESCE(mi."videoWidth", 0) >= 1600 THEN '1080'
    WHEN COALESCE(mi."videoHeight", 0) >= 600 OR COALESCE(mi."videoWidth", 0) >= 1000 THEN '720'
    WHEN COALESCE(mi."videoHeight", 0) >= 300 OR COALESCE(mi."videoWidth", 0) >= 600 THEN '480'
    ELSE 'sd'
  END`;

/**
 * Corrects rows the width-only rule stored a tier too low: the stored value is
 * exactly what the old rule gives for the row's dimensions, and the current
 * rule gives something else. After the update the stored value no longer
 * equals the old rule's, so a second run changes nothing.
 */
async function fixResolutionAspectRatio(userId: string): Promise<number> {
  return prisma.$executeRawUnsafe(
    `UPDATE "MediaItem" mi
        SET "resolution" = ${DIMENSION_TIER}
       FROM "Library" l
       JOIN "MediaServer" s ON s."id" = l."mediaServerId"
      WHERE mi."libraryId" = l."id"
        AND s."userId" = $1
        AND (COALESCE(mi."videoWidth", 0) <> 0 OR COALESCE(mi."videoHeight", 0) <> 0)
        AND mi."resolution" = ${LEGACY_DIMENSION_TIER}
        AND mi."resolution" <> ${DIMENSION_TIER}`,
    userId,
  );
}

interface SystemFixRunner {
  run: (userId: string) => Promise<number>;
  /** The library types whose listings the fix can change (the `sync:completed` scope). */
  libraryTypes: ReadonlyArray<"MOVIE" | "SERIES" | "MUSIC">;
}

const RUNNERS: Record<SystemFixId, SystemFixRunner> = {
  "resolution-aspect-ratio": { run: fixResolutionAspectRatio, libraryTypes: ["MOVIE", "SERIES"] },
};

/**
 * Runs one fix. When it changed anything, drops the media-derived caches and
 * emits `sync:completed` for the library types it touched, so open pages and
 * every tab's list cache read the corrected rows instead of the ones they hold
 * (as the dedup toggle does).
 */
export async function runSystemFix(id: SystemFixId, userId: string): Promise<SystemFixResult> {
  const runner = RUNNERS[id];
  const changed = await runner.run(userId);
  if (changed > 0) {
    invalidateMediaCaches();
    eventBus.emit({
      type: "sync:completed",
      userId,
      meta: { systemFix: id, libraryTypes: [...runner.libraryTypes] },
    });
  }
  return { changed };
}
