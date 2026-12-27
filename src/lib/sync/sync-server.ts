import { logAuditChange } from "@/lib/audit/prisma-audit";
import { prisma } from "@/lib/db";
import { decryptRawRow } from "@/lib/secrets/stored-secrets";
import { createMediaServerClient } from "@/lib/media-server/factory";
import { isMediaItemNotFound, type MediaServerClient } from "@/lib/media-server/client";
import { PlexClient } from "@/lib/plex/client";
import { logger, dbLogger } from "@/lib/logger";
import type { MediaInfo, MediaMetadataItem, MediaStream, MediaPart } from "@/lib/media-server/types";
import { isItemForLibraryType, isMediaItem, partitionMediaItems } from "@/lib/media-server/item-types";
import axios from "axios";
import v8 from "v8";
import { randomUUID } from "crypto";
import { invalidateCachedUrls, normalizeCacheUrl } from "@/lib/image-cache/image-cache";
import { computeDedupKey } from "@/lib/dedup/compute-dedup-key";
import { computeSeriesKey } from "@/lib/media/series-key";
import { recomputeCanonical } from "@/lib/dedup/recompute-canonical";
import {
  alignSeriesCastKeys,
  loadSeriesCastVersions,
  pruneOrphanPeople,
  pruneSeriesCast,
  seriesKeyOfShow,
  writeItemCredits,
  writeSeriesCast,
  type PeopleServer,
  type ShowCastInput,
} from "@/lib/people/credits";
import { recomputePersonLinks } from "@/lib/people/person-links";
import { fillPersonExternalIds } from "@/lib/people/external-ids";
import { withDeadlockRetry } from "@/lib/db-retry";
import { invalidateMediaCaches } from "@/lib/cache/invalidate";
import { sanitizeErrorDetail } from "@/lib/api/sanitize";
import { resolveMediaResolution } from "@/lib/resolution";
import { eventBus } from "@/lib/events/event-bus";
import { emitSyncProgress, clearSyncProgressThrottle } from "./sync-progress";
import { watchForCancel } from "./cancel-watch";
import { acquireSyncSlot, releaseSyncSlot } from "@/lib/sync/sync-semaphore";
import { beginSyncRun, endSyncRun } from "@/lib/sync/live-sync-runs";
import { syncWatchHistory } from "@/lib/sync/sync-watch-history";
import { loadLibraryWatchCountsFromHistory, reconcileWatchStateFromHistory } from "@/lib/sync/watch-reconcile";
import { mbidFromGuids, withArtistMbid } from "@/lib/media/musicbrainz";
import { writeArtistMbids } from "@/lib/sync/artist-mbid";
import { editionOf, mediaVersions } from "@/lib/media/versions";
import { fillVersionCounts, versionsChanged, writeItemVersions, type ItemVersionRow } from "@/lib/sync/item-versions";
import { extractExternalRatings } from "@/lib/media/external-ratings";
import { mapWithConcurrency, settleWithConcurrency } from "@/lib/concurrency";
import { syncCompletedMeta, type SyncLibraryType } from "@/lib/sync/sync-completed-meta";
import {
  ADDED_AT_RESTORE_TOLERANCE_MS,
  loadAddedAtSettings,
  newRestoreState,
  recordAddedAt,
  reconcileListedAddedAt,
  refreshLibraryAddedAt,
  resolvePreservedAddedAt,
  restoreServerAddedAt,
  transferAddedAtFromRemoved,
  type AddedAtCorrection,
} from "@/lib/sync/original-added-at";

// --- Filename-based detection using Trash-Guides naming conventions ---
// These regex patterns are derived from Trash-Guides custom format definitions:
// https://trash-guides.info/Radarr/Radarr-collection-of-custom-formats/
// https://trash-guides.info/Sonarr/sonarr-collection-of-custom-formats/

// Dynamic range patterns (order matters — check most specific first)
const DV_PATTERN = /\b(dv|dovi|dolby[. ]?vision)\b/i;
// No trailing \b after "+": "+" is not a word character, so a boundary there
// would never match "HDR10+" before "." or "]" and the tag read as plain HDR10.
const HDR10_PLUS_PATTERN = /\b(hdr10(?:p(?:lus)?\b|[. ]?\+))/i;
const HDR10_PATTERN = /\b(hdr[. ]?10)\b/i;
const HLG_PATTERN = /\bhlg\b/i;
const PQ_PATTERN = /\b(pq|smpte[. ]?2084)\b/i;
const HDR_GENERIC_PATTERN = /\bhdr\b/i;

export function detectDynamicRangeFromFilename(filePath: string | null): string {
  if (!filePath) return "SDR";

  const filename = filePath.split("/").pop() ?? filePath;

  const hasDV = DV_PATTERN.test(filename);
  const hasHDR10Plus = HDR10_PLUS_PATTERN.test(filename);
  const hasHDR10 = HDR10_PATTERN.test(filename) && !hasHDR10Plus;
  const hasHLG = HLG_PATTERN.test(filename);

  // DV combinations (most specific first)
  if (hasDV && hasHDR10Plus) return "Dolby Vision";
  if (hasDV && hasHDR10) return "Dolby Vision";
  if (hasDV && hasHLG) return "Dolby Vision";
  if (hasDV) return "Dolby Vision";

  // Standalone HDR formats
  if (hasHDR10Plus) return "HDR10+";
  if (hasHDR10) return "HDR10";
  if (hasHLG) return "HLG";
  if (PQ_PATTERN.test(filename)) return "HDR10";
  if (HDR_GENERIC_PATTERN.test(filename)) return "HDR";

  return "SDR";
}

// Audio profile patterns (order matters — check most specific first)
const TRUEHD_ATMOS_PATTERN = /\b(true[. ]?hd[. ]?atmos|atmos[. ]?true[. ]?hd)\b/i;
const DDP_ATMOS_PATTERN = /\b(dd[p+]|e[- ]?ac[- ]?3|eac3)\b.*\batmos\b|\batmos\b.*\b(dd[p+]|e[- ]?ac[- ]?3|eac3)\b/i;
const ATMOS_PATTERN = /\batmos\b/i;
const DTSX_PATTERN = /\b(dts[- .:]+x(?!\d))\b/i;
const DTS_HD_MA_PATTERN = /\b(dts[- .]?hd[. ]?ma)\b/i;
const TRUEHD_PATTERN = /\b(true[. ]?hd)\b/i;

export function detectAudioProfileFromFilename(filePath: string | null): string | null {
  if (!filePath) return null;

  const filename = filePath.split("/").pop() ?? filePath;

  // TrueHD Atmos (most specific combo first)
  if (TRUEHD_ATMOS_PATTERN.test(filename)) return "Dolby Atmos";

  if (DTSX_PATTERN.test(filename)) return "DTS:X";

  // DD+ Atmos (streaming Atmos)
  if (DDP_ATMOS_PATTERN.test(filename)) return "Dolby Atmos";

  // Generic Atmos (without TrueHD qualifier — still Atmos)
  if (ATMOS_PATTERN.test(filename)) return "Dolby Atmos";

  // TrueHD (without Atmos)
  if (TRUEHD_PATTERN.test(filename)) return "Dolby TrueHD";

  if (DTS_HD_MA_PATTERN.test(filename)) return "DTS-HD MA";

  return null;
}

// --- Stream-metadata-based detection (preferred over filename) ---

/**
 * Detect dynamic range from Plex video stream metadata first,
 * falling back to filename regex when stream data is absent.
 */
export function detectDynamicRange(
  videoStream: MediaStream | undefined,
  filePath: string | null,
): string {
  if (videoStream) {
    const rangeType = videoStream.videoRangeType;
    if (rangeType) {
      const upper = rangeType.toUpperCase();
      // Dolby Vision variants: "DOVI", "DOVIWithHDR10", "DOVIWithSMPTE2020", etc.
      if (upper.includes("DOVI") || upper.includes("DV")) return "Dolby Vision";
      if (upper.includes("HDR10+") || upper.includes("HDR10PLUS") || upper.includes("HDR10P")) return "HDR10+";
      if (upper === "HDR10") return "HDR10";
      if (upper === "HLG") return "HLG";
      if (upper === "PQ") return "HDR10";
      if (upper === "SDR") return "SDR";
      // Catch-all for any other HDR type
      if (upper.includes("HDR")) return "HDR";
    }
    // DOVI flags as secondary signal
    if (videoStream.DOVIPresent) return "Dolby Vision";
    // HDR10+ flag as secondary signal (Jellyfin-specific)
    if (videoStream.HDR10PlusPresent) return "HDR10+";
  }

  return detectDynamicRangeFromFilename(filePath);
}

/**
 * Detect audio profile from Plex audio stream / part metadata first,
 * falling back to filename regex when stream data is absent.
 */
export function detectAudioProfile(
  audioStream: MediaStream | undefined,
  part: MediaPart | undefined,
  filePath: string | null,
): string | null {
  // Check spatial audio format (Jellyfin-specific, highest confidence)
  if (audioStream?.audioSpatialFormat) {
    if (audioStream.audioSpatialFormat === "DolbyAtmos") return "Dolby Atmos";
    if (audioStream.audioSpatialFormat === "DTSX") return "DTS:X";
  }

  const displayText = audioStream?.extendedDisplayTitle ?? audioStream?.displayTitle ?? "";
  if (displayText) {
    const upper = displayText.toUpperCase();
    // Order matters — check most specific first
    if (upper.includes("ATMOS")) return "Dolby Atmos";
    if (upper.includes("DTS:X") || upper.includes("DTS-X")) return "DTS:X";
    if (upper.includes("DTS-HD MA") || upper.includes("DTS-HD MASTER")) return "DTS-HD MA";
    if (upper.includes("TRUEHD")) return "Dolby TrueHD";
  }

  // Check audio stream profile field (e.g., "dts", "truehd")
  if (audioStream?.profile) {
    const profile = audioStream.profile.toLowerCase();
    if (profile === "truehd") return "Dolby TrueHD";
  }

  // Check part-level audioProfile (e.g., "ma" for DTS-HD MA)
  if (part?.audioProfile) {
    const partProfile = part.audioProfile.toLowerCase();
    if (partProfile === "ma") return "DTS-HD MA";
  }

  return detectAudioProfileFromFilename(filePath);
}

// Chunk size for batched DB transactions
const UPSERT_BATCH_SIZE = 50;
const PAGE_SIZE = 500;
const ENRICHMENT_CONCURRENCY = 10;

/**
 * Enrich a single batch of items by fetching detailed per-item metadata.
 * Mutates the batch array in-place to avoid holding two large copies.
 * At most `ENRICHMENT_CONCURRENCY` requests are in flight, as a pool: a slot
 * that finishes takes the next item rather than waiting for the slowest
 * request of a fixed wave of ten.
 * Leaves the original bulk listing item in place if a per-item fetch fails, and
 * returns the rating keys of those items: the caller must not let a bulk item
 * pass for an enriched one (see the call site).
 */
async function enrichBatch(
  client: MediaServerClient,
  batch: MediaMetadataItem[],
): Promise<Set<string>> {
  const failed = new Set<string>();
  const results = await settleWithConcurrency(batch, ENRICHMENT_CONCURRENCY, (item) =>
    client.getItemMetadata(item.ratingKey),
  );
  for (let j = 0; j < results.length; j++) {
    const settled = results[j];
    // A falsy resolved value would overwrite a perfectly good bulk-listing row
    // with `undefined`, which `buildItemData` then dereferences — aborting the
    // whole library sync mid-page. `getItemMetadata` is contracted to throw
    // rather than resolve nothing, but this batch is only as safe as the
    // weakest client implementation, so don't rely on it.
    const value = settled.status === "fulfilled" ? settled.value : undefined;
    if (value) batch[j] = value;
    else failed.add(batch[j].ratingKey);
  }
  return failed;
}

/**
 * Log V8 heap statistics and, by default, force garbage collection.
 * When --expose-gc is enabled, calls global.gc() to reclaim memory from the
 * previous page's metadata objects instead of letting V8 defer collection.
 *
 * `collect: false` only logs. A forced collection is a full, stop-the-world
 * mark-compact, so it belongs at the boundaries where a large set of objects
 * has just been released (between pages and libraries) — not every ~250
 * items, which would pay one per five upsert batches for a log line.
 */
function logHeapAndCollect(label: string, { collect = true }: { collect?: boolean } = {}): { usedMB: number; rss: number } {
  const gcAvailable = typeof globalThis.gc === "function";
  if (gcAvailable && collect) {
    globalThis.gc!();
  }
  const heap = v8.getHeapStatistics();
  const rss = process.memoryUsage().rss;
  const toMB = (b: number) => (b / 1024 / 1024).toFixed(1);
  const limitMB = heap.heap_size_limit / 1024 / 1024;
  const usedMB = heap.used_heap_size / 1024 / 1024;
  const pct = ((usedMB / limitMB) * 100).toFixed(0);
  logger.debug(
    "Sync",
    `[Memory] ${label}: heap ${toMB(heap.used_heap_size)}/${toMB(heap.heap_size_limit)} MB (${pct}%), ` +
    `RSS ${toMB(rss)} MB, external ${toMB(heap.external_memory)}` +
    (gcAvailable ? "" : " [gc unavailable]"),
  );
  return { usedMB, rss };
}

function formatDuration(ms: number): string {
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const rs = Math.round(s % 60);
  return `${m}m${rs > 0 ? ` ${rs}s` : ""}`;
}

// ─── Raw SQL batch upsert ─────────────────────────────────────────────────────
// A single INSERT ... ON CONFLICT query per batch rather than N individual
// `prisma.mediaItem.upsert()` calls, whose Prisma internal state accumulates
// page after page of a large sync and is never garbage-collected.

const MEDIA_ITEM_COLUMNS = [
  "id", "libraryId", "ratingKey", "parentRatingKey", "grandparentRatingKey", "type",
  "title", "year", "summary", "thumbUrl", "artUrl",
  "parentThumbUrl", "parentSummary", "seasonThumbUrl", "parentTitle", "albumTitle",
  "seasonNumber", "episodeNumber",
  "contentRating", "rating", "audienceRating", "userRating",
  "studio", "tagline", "originalTitle", "originallyAvailableAt", "viewOffset",
  "genres", "directors", "writers", "roles", "countries",
  "resolution", "videoWidth", "videoHeight", "videoCodec", "videoProfile",
  "videoFrameRate", "videoBitDepth", "videoBitrate",
  "videoColorPrimaries", "videoColorRange", "videoChromaSubsampling",
  "aspectRatio", "scanType",
  "audioCodec", "audioChannels", "audioProfile", "audioBitrate", "audioSamplingRate",
  "container", "dynamicRange", "optimizedForStreaming",
  "fileSize", "filePath", "duration",
  "edition", "versionCount", "totalFileSize",
  "playCount", "lastPlayedAt", "addedAt", "serverUpdatedAt",
  "dedupKey", "seriesKey", "isWatchlisted",
  "titleSort", "ratingCount", "ratingImage", "audienceRatingImage",
  "absoluteIndex", "chapterSource", "labels", "videoRangeType",
  "imdbRating", "tmdbRating", "rtCriticRating", "rtAudienceRating",
  "createdAt", "updatedAt",
] as const;

const COLS_PER_ROW = MEDIA_ITEM_COLUMNS.length;

// Columns needing an explicit SQL type cast on their placeholder. Keyed by
// column NAME (not positional index) so inserting a column into
// MEDIA_ITEM_COLUMNS can't silently shift a cast onto the wrong parameter.
const COLUMN_CASTS: Record<string, string> = {
  type: '::"LibraryType"',
  genres: "::jsonb",
  directors: "::jsonb",
  writers: "::jsonb",
  roles: "::jsonb",
  countries: "::jsonb",
  fileSize: "::bigint",
  totalFileSize: "::bigint",
  labels: "::jsonb",
};

// JSON columns use COALESCE on update to preserve existing values when the
// incoming data has no value (matches Prisma's undefined-means-skip behavior).
const COALESCE_ON_UPDATE = new Set(["genres", "directors", "writers", "roles", "countries"]);

const SKIP_ON_UPDATE = new Set(["id", "libraryId", "ratingKey", "type", "createdAt"]);

// Play state is written NON-REGRESSIVELY: an item can never come back from a
// sync looking less watched than it already was.
//
// `buildItemData` maxes the fetched metadata against the stored watch history,
// but both inputs can legitimately read zero for an item somebody else
// watched: Plex metadata carries only the admin token's own `viewCount`
// (Jellyfin/Emby's `UserData` the admin user's), and the stored-history counts
// (`loadLibraryWatchCountsFromHistory`, `loadWatchCountsFromHistory`) are
// empty while `WatchHistory` is. A plain `= EXCLUDED` would then write
// `playCount = 0, lastPlayedAt = null` over a real, higher stored value.
//
// That state is reachable: changing a server's watch-history source WIPES its
// `WatchHistory` (see the `/api/servers/[id]` PUT), and the Tracearr re-import
// that refills it runs newest-first over hours. A full or incremental sync
// landing in that window would zero both columns for every item only another
// household member had watched — and unlike `watchedByUser`, these two feed
// `playCount = 0` and "not played in N months" DELETE rules that the
// evaluability guard does not gate. The trailing
// `reconcileWatchStateFromHistory` cannot undo it either: it is monotonic
// GREATEST over a table that is, at that moment, empty.
//
// GREATEST ignores NULLs in Postgres, so a null `lastPlayedAt` on either side
// yields the other. Same rule as `watch-reconcile.ts`.
const GREATEST_ON_UPDATE = new Set(["playCount", "lastPlayedAt"]);

// Plex's per-provider ratings. Only a Plex item carries them; a Jellyfin/Emby
// row holds the scores of its Plex copy (same dedupKey), which
// `recomputeCanonical` writes after every sync. A Jellyfin/Emby upsert leaves
// them alone (`keepProviderRatings`) so they never read empty between the
// write and that recompute.
const PROVIDER_RATING_COLUMNS = new Set(["imdbRating", "tmdbRating", "rtCriticRating", "rtAudienceRating"]);

const ADDED_AT_COLUMN_INDEX = MEDIA_ITEM_COLUMNS.indexOf("addedAt");
const DEDUP_KEY_COLUMN_INDEX = MEDIA_ITEM_COLUMNS.indexOf("dedupKey");

function buildUpsertSql(rowCount: number, keepProviderRatings = false): string {
  const cols = MEDIA_ITEM_COLUMNS.map((c) => `"${c}"`).join(",");
  const rows: string[] = [];
  for (let r = 0; r < rowCount; r++) {
    const ps: string[] = [];
    for (let c = 0; c < COLS_PER_ROW; c++) {
      ps.push(`$${r * COLS_PER_ROW + c + 1}${COLUMN_CASTS[MEDIA_ITEM_COLUMNS[c]] ?? ""}`);
    }
    rows.push(`(${ps.join(",")})`);
  }
  const sets = MEDIA_ITEM_COLUMNS
    .filter((c) => !SKIP_ON_UPDATE.has(c))
    .filter((c) => !(keepProviderRatings && PROVIDER_RATING_COLUMNS.has(c)))
    .map((c) =>
      COALESCE_ON_UPDATE.has(c)
        ? `"${c}"=COALESCE(EXCLUDED."${c}","MediaItem"."${c}")`
        : GREATEST_ON_UPDATE.has(c)
          ? `"${c}"=GREATEST(EXCLUDED."${c}","MediaItem"."${c}")`
          : `"${c}"=EXCLUDED."${c}"`
    );
  return (
    `INSERT INTO "MediaItem" (${cols}) VALUES ${rows.join(",")} ` +
    `ON CONFLICT ("libraryId","ratingKey") DO UPDATE SET ${sets.join(",")} ` +
    `RETURNING "id","ratingKey","dedupKey","addedAt"`
  );
}

function buildRowParams(
  item: MediaMetadataItem,
  libraryId: string,
  libraryType: "MOVIE" | "SERIES" | "MUSIC",
  watchCounts: Map<string, { count: number; lastWatchedAt: number }>,
  showGenreMap: Map<string, string[]> | undefined,
  showGuidsMap: Map<string, Array<{ id: string }>> | undefined,
  now: Date,
  watchlistGuids?: Set<string>,
  showSummaryMap?: Map<string, string>,
): unknown[] {
  const d = buildItemData(item, libraryType, watchCounts, showGenreMap, showSummaryMap);

  // Parse external IDs from Guid for dedupKey computation.
  // For series episodes, prefer show-level Guids (series-level TVDB/TMDB)
  // since Arr and Seerr correlation needs series-level IDs.
  // Fall back to episode-level Guids only when show-level aren't available.
  let guids = item.Guid;
  if (showGuidsMap) {
    const showGuids = showGuidsMap.get(item.grandparentRatingKey ?? "");
    if (showGuids && showGuids.length > 0) {
      guids = showGuids;
    }
  }
  const externalIds: { source: string; id: string }[] = [];
  if (guids) {
    for (const guid of guids) {
      const match = guid.id.match(/^(\w+):\/\/(.+)$/);
      if (match) externalIds.push({ source: match[1].toUpperCase(), id: match[2] });
    }
  }

  const dedupKey = computeDedupKey(libraryType, d.title, {
    year: d.year,
    parentTitle: d.parentTitle,
    albumTitle: d.albumTitle,
    seasonNumber: d.seasonNumber,
    episodeNumber: d.episodeNumber,
    externalIds,
  });

  // Series identity — SERIES episodes only. It must key on SHOW-level ids, so it
  // resolves Guids the SAME way the external-id persistence loop (and migration
  // 0015) does: show-level Guids when available, else NONE (→ title fallback) —
  // never the episode's own Guid. The `externalIds` above deliberately keeps the
  // episode-level Guid for an unmatched show (correct for dedupKey), but an
  // episode-level id is per-episode and would fragment the show into one
  // "series" per episode and disagree with the persisted/backfilled key.
  let seriesKey: string | null = null;
  if (libraryType === "SERIES") {
    let showLevelGuids = item.Guid;
    if (showGuidsMap) {
      const showGuids = showGuidsMap.get(item.grandparentRatingKey ?? "");
      if (showGuids && showGuids.length > 0) {
        showLevelGuids = showGuids;
      } else if (item.grandparentRatingKey) {
        showLevelGuids = undefined;
      }
    }
    const seriesExternalIds: { source: string; id: string }[] = [];
    if (showLevelGuids) {
      for (const guid of showLevelGuids) {
        const match = guid.id.match(/^(\w+):\/\/(.+)$/);
        if (match) seriesExternalIds.push({ source: match[1].toUpperCase(), id: match[2] });
      }
    }
    seriesKey = computeSeriesKey({ parentTitle: d.parentTitle, externalIds: seriesExternalIds });
  }

  // Determine watchlist status: Jellyfin/Emby set d.isWatchlisted directly;
  // for Plex, cross-reference the item's external GUIDs with the watchlist set
  let isWatchlisted = d.isWatchlisted;
  if (watchlistGuids && !isWatchlisted && externalIds.length > 0) {
    for (const ext of externalIds) {
      const guidStr = `${ext.source.toLowerCase()}://${ext.id}`;
      if (watchlistGuids.has(guidStr)) {
        isWatchlisted = true;
        break;
      }
    }
  }

  return [
    randomUUID(),
    libraryId,
    item.ratingKey,
    item.parentRatingKey ?? null,
    item.grandparentRatingKey ?? null,
    libraryType,
    d.title,
    d.year ?? null,
    d.summary ?? null,
    d.thumbUrl ?? null,
    d.artUrl ?? null,
    d.parentThumbUrl ?? null,
    d.parentSummary ?? null,
    d.seasonThumbUrl ?? null,
    d.parentTitle ?? null,
    d.albumTitle ?? null,
    d.seasonNumber ?? null,
    d.episodeNumber ?? null,
    d.contentRating ?? null,
    d.rating ?? null,
    d.audienceRating ?? null,
    d.userRating ?? null,
    d.studio ?? null,
    d.tagline ?? null,
    d.originalTitle ?? null,
    d.originallyAvailableAt ?? null,
    d.viewOffset ?? null,
    d.genres ? JSON.stringify(d.genres) : null,
    d.directors ? JSON.stringify(d.directors) : null,
    d.writers ? JSON.stringify(d.writers) : null,
    d.roles ? JSON.stringify(d.roles) : null,
    d.countries ? JSON.stringify(d.countries) : null,
    d.resolution ?? null,
    d.videoWidth ?? null,
    d.videoHeight ?? null,
    d.videoCodec ?? null,
    d.videoProfile ?? null,
    d.videoFrameRate ?? null,
    d.videoBitDepth ?? null,
    d.videoBitrate ?? null,
    d.videoColorPrimaries ?? null,
    d.videoColorRange ?? null,
    d.videoChromaSubsampling ?? null,
    d.aspectRatio ?? null,
    d.scanType ?? null,
    d.audioCodec ?? null,
    d.audioChannels ?? null,
    d.audioProfile ?? null,
    d.audioBitrate ?? null,
    d.audioSamplingRate ?? null,
    d.container ?? null,
    d.dynamicRange ?? null,
    d.optimizedForStreaming ?? null,
    d.fileSize != null ? d.fileSize.toString() : null,
    d.filePath ?? null,
    d.duration ?? null,
    d.edition,
    d.versionCount,
    d.totalFileSize != null ? d.totalFileSize.toString() : null,
    d.playCount,
    d.lastPlayedAt ?? null,
    d.addedAt ?? null,
    item.updatedAt ? new Date(item.updatedAt * 1000) : null,
    dedupKey,
    seriesKey,
    isWatchlisted,
    d.titleSort ?? d.title,
    d.ratingCount ?? null,
    d.ratingImage ?? null,
    d.audienceRatingImage ?? null,
    d.absoluteIndex ?? null,
    d.chapterSource ?? null,
    d.labels ? JSON.stringify(d.labels) : null,
    d.videoRangeType ?? null,
    d.imdbRating,
    d.tmdbRating,
    d.rtCriticRating,
    d.rtAudienceRating,
    now,
    now,
  ];
}

/**
 * Process a single batch of items: upsert to DB, sync external IDs, subtitles,
 * and invalidate changed artwork cache entries.
 *
 * Isolated as a separate function so ALL local variables (Prisma results, Maps,
 * intermediate arrays) are definitively out of scope when it returns, making them
 * immediately eligible for garbage collection.
 *
 * Returns the `dedupKey` of every row it wrote, so a caller that recomputes
 * canonical copies for just the groups it touched (the incremental sync) knows
 * which groups those are.
 */
export async function processBatch(
  items: MediaMetadataItem[],
  libraryId: string,
  libraryType: "MOVIE" | "SERIES" | "MUSIC",
  watchCounts: Map<string, { count: number; lastWatchedAt: number }>,
  existingThumbUrls: Map<string, { ratingKey: string; thumbUrl: string | null; parentThumbUrl: string | null; seasonThumbUrl: string | null }>,
  showGenreMap?: Map<string, string[]>,
  showGuidsMap?: Map<string, Array<{ id: string }>>,
  watchlistGuids?: Set<string>,
  showSummaryMap?: Map<string, string>,
  options: {
    /** The server is not Plex: keep the stored per-provider ratings (`PROVIDER_RATING_COLUMNS`). */
    keepProviderRatings?: boolean;
    /** `AppSettings.preserveOriginalAddedAt`: keep the earliest date added (`original-added-at.ts`). */
    preserveAddedAt?: boolean;
    /**
     * The server the items come from: their cast and crew are written as
     * credits (`writeItemCredits`). Left out, no credit is touched.
     */
    people?: PeopleServer;
  } = {},
): Promise<{ dedupKeys: string[]; addedAtCorrections: AddedAtCorrection[]; personSourceIds: string[] }> {
  if (items.length === 0) return { dedupKeys: [], addedAtCorrections: [], personSourceIds: [] };

  // Raw SQL upsert — a single INSERT ON CONFLICT query for the batch, without
  // the per-operation internal state N individual Prisma upserts retain.
  const now = new Date();
  const params: unknown[] = [];
  for (const item of items) {
    params.push(...buildRowParams(item, libraryId, libraryType, watchCounts, showGenreMap, showGuidsMap, now, watchlistGuids, showSummaryMap));
  }
  if (options.preserveAddedAt) {
    // The stored date of the same rating key is folded in here, not with
    // LEAST in the upsert: a copy deleted on purpose must not keep its date.
    const rowDates = items.map((item, r) => ({
      ratingKey: item.ratingKey,
      dedupKey: params[r * COLS_PER_ROW + DEDUP_KEY_COLUMN_INDEX] as string | null,
      addedAt: params[r * COLS_PER_ROW + ADDED_AT_COLUMN_INDEX] as Date | null,
    }));
    const preserved = await resolvePreservedAddedAt(libraryId, rowDates, now);
    preserved.forEach((addedAt, r) => {
      params[r * COLS_PER_ROW + ADDED_AT_COLUMN_INDEX] = addedAt;
    });
  }
  const upsertResults = await withDeadlockRetry("processBatch upsert", () =>
    prisma.$queryRawUnsafe<{ id: string; ratingKey: string; dedupKey: string | null; addedAt: Date | null }[]>(
      buildUpsertSql(items.length, options.keepProviderRatings), ...params
    ),
  );
  const ratingKeyToId = new Map(upsertResults.map((r) => [r.ratingKey, r.id]));

  // The server reports a later date added than the one now stored: a reset
  // the caller may write back (`restoreServerAddedAt`).
  const addedAtCorrections: AddedAtCorrection[] = [];
  if (options.preserveAddedAt) {
    await recordAddedAt(libraryId, upsertResults, now);
    const storedByKey = new Map(upsertResults.map((r) => [r.ratingKey, r.addedAt]));
    for (const item of items) {
      const stored = storedByKey.get(item.ratingKey);
      if (!stored || !item.addedAt) continue;
      const storedAt = new Date(stored);
      if (item.addedAt * 1000 - storedAt.getTime() > ADDED_AT_RESTORE_TOLERANCE_MS) {
        addedAtCorrections.push({ ratingKey: item.ratingKey, addedAt: storedAt });
      }
    }
  }

  // Invalidate image cache for items with changed artwork URLs.
  // Normalize URLs before comparing to ignore Plex timestamp-only changes
  // (e.g. /library/metadata/123/thumb/OLD vs /library/metadata/123/thumb/NEW).
  // One call for the whole batch: episodes share their season's and show's
  // artwork, so a re-titled season names the same file once per episode.
  const changedUrls: string[] = [];
  for (const item of items) {
    const old = existingThumbUrls.get(item.ratingKey);
    if (!old) continue;
    if (normalizeCacheUrl(old.thumbUrl ?? "") !== normalizeCacheUrl(item.thumb ?? "") && old.thumbUrl) changedUrls.push(old.thumbUrl);
    if (normalizeCacheUrl(old.parentThumbUrl ?? "") !== normalizeCacheUrl(item.grandparentThumb ?? "") && old.parentThumbUrl) changedUrls.push(old.parentThumbUrl);
    if (normalizeCacheUrl(old.seasonThumbUrl ?? "") !== normalizeCacheUrl(item.parentThumb ?? "") && old.seasonThumbUrl) changedUrls.push(old.seasonThumbUrl);
  }
  if (changedUrls.length > 0) {
    await invalidateCachedUrls(libraryId, changedUrls);
  }

  // Collect external IDs and streams from the batch
  const externalIdRows: unknown[][] = [];
  const streamRows: unknown[][] = [];
  const mediaItemIdsWithExternalIds = new Set<string>();
  // Series episodes for which we deliberately persist NO external IDs (see
  // below) — their stale rows must still be cleared so a previously-stored
  // wrong (episode-level) id doesn't linger.
  const mediaItemIdsToClearExternalIds = new Set<string>();
  const mediaItemIdsWithStreams = new Set<string>();

  for (const item of items) {
    const mediaItemId = ratingKeyToId.get(item.ratingKey);
    if (!mediaItemId) continue;

    // For series episodes, persist ONLY show-level Guids (series-level
    // TVDB/TMDB/IMDB) — Arr/Seerr correlation needs the SERIES id, and an
    // episode's own Guid is an EPISODE-level id (e.g. tvdb://<episodeId>). If we
    // have no show-level Guids for an episode (unmatched / manually-added show),
    // record the series id as ABSENT rather than falling back to the episode id,
    // which would make getSeriesByTvdbId resolve the wrong series (or nothing)
    // for a delete. Show/season records and movies/music (no grandparent) keep
    // their own Guids. (dedupKey still uses episode-level Guids — see buildRowParams.)
    let guids = item.Guid;
    if (showGuidsMap) {
      const showGuids = showGuidsMap.get(item.grandparentRatingKey ?? "");
      if (showGuids && showGuids.length > 0) {
        guids = showGuids;
      } else if (item.grandparentRatingKey) {
        guids = undefined;
      }
    }
    if (guids && guids.length > 0) {
      const seen = new Set<string>();
      for (const guid of guids) {
        const match = guid.id.match(/^(\w+):\/\/(.+)$/);
        if (!match) continue;
        const source = match[1].toUpperCase();
        const dedupKey = `${mediaItemId}:${source}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        mediaItemIdsWithExternalIds.add(mediaItemId);
        externalIdRows.push([randomUUID(), mediaItemId, source, match[2], now]);
      }
    } else if (showGuidsMap && item.grandparentRatingKey) {
      // Episode with no resolvable series-level id — clear any stale id.
      mediaItemIdsToClearExternalIds.add(mediaItemId);
    }

    const part = mediaVersions(item.Media)[0]?.Part?.[0];
    const allStreams = (part?.Stream || []).filter(
      (s) => s.streamType === 1 || s.streamType === 2 || s.streamType === 3
    );
    if (allStreams.length > 0) {
      mediaItemIdsWithStreams.add(mediaItemId);
      for (const s of allStreams) {
        streamRows.push([
          randomUUID(),
          mediaItemId,
          s.streamType,
          s.index ?? null,
          s.codec ?? null,
          s.profile ?? null,
          s.bitrate ?? null,
          s.default ?? false,
          s.displayTitle ?? null,
          s.extendedDisplayTitle ?? null,
          s.language ?? null,
          s.languageCode ?? null,
          s.width ?? null,
          s.height ?? null,
          s.frameRate ?? null,
          s.scanType ?? null,
          s.colorPrimaries ?? null,
          s.colorRange ?? null,
          s.chromaSubsampling ?? null,
          s.bitDepth ?? null,
          s.videoRangeType ?? null,
          s.channels ?? null,
          s.samplingRate ?? null,
          s.audioChannelLayout ?? null,
          s.forced ?? null,
          now,
        ]);
      }
    }
  }

  // Raw SQL for external IDs — delete old + bulk insert to avoid Prisma state.
  // The delete also covers episodes that should now have NO external IDs, so a
  // previously-stored wrong (episode-level) series id is cleared on resync.
  const deleteIds = [...new Set([...mediaItemIdsWithExternalIds, ...mediaItemIdsToClearExternalIds])];
  if (deleteIds.length > 0) {
    await prisma.$queryRawUnsafe(
      `DELETE FROM "MediaItemExternalId" WHERE "mediaItemId" IN (${deleteIds.map((_, i) => `$${i + 1}`).join(",")})`,
      ...deleteIds,
    );
  }
  if (externalIdRows.length > 0) {
    const extIdParams: unknown[] = [];
    const extIdValueSets: string[] = [];
    for (let r = 0; r < externalIdRows.length; r++) {
      const base = r * 5;
      extIdValueSets.push(`($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5})`);
      extIdParams.push(...externalIdRows[r]);
    }
    await prisma.$queryRawUnsafe(
      `INSERT INTO "MediaItemExternalId" ("id","mediaItemId","source","externalId","createdAt") VALUES ${extIdValueSets.join(",")} ON CONFLICT ("mediaItemId","source") DO UPDATE SET "externalId"=EXCLUDED."externalId"`,
      ...extIdParams,
    );
  }

  // Raw SQL for streams — delete old + bulk insert to avoid Prisma state
  if (streamRows.length > 0) {
    const deleteIds = [...mediaItemIdsWithStreams];
    await prisma.$queryRawUnsafe(
      `DELETE FROM "MediaStream" WHERE "mediaItemId" IN (${deleteIds.map((_, i) => `$${i + 1}`).join(",")})`,
      ...deleteIds,
    );

    const streamParams: unknown[] = [];
    const streamValueSets: string[] = [];
    const STREAM_COLS = 26;
    for (let r = 0; r < streamRows.length; r++) {
      const base = r * STREAM_COLS;
      const placeholders: string[] = [];
      for (let c = 0; c < STREAM_COLS; c++) {
        placeholders.push(`$${base + c + 1}`);
      }
      streamValueSets.push(`(${placeholders.join(",")})`);
      streamParams.push(...streamRows[r]);
    }
    await prisma.$queryRawUnsafe(
      `INSERT INTO "MediaStream" ("id","mediaItemId","streamType","index","codec","profile","bitrate","isDefault","displayTitle","extendedDisplayTitle","language","languageCode","width","height","frameRate","scanType","colorPrimaries","colorRange","chromaSubsampling","bitDepth","videoRangeType","channels","samplingRate","audioChannelLayout","forced","createdAt") VALUES ${streamValueSets.join(",")}`,
      ...streamParams,
    );
  }

  await writeItemVersions(
    items.flatMap((item) => {
      const mediaItemId = ratingKeyToId.get(item.ratingKey);
      return mediaItemId ? [{ mediaItemId, versions: versionRowsOf(item, libraryType) }] : [];
    }),
    now,
  );

  // Cast and crew, for movies and episodes. After the rows above, so a credit
  // never names an item that is not stored.
  let personSourceIds: string[] = [];
  if (options.people && libraryType !== "MUSIC") {
    const entries: Array<{ mediaItemId: string; item: MediaMetadataItem }> = [];
    for (const item of items) {
      const mediaItemId = ratingKeyToId.get(item.ratingKey);
      if (mediaItemId) entries.push({ mediaItemId, item });
    }
    try {
      personSourceIds = await writeItemCredits(options.people, entries, now);
    } catch (creditError) {
      // The media rows above are stored; their credits are not. Marking them
      // unread (`creditsSyncedAt`) has the next sync write them, changed on
      // the server or not, and criteria on cast and crew wait meanwhile.
      // Cast and crew never fail a sync.
      logger.error("Sync", `Writing the cast and crew of ${entries.length} item(s) failed; retried next sync`, {
        error: String(creditError),
      });
      await prisma
        .$executeRawUnsafe(
          `UPDATE "MediaItem" SET "creditsSyncedAt" = NULL WHERE "id" = ANY($1::text[]) AND "creditsSyncedAt" IS NOT NULL`,
          entries.map((entry) => entry.mediaItemId),
        )
        .catch(() => undefined);
    }
  }

  return {
    dedupKeys: upsertResults.map((r) => r.dedupKey).filter((key): key is string => key !== null),
    addedAtCorrections,
    personSourceIds,
  };
}

interface SyncMediaServerOptions {
  skipWatchHistory?: boolean;
  /**
   * Why the sync is running, logged on the "Starting sync" line. See
   * `SyncServerPayload.trigger` — every caller states one, so an unexplained
   * sync in the logs points at a caller that forgot, not at a mystery.
   */
  trigger?: string;
  /** The PENDING row the requester created at enqueue time; see `claimSyncJob`. */
  syncJobId?: string;
  /**
   * Set only by the `TASK_SYNC_SERVER` handler, for a queued run whose payload
   * carries no `syncJobId`: that payload may have replaced a requested sync's
   * under the same jobKey, and the requested row is then this run's to claim.
   * See `claimSyncJob`.
   */
  adoptUnclaimedRow?: boolean;
}

/**
 * The SyncJob row this run reports into, or `null` when the sync it was queued
 * for was stopped before it started.
 *
 * The per-server sync route creates the row the moment the sync is asked for,
 * so a job waiting on the serial MAIN_QUEUE is visible as Pending instead of
 * invisible until it runs. The run must claim that row, not insert a second:
 * a second PENDING row would sit there unclaimed and make the route answer 409
 * forever. So, in order:
 *  - the requested row, while still PENDING;
 *  - nothing, if that row was CANCELLED — Stop was pressed while it queued;
 *  - for a queued run whose payload carries no `syncJobId` (`adoptUnclaimed`),
 *    the server's oldest unclaimed PENDING row, because a jobKey collision
 *    (the dispatcher or realtime layer enqueuing `sync:<id>` while a manual
 *    one waits) replaces the payload and drops `syncJobId`, and this run is
 *    then the one that row was waiting for;
 *  - a fresh row. A requested row that is FAILED lands here too: a previous
 *    attempt of this job threw, or a restart's cleanup closed it, and the
 *    retry should still run.
 *
 * Adoption is for that collision only. A run that names its row lost nothing
 * to a collision, and an inline caller (`PostDeleteResync`) was never queued:
 * adopting would let either take another request's PENDING row — the user's
 * Settings Sync, or one library job's row on the library pages — report into
 * it and mark it COMPLETED, so that request reads as settled before it runs.
 */
async function claimSyncJob(
  serverId: string,
  requestedId: string | undefined,
  adoptUnclaimed: boolean,
): Promise<{ id: string } | null> {
  if (requestedId) {
    const requested = await prisma.$queryRawUnsafe<{ id: string; status: string }[]>(
      `SELECT "id","status"::text AS "status" FROM "SyncJob" WHERE "id"=$1`, requestedId,
    );
    if (requested[0]?.status === "PENDING") return { id: requested[0].id };
    if (requested[0]?.status === "CANCELLED") {
      logger.info("Sync", `Sync for server ${serverId} was stopped before it started — skipping`);
      return null;
    }
  } else if (adoptUnclaimed) {
    const unclaimed = await prisma.$queryRawUnsafe<{ id: string; status: string }[]>(
      `SELECT "id","status"::text AS "status" FROM "SyncJob"
        WHERE "mediaServerId"=$1 AND "status"='PENDING' ORDER BY "startedAt" ASC LIMIT 1`,
      serverId,
    );
    if (unclaimed[0]) return { id: unclaimed[0].id };
  }
  const inserted = await prisma.$queryRawUnsafe<{ id: string }[]>(
    `INSERT INTO "SyncJob" ("id","mediaServerId","status","startedAt") VALUES ($1,$2,$3,$4) RETURNING "id"`,
    randomUUID(), serverId, "PENDING", new Date(),
  );
  return inserted[0];
}

export async function syncMediaServer(serverId: string, libraryKey?: string, options?: SyncMediaServerOptions) {
  const syncJob = await claimSyncJob(serverId, options?.syncJobId, options?.adoptUnclaimedRow === true);
  if (!syncJob) return;

  let syncUserId: string | undefined;
  // Hoisted to function scope so every exit — completed, cancelled or failed —
  // can settle the dataset, as long as work was done.
  let processedItems = 0;
  // The run changed the dataset without processing an item: a vanished library
  // was purged. Gating on `processedItems` alone would skip the canonical
  // recompute and cache drop for a run that purges and then syncs nothing, so
  // listings would keep showing the deleted items and, across servers, the
  // surviving copies would stay non-canonical and vanish.
  let datasetChanged = false;
  let settled = false;

  // Recompute canonical flags and drop the media caches — once, and BEFORE any
  // terminal event goes out. `sync:completed` wakes every listing subscriber on
  // every open tab and they refetch immediately; with this work left to the
  // `finally` (after the announcement) they would be handed the old cache
  // entries and the old `dedupCanonical` flags, and no later event comes to
  // correct them. The incremental sync keeps the same order.
  const settleDataset = async () => {
    if (settled) return;
    settled = true;
    if (!syncUserId || (processedItems === 0 && !datasetChanged)) return;
    try {
      await recomputeCanonical(syncUserId);
    } catch (recomputeError) {
      logger.error("Sync", "recomputeCanonical failed", { error: String(recomputeError) });
    }
    // People: join the identities this run's credits show to be one person,
    // then drop the ones no credit names any more. After the canonical flags
    // (the join compares titles by `dedupKey`), before the caches drop.
    try {
      await recomputePersonLinks();
      await pruneOrphanPeople();
    } catch (peopleError) {
      logger.error("Sync", "Linking people failed", { error: String(peopleError) });
    }
    invalidateMediaCaches();
  };

  // The library types whose rows this run wrote or removed. Announced with
  // `sync:completed` (see `SyncCompletedMeta`) so a page showing another type
  // can skip its refetch. Filled as each library is entered — before any write
  // to it — so a run that stops part-way still names everything it touched.
  const touchedTypes = new Set<SyncLibraryType>();

  // Cleared on every announcement: at the start so a leftover window cannot
  // swallow this run's first progress tick, at the end so it cannot swallow
  // the next run's.
  const announce = (type: "sync:started" | "sync:completed" | "sync:failed", userId: string) => {
    clearSyncProgressThrottle(serverId);
    eventBus.emit({
      type,
      userId,
      meta: type === "sync:completed"
        ? syncCompletedMeta(serverId, touchedTypes)
        : { serverId },
    });
  };

  const cancelRequested = async (): Promise<boolean> => {
    const rows = await prisma.$queryRawUnsafe<{ cancelRequested: boolean }[]>(
      `SELECT "cancelRequested" FROM "SyncJob" WHERE "id"=$1`, syncJob.id,
    );
    // A row deleted out from under the run reads as cancelled.
    return !rows[0] || rows[0].cancelRequested;
  };

  const finishCancelled = async (userId: string) => {
    logger.info("Sync", `Sync cancelled for server (${processedItems} items processed before cancel)`);
    await prisma.$queryRawUnsafe(
      `UPDATE "SyncJob" SET "status"=$1,"completedAt"=$2,"itemsProcessed"=$3,"currentLibrary"=NULL WHERE "id"=$4`,
      "CANCELLED", new Date(), processedItems, syncJob.id,
    );
    await settleDataset();
    // `sync:completed` only when the run changed something — it makes every
    // listing on every open tab re-pull its whole list. A Stop before the first
    // batch changed nothing; `sync:failed` refreshes only the status surfaces.
    announce(processedItems > 0 || datasetChanged ? "sync:completed" : "sync:failed", userId);
  };

  await acquireSyncSlot();
  // Live from before the RUNNING flip until after the last write to the row
  // (the outer `finally`). A RUNNING row this run leaves behind — its terminal
  // update threw — is then known to be dead, and the next guard that reads it
  // closes it (`closeDeadSyncJobs`) instead of skipping until a restart.
  beginSyncRun(syncJob.id);
  try {
  try {
    // Transition from PENDING → RUNNING now that we have the slot. Inside the
    // try so a failure lands in the catch and marks the row FAILED: outside it,
    // the row would stay PENDING forever — and a PENDING row makes the sync
    // route answer 409 and the settings page disable every Sync button until a
    // restart runs `cleanupOrphanedSyncJobs`. Conditional on PENDING: the cancel
    // route ends a still-queued row directly, and can do so between the claim
    // above and this update; overwriting its CANCELLED would run a sync the
    // user already stopped.
    const started = await prisma.$queryRawUnsafe<{ id: string }[]>(
      `UPDATE "SyncJob" SET "status"=$1,"startedAt"=$2 WHERE "id"=$3 AND "status"='PENDING' RETURNING "id"`,
      "RUNNING", new Date(), syncJob.id,
    );
    if (started.length === 0) {
      logger.info("Sync", `Sync for server ${serverId} was stopped before it started — skipping`);
      return;
    }

    const serverRows = await prisma.$queryRawUnsafe<
      { id: string; name: string; url: string; accessToken: string; type: string; userId: string; tlsSkipVerify: boolean; enabled: boolean }[]
    >(
      `SELECT "id","name","url","accessToken","type","userId","tlsSkipVerify","enabled" FROM "MediaServer" WHERE "id"=$1`,
      serverId,
    );
    if (serverRows.length === 0) throw new Error(`MediaServer not found: ${serverId}`);
    const storedServer = serverRows[0];
    syncUserId = storedServer.userId;

    // If the server was disabled, cancel the sync job gracefully
    if (!storedServer.enabled) {
      await prisma.$queryRawUnsafe(
        `UPDATE "SyncJob" SET "status"=$1,"completedAt"=$2,"currentLibrary"=NULL WHERE "id"=$3`,
        "CANCELLED", new Date(), syncJob.id,
      );
      logger.info("Sync", `Skipping sync for disabled server "${storedServer.name}"`);
      // Nothing was announced yet, but the row reached a terminal state and a
      // status refetch is cheap. `sync:failed` rather than `sync:completed`:
      // nothing was touched, so no listing should re-pull.
      announce("sync:failed", storedServer.userId);
      return;
    }
    // Raw SQL returns the token as stored; decrypted once the server is known to be in use.
    let server = decryptRawRow(storedServer, ["accessToken"]);

    announce("sync:started", server.userId);

    // See `PROVIDER_RATING_COLUMNS`: only a Plex item writes its own.
    // Original date added (`original-added-at.ts`): off unless switched on.
    const addedAtSettings = await loadAddedAtSettings(server.userId);
    const addedAtRestore = newRestoreState();
    const peopleServer: PeopleServer = { id: serverId, type: server.type as PeopleServer["type"] };
    const upsertOptions = {
      keepProviderRatings: server.type !== "PLEX",
      preserveAddedAt: addedAtSettings.preserve,
      people: peopleServer,
    };

    const client = createMediaServerClient(server.type as import("@/generated/prisma/client").MediaServerType, server.url, server.accessToken, {
      skipTlsVerify: server.tlsSkipVerify,
    });

    // Update server name from the API if it changed
    try {
      const connResult = await client.testConnection();
      if (connResult.ok && connResult.serverName && connResult.serverName !== server.name) {
        await prisma.$queryRawUnsafe(
          `UPDATE "MediaServer" SET "name"=$1 WHERE "id"=$2`,
          connResult.serverName, server.id,
        );
        logger.info("Sync", `Server name updated: "${server.name}" → "${connResult.serverName}"`);
        await logAuditChange(
          "MediaServer",
          `${JSON.stringify(server.name)} [${server.type}, ${server.id}] renamed to match the server: name: ${JSON.stringify(server.name)} → ${JSON.stringify(connResult.serverName)}`,
          { id: server.id, changes: { name: { from: server.name, to: connResult.serverName } } },
        );
        server = { ...server, name: connResult.serverName };
      }
    } catch {
      // Non-fatal — continue with existing name
    }

    // Always says WHY. The scheduler, the manual buttons, the realtime layer
    // and the lifecycle executor all enqueue the same job, so a sync that
    // appears off-schedule with no stated cause is indistinguishable from a bug.
    logger.info(
      "Sync",
      `Starting sync for server "${server.name}"` +
        (libraryKey ? ` (library key ${libraryKey})` : "") +
        ` — triggered by ${options?.trigger ?? "an unrecorded caller"}`,
    );
    logHeapAndCollect("sync start");

    // Track completed operation timings for status display
    const completedOps: string[] = [];
    const syncStatus = (...current: string[]) =>
      [...completedOps, ...current].join(" · ");

    const libraries = await client.getLibraries();

    // Libraries the server no longer lists. Nothing else removes them: the
    // stale-item purge is per library and only visits libraries the server
    // reported, so a library deleted (or re-created under a new key) on the
    // server would leave its rows frozen in place — still listed, still
    // evaluated by lifecycle rules with a lastPlayedAt that can never advance
    // again, and so eventually matched by every "not played in N months" rule
    // and acted on through Radarr/Sonarr against media the user still has in
    // the replacement library. Full (unscoped) syncs only, and only when the
    // server reported at least one syncable library: an empty list is far more
    // likely a bad answer than "delete everything" — the same fail-toward-
    // keeping stance as the item purge.
    if (!libraryKey && libraries.length > 0) {
      const purgedTypes = await purgeVanishedLibraries(serverId, libraries.map((l) => l.key));
      if (purgedTypes.length > 0) {
        datasetChanged = true;
        for (const type of purgedTypes) touchedTypes.add(type);
      }
    }

    // Look up which libraries are disabled in the DB so we can skip them early
    const disabledLibraries = await prisma.$queryRawUnsafe<{ key: string }[]>(
      `SELECT "key" FROM "Library" WHERE "mediaServerId"=$1 AND "enabled"=false`,
      serverId,
    );
    const disabledKeys = new Set(disabledLibraries.map((l) => l.key));

    const targetLibraries = libraries.filter((lib) => {
      if (disabledKeys.has(lib.key)) {
        logger.info("Sync", `Skipping disabled library "${lib.title}"`);
        return false;
      }
      if (libraryKey && lib.key !== libraryKey) return false;
      return true;
    });

    // Honour a Stop pressed during the connection test, the library listing or
    // the purge before going on to the watchlist and the libraries.
    if (await cancelRequested()) {
      await finishCancelled(server.userId);
      return;
    }

    // Play counts come from the STORED watch history, one library at a time
    // (see `loadLibraryWatchCountsFromHistory`), not from a live scan of the
    // server's whole play history. The watch-history pass at the end of this
    // sync reads that endpoint to rewrite `WatchHistory` and reconcile both
    // columns from it, so a scan here would page a large Plex server's entire
    // history twice per full sync — and a Tracearr-mapped server's plays are
    // Tracearr's, so the native scan is not the right source there. A run that
    // skips the watch-history pass (the per-library fan-out) still reconciles
    // from the stored rows below, and its follow-up job brings the new plays.

    // Fetch Plex watchlist GUIDs for cross-referencing during sync.
    // Jellyfin/Emby set isWatchlisted via IsFavorite in the item data directly.
    let watchlistGuids: Set<string> | undefined;
    if (client instanceof PlexClient) {
      const wlStart = Date.now();
      const fetched = await client.getWatchlistGuids();
      if (fetched) {
        watchlistGuids = fetched;
        if (fetched.size > 0) {
          completedOps.push(`Watchlist: ${formatDuration(Date.now() - wlStart)}`);
          logger.info("Sync", `Plex watchlist loaded (${fetched.size} GUIDs)`);
        }
      }
    }
    // Plex only: the watchlist could not be fetched this run. Plex item
    // metadata carries no watchlist flag at all, so a `false` from the upsert
    // would be the absence of an answer written over a stored `true` — a
    // plex.tv outage would clear the flag on every item the sync touches. Carry
    // the stored flag forward instead; the next successful fetch reconciles.
    const watchlistUnknown = client instanceof PlexClient && watchlistGuids === undefined;
    if (watchlistUnknown) {
      logger.warn("Sync", "Plex watchlist unavailable — keeping every item's stored watchlist flag this sync");
    }

    // Process libraries one at a time to limit peak memory usage.
    // Each library's items are fetched, processed, then released before the next.
    let totalItems = 0;

    for (const lib of targetLibraries) {
      if (await cancelRequested()) {
        await finishCancelled(server.userId);
        return;
      }

      const libraryType = lib.type === "movie" ? "MOVIE" : lib.type === "artist" ? "MUSIC" : "SERIES";
      const fetchType = lib.type === "show" ? "episode" as const : lib.type === "artist" ? "track" as const : "movie" as const;
      let showGenreMap: Map<string, string[]> | undefined;
      let showGuidsMap: Map<string, Array<{ id: string }>> | undefined;
      let showSummaryMap: Map<string, string> | undefined;
      // The library's shows as listed, kept for their own cast (`syncSeriesCast`).
      let listedShows: MediaMetadataItem[] | undefined;
      // Music on a server whose tracks do not carry their artist's MusicBrainz
      // id (Plex): artist rating key → that id, read from the artist listing.
      let artistMbids: Map<string, string> | undefined;

      // For TV shows, fetch show-level data (small dataset, not paginated):
      // - genres (not available on episodes)
      // - external IDs (series-level TVDB/TMDB/IMDB for Arr correlation —
      //   episodes from Emby/Jellyfin only have episode-level ProviderIds)
      // - summary (show-level summary for hover popovers)
      if (lib.type === "show") {
        const shows = await client.getLibraryShows(lib.key);
        listedShows = shows;
        // Key show maps by the series' stable ratingKey (not title) so two
        // shows that share a title don't collide. Episodes are matched back
        // via their grandparentRatingKey (the series ID).
        showGenreMap = new Map<string, string[]>();
        showGuidsMap = new Map<string, Array<{ id: string }>>();
        showSummaryMap = new Map<string, string>();
        for (const show of shows) {
          if (show.ratingKey) {
            const showGenres = show.Genre?.map((g) => g.tag) ?? [];
            if (showGenres.length > 0) showGenreMap.set(show.ratingKey, showGenres);
            if (show.Guid && show.Guid.length > 0) showGuidsMap.set(show.ratingKey, show.Guid);
            if (show.summary) showSummaryMap.set(show.ratingKey, show.summary);
          }
        }
      }
      if (lib.type === "artist" && client.getLibraryArtists) {
        artistMbids = new Map();
        for (const artist of await client.getLibraryArtists(lib.key)) {
          const mbid = mbidFromGuids(artist.Guid);
          if (artist.ratingKey && mbid) artistMbids.set(artist.ratingKey, mbid);
        }
      }
      const addArtistMbids = (batchItems: MediaMetadataItem[]) => {
        if (!artistMbids) return;
        for (const item of batchItems) withArtistMbid(item, artistMbids.get(item.grandparentRatingKey ?? "") ?? null);
      };

      // Small page size keeps API response times fast and limits GC pressure
      // from normalizing large batches of items with nested media/stream objects.
      const shouldEnrich = client.bulkListingIncomplete ?? false;
      const effectivePageSize = PAGE_SIZE;

      // Fetch first page to learn total count without loading everything.
      // `libraryTotal` is null when the server doesn't report a count — in that
      // case we cannot pre-compute progress, so contribute 0 to the persisted
      // total (it's an Int column) and let the short-page check govern paging.
      const firstPage = await client.getLibraryItemsPage(lib.key, fetchType, 0, effectivePageSize);
      const libraryTotal = firstPage.total;
      logger.info("Sync", `Library "${lib.title}": ${libraryTotal ?? "unknown"} items (pageSize=${effectivePageSize}, enrichment=${shouldEnrich})`);
      logHeapAndCollect(`start library "${lib.title}"`);

      totalItems += libraryTotal ?? 0;

      await prisma.$queryRawUnsafe(
        `UPDATE "SyncJob" SET "totalItems"=$1 WHERE "id"=$2`,
        totalItems, syncJob.id,
      );

      const libraryNow = new Date();
      const libraryRows = await prisma.$queryRawUnsafe<
        { id: string; enabled: boolean; inserted?: boolean; previousTitle?: string | null }[]
      >(
        `WITH "previous" AS (SELECT "title" FROM "Library" WHERE "mediaServerId"=$2 AND "key"=$3)
         INSERT INTO "Library" ("id","mediaServerId","key","title","type","createdAt","updatedAt")
         VALUES ($1,$2,$3,$4,$5,$6,$6)
         ON CONFLICT ("mediaServerId","key") DO UPDATE SET "title"=EXCLUDED."title","updatedAt"=$6
         RETURNING "id","enabled",(xmax = 0) AS "inserted",(SELECT "title" FROM "previous") AS "previousTitle"`,
        randomUUID(), serverId, lib.key, lib.title, libraryType, libraryNow,
      );
      const library = libraryRows[0];
      // Raw SQL, which the audit trail does not see.
      if (library?.inserted) {
        await logAuditChange(
          "Library",
          `${JSON.stringify(lib.title)} [${libraryType}, ${library.id}] created from the server's library list: key: ${JSON.stringify(lib.key)}`,
          { id: library.id, mediaServerId: serverId, key: lib.key },
        );
      } else if (library && typeof library.previousTitle === "string" && library.previousTitle !== lib.title) {
        await logAuditChange(
          "Library",
          `${JSON.stringify(lib.title)} [${libraryType}, ${library.id}] renamed to match the server: title: ${JSON.stringify(library.previousTitle)} → ${JSON.stringify(lib.title)}`,
          { id: library.id, changes: { title: { from: library.previousTitle, to: lib.title } } },
        );
      }

      if (!library.enabled) continue;
      touchedTypes.add(libraryType);

      await prisma.$queryRawUnsafe(
        `UPDATE "SyncJob" SET "currentLibrary"=$1 WHERE "id"=$2`,
        syncStatus(lib.title), syncJob.id,
      );
      const libOpStart = Date.now();

      // This library's stored plays, all users — see the note above the
      // watchlist fetch. One map per library, released with it.
      const watchCounts = await loadLibraryWatchCountsFromHistory(serverId, library.id);

      // Record when this library sync started so we can identify stale items
      // (items not touched by upserts will have updatedAt < syncStartTime).
      const librarySyncStart = new Date();
      // Two distinct counters, deliberately not merged:
      //  - libraryItemCount: real media actually upserted. Drives the "server
      //    returned nothing — refuse to wipe" guard, which must ask "did we
      //    store any media?", not "did the response have rows in it?".
      //  - librarySeenCount: every listing row traversed, containers included.
      //    Drives the "did we reach the end of the library?" check, which is
      //    compared against the server's reported total — and the server
      //    counted the containers in that total.
      let libraryItemCount = 0;
      let librarySeenCount = 0;
      let skippedEnrichment = 0;
      let failedEnrichment = 0;

      // Fetch and process items page by page to limit peak memory.
      // Enrichment (per-item fetches) happens per-batch, not per-page,
      // to avoid holding 2000 enriched items in memory simultaneously.
      let pageItems: MediaMetadataItem[] | null = firstPage.items;
      let pageOffset = 0;
      let cancelled = false;
      // Track whether the page loop reached a legitimate terminal condition
      // (a page shorter than the page size, or the reported total was reached)
      // rather than exiting early/abnormally. Stale deletion only runs when the
      // full library was actually traversed — otherwise a short/partial fetch
      // would wrongly delete items that still exist on the server.
      let reachedLibraryEnd = false;

      while (pageItems && pageItems.length > 0) {
        // Defence in depth: a library listing can carry non-media containers
        // (Plex collections, Jellyfin/Emby box sets and playlists). They have
        // no file, no streams and no size, so storing one produces a phantom
        // MediaItem that pollutes listings, dedup and lifecycle matches.
        // Clients filter these server-side, so this normally skips nothing.
        //
        // The skipped items still count toward the traversal totals: the
        // server counted them in the total it reported, and the stale-item
        // purge below only runs when the traversal accounted for every
        // reported item — dropping them silently would disable the purge.
        const rawPageSize = pageItems.length;
        const { media, skipped: nonMediaCount } = partitionMediaItems(pageItems);
        if (nonMediaCount > 0) {
          logger.info(
            "Sync",
            `Library "${lib.title}": skipping ${nonMediaCount} non-media item(s) (collections/playlists) returned by the server`,
          );
          pageItems = media;
          processedItems += nonMediaCount;
          librarySeenCount += nonMediaCount;
        }

        // Pre-fetch existing thumb URLs for the entire page in a single query
        // (instead of per-batch) to reduce DB round trips.
        const pageRatingKeys = pageItems.map((item) => item.ratingKey);
        const existingThumbItems = await prisma.$queryRawUnsafe<
          { ratingKey: string; thumbUrl: string | null; parentThumbUrl: string | null; seasonThumbUrl: string | null; serverUpdatedAt: Date | null; isWatchlisted: boolean; addedAt: Date | null; creditsSyncedAt: Date | null; versionCount: number | null }[]
        >(
          `SELECT "ratingKey","thumbUrl","parentThumbUrl","seasonThumbUrl","serverUpdatedAt","isWatchlisted","addedAt","creditsSyncedAt","versionCount" FROM "MediaItem" WHERE "libraryId"=$1 AND "ratingKey" = ANY($2)`,
          library.id, pageRatingKeys,
        );
        const existingThumbUrls = new Map(
          existingThumbItems.map((e) => [e.ratingKey, e]),
        );
        const storedAddedAt = new Map(existingThumbItems.map((e) => [e.ratingKey, e.addedAt]));
        // See `watchlistUnknown`. Applied to the objects that reach
        // `processBatch` — after enrichment, which replaces them.
        const carryWatchlistForward = (batchItems: MediaMetadataItem[]) => {
          if (!watchlistUnknown) return;
          for (const item of batchItems) {
            if (existingThumbUrls.get(item.ratingKey)?.isWatchlisted) item.isWatchlisted = true;
          }
        };

        // Split a batch: skip enrichment for items unchanged on the server
        // (Plex's updatedAt, epoch, against the stored serverUpdatedAt), and
        // start fetching the details of the rest. Enrich only changed/new
        // items — keeps peak memory low and avoids unnecessary per-item calls.
        const page = pageItems;
        const startEnrichment = (start: number) => {
          const toEnrich: MediaMetadataItem[] = [];
          const unchangedKeys: string[] = [];
          // Unchanged rows from before versions were stored, with at most one.
          const uncounted: MediaMetadataItem[] = [];
          for (const item of page.slice(start, Math.min(start + UPSERT_BATCH_SIZE, page.length))) {
            const existing = existingThumbUrls.get(item.ratingKey);
            const storedMs = existing?.serverUpdatedAt?.getTime();
            const itemMs = item.updatedAt ? item.updatedAt * 1000 : null;
            // A movie or episode whose credits were never written (a row from
            // before they existed) is read again whatever its date.
            const creditsPending = libraryType !== "MUSIC" && existing != null && existing.creditsSyncedAt == null;
            if (storedMs != null && itemMs != null && storedMs === itemMs && !creditsPending && !versionsChanged(item, existing?.versionCount)) {
              unchangedKeys.push(item.ratingKey);
              if (existing?.versionCount == null) uncounted.push(item);
            } else {
              toEnrich.push(item);
            }
          }
          const fetched = toEnrich.length > 0 ? enrichBatch(client, toEnrich) : Promise.resolve(new Set<string>());
          const enrichment = fetched.then((failedKeys) => ({ toEnrich, unchangedKeys, uncounted, failedKeys }));
          // Never left unobserved if a Stop or a failed write drops it.
          enrichment.catch(() => {});
          return enrichment;
        };
        // The NEXT batch's detail fetches run while this one is written, so the
        // server and the database work at the same time instead of in turn.
        // At most two batches are held at once.
        let nextEnrichment: ReturnType<typeof startEnrichment> | null = null;

        // Process this page in DB batches
        for (let i = 0; i < pageItems.length; i += UPSERT_BATCH_SIZE) {
          if (processedItems > 0 && i % (UPSERT_BATCH_SIZE * 5) === 0) {
            if (await cancelRequested()) {
              cancelled = true;
              break;
            }
          }

          const batchEnd = Math.min(i + UPSERT_BATCH_SIZE, pageItems.length);
          const batch = pageItems.slice(i, batchEnd);

          if (shouldEnrich) {
            const { toEnrich, unchangedKeys, uncounted, failedKeys } = await (nextEnrichment ?? startEnrichment(i));
            nextEnrichment = batchEnd < page.length ? startEnrichment(batchEnd) : null;

            // Items whose detail fetch failed and that are already stored: kept
            // exactly as they are and only touched below, like unchanged ones.
            const keptKeys: string[] = [];
            if (toEnrich.length > 0) {
              // A failed fetch leaves the BULK listing item, which carries no
              // stream detail. Upserting it would overwrite every stream-derived
              // column of a good row (`dynamicRange` falls back to the filename,
              // so a Dolby Vision film reads as SDR to the rule engine;
              // `videoBitDepth`, `videoRangeType`… go null) AND record the
              // item's `serverUpdatedAt` — so every later sync would classify it
              // as unchanged above and never enrich it again. One timeout would
              // make the degradation permanent until Plex next touches the item.
              //
              // So: a stored row keeps what it has, and its old
              // `serverUpdatedAt` makes the next sync retry. A new item is still
              // stored from the listing (it must exist), with no
              // `serverUpdatedAt`, which reads as "changed" next time.
              const toWrite = failedKeys.size === 0 ? toEnrich : toEnrich.filter((item) => {
                if (!failedKeys.has(item.ratingKey)) return true;
                if (existingThumbUrls.has(item.ratingKey)) {
                  keptKeys.push(item.ratingKey);
                  return false;
                }
                item.updatedAt = undefined;
                // The listing's cast is partial: its credits wait for the retry.
                item.detailIncomplete = true;
                return true;
              });
              if (toWrite.length > 0) {
                carryWatchlistForward(toWrite);
                addArtistMbids(toWrite);
                const { addedAtCorrections } = await processBatch(toWrite, library.id, libraryType, watchCounts, existingThumbUrls, showGenreMap, showGuidsMap, watchlistGuids, showSummaryMap, upsertOptions);
                if (addedAtSettings.restoreServer) {
                  await restoreServerAddedAt(client, server, { key: lib.key, type: libraryType }, addedAtCorrections, addedAtRestore);
                }
              }
            }

            // Touch updatedAt for unchanged items so stale-item detection
            // (WHERE updatedAt < librarySyncStart) doesn't delete them.
            if (unchangedKeys.length > 0 || keptKeys.length > 0) {
              await prisma.$queryRawUnsafe(
                `UPDATE "MediaItem" SET "updatedAt"=$1 WHERE "libraryId"=$2 AND "ratingKey" = ANY($3)`,
                new Date(), library.id, [...unchangedKeys, ...keptKeys],
              );
              await fillVersionCounts(library.id, libraryType, uncounted);
              skippedEnrichment += unchangedKeys.length;
              failedEnrichment += keptKeys.length;

              // Not rewritten, so their date added is checked against the
              // listing here (`reconcileListedAddedAt`).
              const notRewritten = new Set([...unchangedKeys, ...keptKeys]);
              const addedAtCorrections = await reconcileListedAddedAt(
                library.id,
                batch.filter((item) => notRewritten.has(item.ratingKey)),
                storedAddedAt,
                addedAtSettings,
              );
              if (addedAtSettings.restoreServer) {
                await restoreServerAddedAt(client, server, { key: lib.key, type: libraryType }, addedAtCorrections, addedAtRestore);
              }
            }
          } else {
            // No enrichment needed (Jellyfin/Emby) — process all items directly.
            carryWatchlistForward(batch);
            addArtistMbids(batch);
            const { addedAtCorrections } = await processBatch(batch, library.id, libraryType, watchCounts, existingThumbUrls, showGenreMap, showGuidsMap, watchlistGuids, showSummaryMap, upsertOptions);
            if (addedAtSettings.restoreServer) {
              await restoreServerAddedAt(client, server, { key: lib.key, type: libraryType }, addedAtCorrections, addedAtRestore);
            }
          }

          processedItems += batch.length;
          libraryItemCount += batch.length;
          librarySeenCount += batch.length;

          // Null out processed items from the page array so V8 can collect
          // the heavy Plex metadata objects (Media/Part/Stream, summary text,
          // Role arrays, etc.) even while the page array is still alive.
          for (let j = i; j < batchEnd; j++) {
            (pageItems as unknown as (MediaMetadataItem | null)[])[j] = null;
          }

          await prisma.$queryRawUnsafe(
            `UPDATE "SyncJob" SET "itemsProcessed"=$1 WHERE "id"=$2`,
            processedItems, syncJob.id,
          );

          // Tell open tabs the counter moved. Emitted AFTER the row is written,
          // so a listener that refetches can never read a figure this run has
          // not durably committed — same ordering rule the Tracearr import
          // progress follows.
          emitSyncProgress(server.userId, serverId);

          // Yield to event loop between batches so V8 can run incremental GC
          // on the nulled-out items and processBatch's released locals.
          await new Promise<void>((resolve) => { setImmediate(resolve); });

          // Log memory every 250 items to track climb within a library. Log
          // only: the forced collections stay at the page and library
          // boundaries, where a page's worth of objects has just been released.
          if (processedItems % 250 < UPSERT_BATCH_SIZE) {
            logHeapAndCollect(`batch ${processedItems}/${totalItems} (${lib.title})`, { collect: false });
          }
        }

        if (cancelled) break;

        // Release current page before fetching next
        pageItems = null;

        // Advance by the RAW page size, not the filtered one: the offset is the
        // server's window, and skipped containers still occupy a slot in it.
        pageOffset += rawPageSize;
        if (rawPageSize < effectivePageSize || (libraryTotal != null && pageOffset >= libraryTotal)) {
          // Reached the end: either the server returned a short (final) page, or
          // we've fetched at least as many items as the reported total.
          reachedLibraryEnd = true;
          break;
        }

        // Force GC between pages to reclaim the previous page's metadata objects
        // (each page holds items with nested Media/Part/Stream arrays).
        // Without this, V8 defers collection and memory climbs across pages.
        logHeapAndCollect("between pages");

        const nextPage = await client.getLibraryItemsPage(lib.key, fetchType, pageOffset, effectivePageSize);
        pageItems = nextPage.items;
        // An empty next page at a full-page boundary also means we've reached
        // the end of the library (the loop condition will exit below).
        if (!pageItems || pageItems.length === 0) reachedLibraryEnd = true;
      }

      // Tracks Plex reports unchanged skip the upsert above, so the artist id
      // is written for the whole library in one statement (artist-mbid.ts).
      if (artistMbids && !cancelled) {
        await writeArtistMbids(library.id, artistMbids);
      }

      if (cancelled) {
        await finishCancelled(server.userId);
        return;
      }

      // Every item still listed is stamped seen in the date-added ledger —
      // the stale ones below too, so a replacement found later inherits theirs.
      if (addedAtSettings.preserve) {
        await refreshLibraryAddedAt(library.id, new Date(), librarySyncStart);
      }

      // Remove items from DB that no longer exist on the server.
      // Items touched by upserts have updatedAt >= librarySyncStart.
      // Items NOT touched are stale (removed from the server since last sync).
      //
      // GUARD: only delete when the page loop actually traversed the entire
      // library. Deleting a MediaItem CASCADE-deletes its RuleMatch AND
      // LifecycleException rows — a spurious purge silently strips "never
      // delete this" protection from items the lifecycle pipeline may later
      // destroy for real — so this guard fails toward keeping rows:
      //  - When the server reports a total, require the traversal to have
      //    processed at least that many items. A short page silently truncated
      //    by the server (HTTP 200 with fewer items than remain, no error)
      //    would otherwise count as "reached the end" and wipe the untouched
      //    remainder.
      //  - Without a reported total, fall back to the short/empty-final-page
      //    terminal condition (reachedLibraryEnd).
      const traversedFullLibrary = libraryTotal != null
        ? librarySeenCount >= libraryTotal
        : reachedLibraryEnd;

      let skipPurgeReason: string | null = null;
      if (!traversedFullLibrary) {
        skipPurgeReason = `library not fully traversed (${librarySeenCount}/${libraryTotal ?? "unknown"} items processed)`;
      } else if (libraryItemCount === 0) {
        // A sync that stored ZERO real media must never wipe a previously
        // populated library — including a listing that was non-empty but held
        // nothing but containers, which is the same "we learned nothing about
        // this library" situation. A flaky "200 + empty list + total=0" response
        // (server mid-scan, backing storage offline) is indistinguishable
        // from a genuinely emptied library, and the wipe is the destructive
        // branch. Skip and warn; a later sync that returns items purges
        // whatever is then genuinely stale.
        const existingRows = await prisma.$queryRawUnsafe<{ count: bigint }[]>(
          `SELECT COUNT(*)::bigint AS count FROM "MediaItem" WHERE "libraryId"=$1`,
          library.id,
        );
        const existingCount = existingRows[0]?.count ?? BigInt(0);
        if (existingCount > BigInt(0)) {
          skipPurgeReason = `server returned 0 items for a library that previously had ${existingCount} — refusing to wipe it`;
        }
      }

      const staleCandidates = skipPurgeReason === null
        ? await prisma.$queryRawUnsafe<StaleCandidate[]>(
            `SELECT "id","ratingKey","thumbUrl","parentThumbUrl","seasonThumbUrl" FROM "MediaItem" WHERE "libraryId"=$1 AND "updatedAt"<$2`,
            library.id, librarySyncStart,
          )
        : [];
      // "Not touched by this traversal" is not proof of "gone from the server".
      // The listing is read by offset, so a change on the server while the
      // sync runs shifts it: one item deleted before the current offset and one
      // added after it, and the item that slid back into the window already
      // read is never seen — while the counts still add up, so the traversal
      // guard above passes. Deleting it cascades its plays, matches and
      // lifecycle exceptions. Each candidate is therefore asked about on its
      // own, and only a server that answers "gone" gets it deleted.
      const staleItems = staleCandidates.length > 0
        ? await confirmGoneFromLibrary(client, staleCandidates, lib.key, libraryType, lib.title)
        : [];

      if (skipPurgeReason) {
        logger.warn(
          "Sync",
          `Library "${lib.title}": skipping stale-item deletion — ${skipPurgeReason}`,
        );
      }

      if (staleItems.length > 0) {
        // Invalidate image cache for items being removed — one call for all of
        // them, since removed episodes share their season's and show's artwork.
        await invalidateCachedUrls(
          library.id,
          staleItems.flatMap((s) => [s.thumbUrl, s.parentThumbUrl, s.seasonThumbUrl]),
        );
        const staleIds = staleItems.map((s) => s.id);
        // Purging cascades away lifecycle exceptions tied to these rows — that
        // protection does NOT come back if the item later reappears under a new
        // ratingKey, so make the loss visible in the logs.
        const cascadedExceptions = await prisma.lifecycleException.count({
          where: { mediaItemId: { in: staleIds } },
        });
        if (cascadedExceptions > 0) {
          logger.warn(
            "Sync",
            `Removing ${staleItems.length} stale item(s) from library "${lib.title}" deletes ${cascadedExceptions} lifecycle exception(s) attached to them — re-create the exception(s) if the item(s) reappear`,
          );
        }
        // A replacement stored by this sync takes the date of the row it replaces.
        if (addedAtSettings.preserve) {
          const transferred = await transferAddedAtFromRemoved(staleIds, new Date());
          if (addedAtSettings.restoreServer) {
            await restoreServerAddedAt(client, server, { key: lib.key, type: libraryType }, transferred, addedAtRestore);
          }
        }
        await prisma.$queryRawUnsafe(
          `DELETE FROM "MediaItem" WHERE "id" = ANY($1)`, staleIds,
        );
        logger.info("Sync", `Removed ${staleItems.length} stale item(s) from library "${lib.title}"`);
      }

      // Watchlist membership for EVERY row in the library, not only the ones
      // this sync enriched. Adding a movie to the plex.tv watchlist changes
      // nothing on the item itself — its `updatedAt` stays put — so an item
      // whose metadata has not changed skips the upsert above and would keep
      // whatever `isWatchlisted` it was first stored with: a watchlist add or
      // removal on an unchanged item would never reach the "Is Watchlisted"
      // criterion. One set-based pass over the stored external ids covers both
      // directions. Runs only when the watchlist is authoritative (fetched);
      // `watchlistUnknown` keeps the stored flags.
      if (watchlistGuids !== undefined) {
        const changed = await prisma.$queryRawUnsafe<{ id: string }[]>(
          `UPDATE "MediaItem" mi
              SET "isWatchlisted" = w."listed"
             FROM (
               SELECT mi2."id",
                      EXISTS (
                        SELECT 1 FROM "MediaItemExternalId" e
                         WHERE e."mediaItemId" = mi2."id"
                           AND (lower(e."source") || '://' || e."externalId") = ANY($2::text[])
                      ) AS "listed"
                 FROM "MediaItem" mi2
                WHERE mi2."libraryId" = $1
             ) w
            WHERE mi."id" = w."id" AND mi."isWatchlisted" IS DISTINCT FROM w."listed"
            RETURNING mi."id"`,
          library.id, [...watchlistGuids],
        );
        if (changed.length > 0) {
          logger.info("Sync", `Library "${lib.title}": watchlist flag updated on ${changed.length} item(s)`);
        }
      }

      // Bulk-update parentSummary for all episodes in this TV library.
      // This covers unchanged items that were skipped during enrichment
      // (only updatedAt was touched, not the full upsert).
      if (showSummaryMap && showSummaryMap.size > 0) {
        // Maps are keyed by series ratingKey; match episodes via their stored
        // grandparentRatingKey rather than parentTitle (titles can collide).
        // One statement for every show, rather than one UPDATE per show each
        // scanning the library's rows for its grandparentRatingKey.
        const updated = await prisma.$executeRawUnsafe(
          `UPDATE "MediaItem" mi
              SET "parentSummary" = s."summary"
             FROM unnest($2::text[], $3::text[]) AS s("seriesId", "summary")
            WHERE mi."libraryId" = $1
              AND mi."grandparentRatingKey" = s."seriesId"
              AND mi."parentSummary" IS DISTINCT FROM s."summary"`,
          library.id, [...showSummaryMap.keys()], [...showSummaryMap.values()],
        );
        logger.info(
          "Sync",
          `Library "${lib.title}": parentSummary checked for ${showSummaryMap.size} shows (${updated} episode(s) updated)`,
        );
      }

      // Each show's own cast and crew. Episodes carry only their own (guest
      // stars, that episode's director), so the show's is stored per show.
      if (listedShows && !cancelled) {
        try {
          await syncSeriesCast(client, peopleServer, library.id, lib.title, listedShows, shouldEnrich);
        } catch (castError) {
          logger.error("Sync", `Library "${lib.title}": storing the shows' cast failed`, { error: String(castError) });
        }
      }

      await prisma.$queryRawUnsafe(
        `UPDATE "Library" SET "lastSyncedAt"=$1 WHERE "id"=$2`,
        new Date(), library.id,
      );

      dbLogger.debug("DB", `Upserted ${libraryItemCount} media items for library "${lib.title}"`);
      if (skippedEnrichment > 0) {
        logger.info("Sync", `Library "${lib.title}": skipped enrichment for ${skippedEnrichment}/${libraryItemCount} unchanged items`);
      }
      if (failedEnrichment > 0) {
        logger.warn("Sync", `Library "${lib.title}": kept the stored row for ${failedEnrichment} item(s) whose detail fetch failed — retried next sync`);
      }
      completedOps.push(`${lib.title}: ${formatDuration(Date.now() - libOpStart)}`);

      // Release show maps and play counts between libraries and force GC
      showGenreMap = undefined;
      showGuidsMap = undefined;
      showSummaryMap = undefined;
      listedShows = undefined;
      watchCounts.clear();
      logHeapAndCollect("between libraries");
    }

    watchlistGuids?.clear();

    // Jellyfin/Emby: the external ids of the people met for the first time,
    // which the linking pass joins by (`settleDataset`). Best effort.
    try {
      const peopleClient: MediaServerClient = client;
      await fillPersonExternalIds(peopleClient, serverId);
    } catch (peopleError) {
      logger.warn("Sync", "Reading people's external ids failed; retried next sync", { error: String(peopleError) });
    }

    // Covers a Stop during the last library's post-processing, and a run with
    // no target library at all, which never reached the per-library check.
    if (await cancelRequested()) {
      await finishCancelled(server.userId);
      return;
    }

    // Sync detailed watch history (per-user, per-play events)
    if (!options?.skipWatchHistory) {
      await prisma.$queryRawUnsafe(
        `UPDATE "SyncJob" SET "currentLibrary"=$1 WHERE "id"=$2`,
        syncStatus("Syncing detailed watch history..."), syncJob.id,
      );
      const whStart = Date.now();
      // The pass is server-wide: it writes plays and reconciles play state for
      // every library on the server, not only the ones the item loop entered,
      // so a library-scoped sync must announce every type the server holds or
      // a page of another type skips the refetch that shows the new plays.
      await addServerLibraryTypes(serverId, touchedTypes);
      // Stop has to reach this phase too: it can run for minutes, and nothing
      // else checks the flag while it does, so without the watch a Stop pressed
      // here is ignored and the run finishes COMPLETED. The Tracearr importer
      // stops at its next page, keeping what it wrote; the native path aborts
      // its fetch mid-request, or rolls its full-replace transaction back at
      // its next write batch, so the previous history stays intact.
      const cancelWatch = watchForCancel(cancelRequested);
      try {
        // `reconcileAll`: after a full item sync the whole server is
        // reconciled, not only the items this pass wrote plays for — the
        // backstop for a reconcile an earlier run did not finish.
        const { count: whCount } = await syncWatchHistory(serverId, undefined, cancelWatch.signal, { reconcileAll: true });
        completedOps.push(`Watch history: ${whCount} plays (${formatDuration(Date.now() - whStart)})`);
        logger.info("Sync", `Watch history sync completed: ${whCount} play events`);
      } catch (whError) {
        if (!cancelWatch.signal.aborted) {
          // Non-fatal: don't fail the entire sync if watch history fails
          logger.error("Sync", "Watch history sync failed", { error: String(whError) });
          completedOps.push(`Watch history: failed (${formatDuration(Date.now() - whStart)})`);
        }
      } finally {
        cancelWatch.stop();
      }
      if (cancelWatch.signal.aborted) {
        await finishCancelled(server.userId);
        return;
      }
    } else {
      // The item upserts above maxed *account-scoped* metadata (the admin's
      // own views) with the stored history's counts. `syncWatchHistory`
      // normally reconciles the whole server at the end of a sync; a run that
      // skips it (the per-library fan-out from /api/sync/by-type, which defers
      // the one server-wide scan to a follow-up job) keeps that backstop here,
      // so an item whose earlier reconcile never finished is still repaired.
      // Reconciling from the *stored* history needs no server round-trip and
      // is monotonic, so it can only restore play state, never lower it.
      try {
        // The pass is server-wide: what it repairs can sit in a library of
        // another type, whose open pages must not skip their refetch.
        if ((await reconcileWatchStateFromHistory(serverId)) > 0) {
          await addServerLibraryTypes(serverId, touchedTypes);
        }
      } catch (reconcileError) {
        // Non-fatal: the next watch-history sync reconciles again.
        logger.warn("Sync", "Failed to reconcile play state from stored watch history", {
          error: String(reconcileError),
        });
      }
    }
    logHeapAndCollect("after watch history sync");

    await prisma.$queryRawUnsafe(
      `UPDATE "SyncJob" SET "status"=$1,"completedAt"=$2,"itemsProcessed"=$3,"currentLibrary"=NULL WHERE "id"=$4`,
      "COMPLETED", new Date(), processedItems, syncJob.id,
    );

    logger.info("Sync", `Sync completed for server (${processedItems} items processed)`);
    await settleDataset();
    announce("sync:completed", server.userId);
    logHeapAndCollect("sync complete");
  } catch (error) {
    let errorMessage = "Unknown error";
    if (axios.isAxiosError(error)) {
      const status = error.response?.status;
      const body = error.response?.data;
      const detail = typeof body === "string"
        ? body
        : body?.message ?? body?.Message ?? body?.title ?? body?.Title ?? (body ? JSON.stringify(body) : null);
      const url = error.config?.url;
      errorMessage = status
        ? `HTTP ${status}${url ? ` (${error.config?.method?.toUpperCase()} ${url})` : ""}: ${detail || error.message}`
        : error.message;
    } else if (error instanceof Error) {
      errorMessage = error.message;
    }

    logger.error("Sync", "Sync failed", { error: errorMessage });

    // The log keeps the full detail; the row is what /api/servers,
    // /api/sync/status and their public-API mirrors return, and the message
    // above embeds the request URL — for a Plex server, a hostname that spells
    // out its address.
    await prisma.$queryRawUnsafe(
      `UPDATE "SyncJob" SET "status"=$1,"completedAt"=$2,"error"=$3,"currentLibrary"=NULL WHERE "id"=$4`,
      "FAILED", new Date(), sanitizeErrorDetail(errorMessage) ?? "Unknown error", syncJob.id,
    );
    // A partial run still changed the dataset — settle it before the
    // announcement for the same reason as the success path.
    await settleDataset();
    if (syncUserId) announce("sync:failed", syncUserId);
    throw error;
  } finally {
    // Backstop for an exit that threw before settling (the FAILED update
    // itself, say). A no-op after any exit that already settled.
    await settleDataset();
  }
  } finally {
    endSyncRun(syncJob.id);
    releaseSyncSlot();
  }
}

/** A row the traversal did not touch — a candidate for the stale purge. */
interface StaleCandidate {
  id: string;
  ratingKey: string;
  thumbUrl: string | null;
  parentThumbUrl: string | null;
  seasonThumbUrl: string | null;
}

/**
 * The stale candidates the server confirms are gone from THIS library — the
 * only rows the purge may delete. See the call site for why "the traversal did
 * not see it" is not enough on its own.
 *
 * Gone means the server answered and said so: `isMediaItemNotFound` (the same
 * evidence the incremental sync deletes on), or an item that now lives
 * elsewhere — another library, or not the type this library stores. The
 * library comes from the item's own section (Plex) or, where items name none
 * (Jellyfin/Emby), from `resolveLibraryKey`. Anything else keeps the row: a
 * timeout, a 5xx, the circuit breaker refusing an unreachable server, a client
 * resolving nothing, a library lookup that fails or finds none. A row kept one
 * sync too long is reconciled by the next one; a row deleted wrongly takes its
 * plays and lifecycle exceptions with it for good.
 *
 * One request per candidate, at the enrichment concurrency (two for one a
 * Jellyfin/Emby server still has). A healthy sync has few candidates — what was
 * really removed since the last one — so this costs little; a mass removal
 * costs what enriching that many items would.
 */
async function confirmGoneFromLibrary(
  client: MediaServerClient,
  candidates: StaleCandidate[],
  libraryKey: string,
  libraryType: "MOVIE" | "SERIES" | "MUSIC",
  libraryTitle: string,
): Promise<StaleCandidate[]> {
  const classify = async (ratingKey: string): Promise<"gone" | "present" | "unknown"> => {
    let item: MediaMetadataItem | undefined;
    try {
      item = await client.getItemMetadata(ratingKey);
    } catch (error) {
      return isMediaItemNotFound(error) ? "gone" : "unknown";
    }
    if (!item) return "unknown";
    if (!isMediaItem(item) || !isItemForLibraryType(item, libraryType)) return "gone";
    if (item.librarySectionID != null) {
      return String(item.librarySectionID) === libraryKey ? "present" : "gone";
    }
    if (!client.resolveLibraryKey) return "present";
    try {
      const key = await client.resolveLibraryKey(ratingKey);
      if (key === null) return "unknown";
      return key === libraryKey ? "present" : "gone";
    } catch {
      return "unknown";
    }
  };

  const gone: StaleCandidate[] = [];
  let stillPresent = 0;
  let unconfirmed = 0;
  // `classify` never throws (every failure is "unknown"), so the pool runs
  // every candidate.
  const verdicts = await mapWithConcurrency(candidates, ENRICHMENT_CONCURRENCY, (candidate) =>
    classify(candidate.ratingKey),
  );
  verdicts.forEach((verdict, j) => {
    if (verdict === "gone") gone.push(candidates[j]);
    else if (verdict === "present") stillPresent++;
    else unconfirmed++;
  });
  if (stillPresent > 0) {
    logger.warn(
      "Sync",
      `Library "${libraryTitle}": kept ${stillPresent} item(s) the listing skipped but the server still has — ` +
        `the library changed while it was being read`,
    );
  }
  if (unconfirmed > 0) {
    logger.warn(
      "Sync",
      `Library "${libraryTitle}": kept ${unconfirmed} stale item(s) the server could not confirm as removed — retried next sync`,
    );
  }
  return gone;
}

/**
 * Remove the `Library` rows (and, by cascade, every item, stream, external id,
 * play, match and exception under them) for libraries the server no longer
 * reports. See the call site in `syncMediaServer` for why leaving them is a
 * lifecycle hazard. Logs each removal at WARN with the cascaded exception
 * count, as the stale-item purge does — that protection does not come back if
 * the media reappears under another library. Returns the type of each library
 * it removed, so the caller knows the dataset changed and which part of it.
 */
async function purgeVanishedLibraries(serverId: string, serverKeys: string[]): Promise<SyncLibraryType[]> {
  const vanished = await prisma.$queryRawUnsafe<{ id: string; key: string; title: string; type: SyncLibraryType }[]>(
    `SELECT "id","key","title","type"::text AS "type" FROM "Library" WHERE "mediaServerId"=$1 AND NOT ("key" = ANY($2::text[]))`,
    serverId, serverKeys,
  );
  for (const lib of vanished) {
    const items = await prisma.$queryRawUnsafe<
      { id: string; thumbUrl: string | null; parentThumbUrl: string | null; seasonThumbUrl: string | null }[]
    >(
      `SELECT "id","thumbUrl","parentThumbUrl","seasonThumbUrl" FROM "MediaItem" WHERE "libraryId"=$1`,
      lib.id,
    );
    const exceptionRows = await prisma.$queryRawUnsafe<{ count: bigint }[]>(
      `SELECT COUNT(*)::bigint AS count FROM "LifecycleException" le
         JOIN "MediaItem" mi ON mi."id" = le."mediaItemId"
        WHERE mi."libraryId"=$1`,
      lib.id,
    );
    const exceptions = Number(exceptionRows[0]?.count ?? 0);
    await invalidateCachedUrls(
      lib.id,
      items.flatMap((item) => [item.thumbUrl, item.parentThumbUrl, item.seasonThumbUrl]),
    );
    await prisma.$queryRawUnsafe(`DELETE FROM "Library" WHERE "id"=$1`, lib.id);
    // Raw SQL, which the audit trail does not see; its items and their exceptions cascade.
    await logAuditChange(
      "Library",
      `${JSON.stringify(lib.title)} [${lib.type}, ${lib.id}] deleted — no longer on the server, with ${items.length} item(s) and ${exceptions} lifecycle exception(s)`,
      { id: lib.id, key: lib.key, items: items.length, exceptions },
    );
    logger.warn(
      "Sync",
      `Library "${lib.title}" (key ${lib.key}) is no longer on the server — removed it and its ${items.length} item(s)` +
        (exceptions > 0 ? `, deleting ${exceptions} lifecycle exception(s) attached to them` : ""),
    );
  }
  return vanished.map((lib) => lib.type);
}

/**
 * Add the type of every enabled library on the server to `types`. When the
 * read fails, every type is added: over-announcing costs a refetch, while
 * leaving a type out leaves its pages showing play state the sync replaced.
 */
async function addServerLibraryTypes(serverId: string, types: Set<SyncLibraryType>): Promise<void> {
  try {
    const rows = await prisma.$queryRawUnsafe<{ type: SyncLibraryType }[]>(
      `SELECT DISTINCT "type"::text AS "type" FROM "Library" WHERE "mediaServerId"=$1 AND "enabled"=true`,
      serverId,
    );
    for (const row of rows) types.add(row.type);
  } catch {
    for (const type of ["MOVIE", "SERIES", "MUSIC"] as const) types.add(type);
  }
}

/** Shows written per transaction by `syncSeriesCast`. */
const SERIES_CAST_BATCH_SIZE = 100;

/**
 * Store the cast and crew of each show of a library, then drop the shows the
 * library no longer lists.
 *
 * `bulkListingIncomplete` (Plex): the show listing carries only part of each
 * show's cast, so a show is read on its own — only when it is new or its
 * `updatedAt` moved since it was stored. A show whose read fails keeps what is
 * stored and is tried again next sync. Otherwise (Jellyfin/Emby) the listing
 * is whole and every show is written from it.
 */
export async function syncSeriesCast(
  client: Pick<MediaServerClient, "getItemMetadata">,
  server: PeopleServer,
  libraryId: string,
  libraryTitle: string,
  shows: MediaMetadataItem[],
  bulkListingIncomplete: boolean,
): Promise<void> {
  const listed = shows.filter((show) => !!show.ratingKey);
  let inputs: ShowCastInput[];
  let failed = 0;
  if (bulkListingIncomplete) {
    const stored = await loadSeriesCastVersions(libraryId);
    const changed = listed.filter((show) => {
      if (!stored.has(show.ratingKey)) return true;
      const storedMs = stored.get(show.ratingKey);
      const showMs = show.updatedAt ? show.updatedAt * 1000 : null;
      return storedMs == null || showMs == null || storedMs !== showMs;
    });
    const results = await settleWithConcurrency(changed, ENRICHMENT_CONCURRENCY, (show) =>
      client.getItemMetadata(show.ratingKey),
    );
    inputs = [];
    for (let i = 0; i < changed.length; i++) {
      const settled = results[i];
      const detail = settled.status === "fulfilled" ? settled.value : undefined;
      if (!detail) {
        failed++;
        continue;
      }
      // The key comes from the LISTING's guids and title, which the episodes'
      // own `seriesKey` was computed from; the date from the listing too, so
      // the next sync compares like with like.
      inputs.push({
        showRatingKey: changed[i].ratingKey,
        seriesKey: seriesKeyOfShow(changed[i]),
        show: { Role: detail.Role, Director: detail.Director, Writer: detail.Writer, updatedAt: changed[i].updatedAt },
      });
    }
  } else {
    inputs = listed.map((show) => ({ showRatingKey: show.ratingKey, seriesKey: seriesKeyOfShow(show), show }));
  }

  for (let i = 0; i < inputs.length; i += SERIES_CAST_BATCH_SIZE) {
    await writeSeriesCast(server, libraryId, inputs.slice(i, i + SERIES_CAST_BATCH_SIZE));
  }
  await alignSeriesCastKeys(libraryId);
  // An empty listing is no evidence that every show is gone.
  const pruned = listed.length > 0 ? await pruneSeriesCast(libraryId, listed.map((show) => show.ratingKey)) : 0;
  if (inputs.length > 0 || pruned > 0 || failed > 0) {
    logger.info(
      "Sync",
      `Library "${libraryTitle}": cast stored for ${inputs.length} of ${listed.length} show(s)` +
        (failed > 0 ? `, ${failed} could not be read (retried next sync)` : "") +
        (pruned > 0 ? `, ${pruned} removed show(s) dropped` : ""),
    );
  }
}

/**
 * What one version's file says about itself: the per-file columns of
 * `MediaItem` (its main version's) and of `MediaItemVersion`.
 */
function fileFactsOf(media: MediaInfo | undefined) {
  const part = media?.Part?.[0];
  const streams = part?.Stream || [];
  const videoStream = streams.find((s) => s.streamType === 1);
  const audioStream = streams.find((s) => s.streamType === 2);
  return {
    resolution: resolveMediaResolution(
      media?.videoResolution,
      videoStream?.width ?? media?.width,
      videoStream?.height ?? media?.height,
    ) ?? null,
    videoWidth: videoStream?.width ?? media?.width ?? null,
    videoHeight: videoStream?.height ?? media?.height ?? null,
    videoCodec: videoStream?.codec ?? media?.videoCodec ?? null,
    videoProfile: videoStream?.profile ?? media?.videoProfile ?? null,
    videoFrameRate: media?.videoFrameRate ?? null,
    videoBitDepth: videoStream?.bitDepth ?? null,
    videoBitrate: media?.bitrate ?? null,
    videoColorPrimaries: videoStream?.colorPrimaries ?? null,
    videoColorRange: videoStream?.colorRange ?? null,
    videoChromaSubsampling: videoStream?.chromaSubsampling ?? null,
    aspectRatio: media?.aspectRatio != null ? String(media.aspectRatio) : null,
    scanType: videoStream?.scanType ?? null,
    audioCodec: audioStream?.codec ?? media?.audioCodec ?? null,
    audioChannels: audioStream?.channels ?? media?.audioChannels ?? null,
    audioProfile: detectAudioProfile(audioStream, part, part?.file ?? null),
    audioBitrate: audioStream?.bitrate ?? null,
    audioSamplingRate: audioStream?.samplingRate ?? null,
    container: media?.container ?? part?.container ?? null,
    dynamicRange: detectDynamicRange(videoStream, part?.file ?? null),
    optimizedForStreaming: part?.optimizedForStreaming ?? media?.optimizedForStreaming ?? null,
    fileSize: part?.size != null ? BigInt(Math.round(Number(part.size))) : null,
    filePath: part?.file ?? null,
    videoRangeType: videoStream?.videoRangeType ?? null,
  };
}

/** The size of every part of a version together; null when none is known. */
function versionSize(media: MediaInfo): bigint | null {
  const sizes = (media.Part ?? []).flatMap((part) => (part.size != null ? [BigInt(Math.round(Number(part.size)))] : []));
  return sizes.length > 0 ? sizes.reduce((sum, size) => sum + size, 0n) : null;
}

/** The versions of an item, main one first (`MediaItemVersion`; a track has no edition). */
function versionRowsOf(item: MediaMetadataItem, libraryType: "MOVIE" | "SERIES" | "MUSIC"): ItemVersionRow[] {
  const versions = mediaVersions(item.Media);
  return versions.map((media) => {
    const facts = fileFactsOf(media);
    return {
      edition: libraryType === "MUSIC" ? null : editionOf({
        editionTitle: item.editionTitle,
        path: facts.filePath,
        isMovie: libraryType === "MOVIE",
        several: versions.length > 1,
      }),
      name: media.title?.trim() || null,
      resolution: facts.resolution,
      videoWidth: facts.videoWidth,
      videoHeight: facts.videoHeight,
      videoCodec: facts.videoCodec,
      videoProfile: facts.videoProfile,
      videoBitDepth: facts.videoBitDepth,
      videoBitrate: facts.videoBitrate,
      dynamicRange: facts.dynamicRange,
      audioCodec: facts.audioCodec,
      audioProfile: facts.audioProfile,
      audioChannels: facts.audioChannels,
      container: facts.container,
      fileSize: versionSize(media),
      filePath: facts.filePath,
      duration: media.duration ?? item.duration ?? null,
    };
  });
}

/**
 * Build the data object for a media item upsert (shared between create and update).
 */
function buildItemData(
  item: MediaMetadataItem,
  libraryType: "MOVIE" | "SERIES" | "MUSIC",
  watchCounts: Map<string, { count: number; lastWatchedAt: number }>,
  showGenreMap?: Map<string, string[]>,
  showSummaryMap?: Map<string, string>
) {
  // Every per-file column is the main version's; the rest are `MediaItemVersion`.
  const versions = versionRowsOf(item, libraryType);
  const media = mediaVersions(item.Media)[0];
  const versionSizes = versions.flatMap((v) => (v.fileSize != null ? [v.fileSize] : []));

  const parentTitle = item.grandparentTitle ?? null;
  // Series-level show maps are keyed by the series' ratingKey (not title) so
  // shows that share a title don't collide. Match via grandparentRatingKey.
  const seriesId = item.grandparentRatingKey ?? null;
  const albumTitle = libraryType === "MUSIC" ? (item.parentTitle ?? null) : null;
  const seasonNumber = item.parentIndex ?? null;
  const episodeNumber = item.index ?? null;

  let genres = item.Genre?.map((g) => g.tag) ?? null;
  if ((!genres || genres.length === 0) && showGenreMap && seriesId) {
    genres = showGenreMap.get(seriesId) ?? null;
  }
  const directors = item.Director?.map((d) => d.tag) ?? null;
  const writers = item.Writer?.map((w) => w.tag) ?? null;
  const roles = item.Role?.map((r) => ({ tag: r.tag, role: r.role ?? null, thumb: r.thumb ?? null })) ?? null;
  const countries = item.Country?.map((c) => c.tag) ?? null;

  const metadataCount = item.viewCount ?? 0;
  const history = watchCounts.get(item.ratingKey);
  const historyCount = history?.count ?? 0;
  const playCount = Math.max(metadataCount, historyCount);
  const metadataDate = item.lastViewedAt ? item.lastViewedAt * 1000 : 0;
  const historyDate = history?.lastWatchedAt ? history.lastWatchedAt * 1000 : 0;
  const latestDate = Math.max(metadataDate, historyDate);

  return {
    title: item.title,
    year: item.year,
    summary: item.summary,
    thumbUrl: item.thumb,
    artUrl: item.art ?? null,
    parentThumbUrl: item.grandparentThumb ?? null,
    parentSummary: (showSummaryMap && seriesId ? showSummaryMap.get(seriesId) : null) ?? null,
    seasonThumbUrl: item.parentThumb ?? null,
    parentTitle,
    albumTitle,
    seasonNumber,
    episodeNumber,
    contentRating: item.contentRating ?? null,
    rating: item.rating ?? null,
    audienceRating: item.audienceRating ?? null,
    userRating: item.userRating ?? null,
    studio: item.studio ?? null,
    tagline: item.tagline ?? null,
    originalTitle: item.originalTitle ?? null,
    originallyAvailableAt: item.originallyAvailableAt
      ? new Date(item.originallyAvailableAt)
      : null,
    viewOffset: item.viewOffset ?? null,
    genres: genres && genres.length > 0 ? genres : undefined,
    directors: directors && directors.length > 0 ? directors : undefined,
    writers: writers && writers.length > 0 ? writers : undefined,
    roles: roles && roles.length > 0 ? roles : undefined,
    countries: countries && countries.length > 0 ? countries : undefined,
    ...fileFactsOf(media),
    edition: versions[0]?.edition ?? null,
    versionCount: versions.length,
    totalFileSize: versions.length > 1 && versionSizes.length > 0 ? versionSizes.reduce((sum, size) => sum + size, 0n) : null,
    duration: media?.duration ?? item.duration ?? null,
    // Enriched metadata fields
    titleSort: item.titleSort ?? item.title,
    ratingCount: item.ratingCount ?? null,
    ratingImage: item.ratingImage ?? null,
    audienceRatingImage: item.audienceRatingImage ?? null,
    ...extractExternalRatings(item),
    absoluteIndex: item.absoluteIndex ?? null,
    chapterSource: item.chapterSource ?? null,
    labels: item.Label && item.Label.length > 0 ? item.Label.map((l) => l.tag) : undefined,
    isWatchlisted: item.isWatchlisted ?? false,
    playCount,
    lastPlayedAt: playCount > 0 && latestDate > 0 ? new Date(latestDate) : null,
    addedAt: item.addedAt ? new Date(item.addedAt * 1000) : null,
  };
}
