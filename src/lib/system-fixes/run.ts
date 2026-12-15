import { prisma } from "@/lib/db";
import { invalidateMediaCaches } from "@/lib/cache/invalidate";
import { eventBus } from "@/lib/events/event-bus";
import { DIMENSION_TIERS, type DimensionTier } from "@/lib/resolution";
import { restartTracearrBackfill } from "@/lib/media/watch-evidence";
import { enqueueJob, isJobRetrying } from "@/lib/jobs/client";
import { TASK_TRACEARR_BACKFILL, MAIN_QUEUE } from "@/lib/jobs/constants";
import { logger } from "@/lib/logger";
import type { SystemFixId } from "./catalog";

export interface SystemFixResult {
  /** Rows the fix changed; 0 when there was nothing left to fix. */
  changed: number;
}

/**
 * SQL for a "higher tier of the two dimensions wins" classification over the
 * row's stored `videoWidth`/`videoHeight` (NULL read as 0), with `tiers`
 * highest first and "sd" below the last.
 */
function maxTierSql(tiers: readonly DimensionTier[]): string {
  const whens = tiers
    .map(
      (t) =>
        `WHEN COALESCE(mi."videoHeight", 0) >= ${t.minHeight} OR COALESCE(mi."videoWidth", 0) >= ${t.minWidth} THEN '${t.label}'`,
    )
    .join("\n    ");
  return `CASE\n    ${whens}\n    ELSE 'sd'\n  END`;
}

/**
 * Width-first classification used before both dimensions were compared:
 * width when non-zero, else height. Stored by every sync before it.
 */
const WIDTH_FIRST_TIER = `CASE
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

/**
 * The first "higher tier wins" cut-offs, whose height thresholds (900 / 600 /
 * 300) promoted 4:3 content past what Plex labels it: 1280x960 to 1080,
 * 512x384 to 480. A sync on that version and this fix's first version both
 * stored them.
 */
const FIRST_MAX_TIERS: readonly DimensionTier[] = [
  { label: "4k", minHeight: 2000, minWidth: 3000 },
  { label: "1080", minHeight: 900, minWidth: 1600 },
  { label: "720", minHeight: 600, minWidth: 1000 },
  { label: "480", minHeight: 300, minWidth: 600 },
];

/** What `normalizeResolutionFromDimensions` gives the row today. */
const CURRENT_TIER = maxTierSql(DIMENSION_TIERS);

/** The full standard height of the row's current tier (2160 for 4k, 1080, 720, 480; 0 for sd). */
const STANDARD_HEIGHT_OF_CURRENT_TIER = `(CASE ${CURRENT_TIER}
    WHEN '4k' THEN 2160 WHEN '1080' THEN 1080 WHEN '720' THEN 720 WHEN '480' THEN 480 ELSE 0 END)`;

/**
 * Corrects rows stored by a superseded dimension rule: the stored value is
 * exactly what the width-first rule or the first "higher tier wins" rule gives
 * for the row's dimensions, and the current rule gives something else. That
 * catches tall 2160p files stored as 1080 (width-first) and 4:3 files the
 * first version of this fix promoted (1280x960 to 1080). Once a row holds the
 * current rule's value it matches neither, so a second run changes nothing;
 * and the current rule agrees with Plex's own label on the 4:3 content where
 * the first rule did not, so a full sync no longer undoes the fix.
 *
 * A Plex row's value may be Plex's own label, which the next full sync writes
 * back, so on Plex a width-first value is promoted only when the file's height
 * reaches the full standard height of its new tier: 2880x2160 to 4k and
 * 1440x1080 to 1080, as Plex labels them. A height between the cut-off and the
 * standard height (1280x1024, 2560x2048) rests on cut-offs no Plex label has
 * confirmed and would fight the sync if Plex disagreed, so it is left alone.
 * Jellyfin/Emby store the dimension rule itself, so every correction applies.
 */
async function fixResolutionAspectRatio(userId: string): Promise<number> {
  return prisma.$executeRawUnsafe(
    `UPDATE "MediaItem" mi
        SET "resolution" = ${CURRENT_TIER}
       FROM "Library" l
       JOIN "MediaServer" s ON s."id" = l."mediaServerId"
      WHERE mi."libraryId" = l."id"
        AND s."userId" = $1
        AND (COALESCE(mi."videoWidth", 0) <> 0 OR COALESCE(mi."videoHeight", 0) <> 0)
        AND mi."resolution" <> ${CURRENT_TIER}
        AND (
          mi."resolution" = ${maxTierSql(FIRST_MAX_TIERS)}
          OR (
            mi."resolution" = ${WIDTH_FIRST_TIER}
            AND (s."type" <> 'PLEX' OR COALESCE(mi."videoHeight", 0) >= ${STANDARD_HEIGHT_OF_CURRENT_TIER})
          )
        )`,
    userId,
  );
}

/**
 * Restarts the Tracearr archive walk of every mapped server whose walk has
 * finished, so plays an earlier version's matching dropped (a rating key the
 * server no longer has) are read again — what migration
 * `0039_tracearr_reread_history` does once on upgrade. Stored plays are kept
 * (the importer's upsert is non-regressive). A server whose walk is still
 * running is left alone: that walk already reads with the current matching,
 * so a second press changes nothing until it has finished.
 *
 * Starts the first slice at once rather than waiting for the next
 * watch-history sync (which would enqueue it too), and tells Settings the
 * import state moved.
 */
async function rereadTracearrHistory(userId: string): Promise<number> {
  const servers = await prisma.mediaServer.findMany({
    where: { userId, tracearrServerId: { not: null }, tracearrBackfillComplete: true },
    select: { id: true },
  });
  const ids = servers.map((s) => s.id);
  const changed = await restartTracearrBackfill(ids);
  for (const serverId of ids) {
    const jobKey = `tracearr-backfill:${serverId}`;
    if (!(await isJobRetrying(jobKey))) {
      const queued = await enqueueJob(
        TASK_TRACEARR_BACKFILL,
        { serverId },
        { jobKey, queueName: MAIN_QUEUE, maxAttempts: 3 },
      );
      if (!queued) {
        logger.warn("System", `Tracearr re-read for server ${serverId} will start with its next watch-history sync`);
      }
    }
    eventBus.emit({ type: "tracearr:import-progress", userId, meta: { serverId } });
  }
  return changed;
}

interface SystemFixRunner {
  run: (userId: string) => Promise<number>;
  /**
   * The library types whose listings the fix can change (the `sync:completed`
   * scope). Empty for a fix that changes no listing: no cache drop, no event.
   */
  libraryTypes: ReadonlyArray<"MOVIE" | "SERIES" | "MUSIC">;
}

const RUNNERS: Record<SystemFixId, SystemFixRunner> = {
  "resolution-aspect-ratio": { run: fixResolutionAspectRatio, libraryTypes: ["MOVIE", "SERIES"] },
  "tracearr-reread-history": { run: rereadTracearrHistory, libraryTypes: [] },
};

/**
 * Runs one fix. When it changed anything a listing shows, drops the media-derived caches and
 * emits `sync:completed` for the library types it touched, so open pages and
 * every tab's list cache read the corrected rows instead of the ones they hold
 * (as the dedup toggle does).
 */
export async function runSystemFix(id: SystemFixId, userId: string): Promise<SystemFixResult> {
  const runner = RUNNERS[id];
  const changed = await runner.run(userId);
  if (changed > 0 && runner.libraryTypes.length > 0) {
    invalidateMediaCaches();
    eventBus.emit({
      type: "sync:completed",
      userId,
      meta: { systemFix: id, libraryTypes: [...runner.libraryTypes] },
    });
  }
  return { changed };
}
