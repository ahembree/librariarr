/** Canonical display order for resolution labels (highest → lowest). */
export const QUALITY_ORDER = ["4K", "1080P", "720P", "480P", "SD", "Other"] as const;

/**
 * Standard resolution labels used throughout the app for display.
 */
const RESOLUTION_LABELS: Record<string, string> = {
  "4k": "4K",
  "2160": "4K",
  "2160p": "4K",
  "1080": "1080P",
  "1080p": "1080P",
  "720": "720P",
  "720p": "720P",
  "480": "480P",
  "480p": "480P",
  "360": "SD",
  "360p": "SD",
  sd: "SD",
};

/**
 * Normalizes a raw resolution string to a standard display label.
 * Handles both standard values ("1080", "4k") and non-standard pixel heights
 * ("1024p", "872p", "536p") by mapping to the nearest standard resolution.
 *
 * Its height cut-offs (2000 / 900 / 600 / 300) are deliberately NOT those of
 * `DIMENSION_TIERS` (2000 / 1000 / 700 / 450), which decide the stored value:
 * this one labels raw strings such as a session's or Tracearr record's
 * `videoResolution`, so a raw "960" reads 1080P here while a synced 1280x960
 * file is stored as "720". Align the two deliberately, with `resolutionLabelSql`.
 *
 * Returns: "4K", "1080P", "720P", "480P", "SD", or "Other"
 */
export function normalizeResolutionLabel(resolution: string | null | undefined): string {
  if (!resolution) return "Other";
  const lower = resolution.toLowerCase().replace("p", "");
  const known = RESOLUTION_LABELS[lower];
  if (known) return known;

  // Handle non-standard numeric resolutions (e.g., "1024", "872", "536")
  const height = parseInt(lower, 10);
  if (!isNaN(height)) {
    if (height >= 2000) return "4K";
    if (height >= 900) return "1080P";
    if (height >= 600) return "720P";
    if (height >= 300) return "480P";
    return "SD";
  }

  return "Other";
}

/**
 * Maps raw video dimensions to Plex-compatible resolution labels for DB storage.
 * Each dimension is classified on its own and the HIGHER tier wins, so aspect
 * ratio can never demote a file: a 2.40:1 1080p film (1920x800) is 1080 by its
 * width, a 3840x1600 scope 4K is 4k by its width, and a tall/narrow 2160p file
 * (2880x2160) is 4k by its height. A missing (or 0) dimension is ignored.
 *
 * The height cut-offs sit just under each standard height so 4:3 content keeps
 * the tier Plex gives it: 1280x960 is 720 and 512x384 is sd, as Plex labels
 * them (cut-offs of 900 and 300 made them 1080 and 480).
 *
 * Tiers: 4k (height >= 2000 or width >= 3000), 1080 (>= 1000 / >= 1600),
 * 720 (>= 700 / >= 1000), 480 (>= 450 / >= 600), else sd.
 *
 * Returns: "4k", "1080", "720", "480", "sd", or undefined
 */
export function normalizeResolutionFromDimensions(
  width?: number,
  height?: number
): string | undefined {
  const w = width || 0;
  const h = height || 0;
  if (!w && !h) return undefined;
  for (const tier of DIMENSION_TIERS) {
    if (h >= tier.minHeight || w >= tier.minWidth) return tier.label;
  }
  return "sd";
}

/** One tier of `normalizeResolutionFromDimensions`, highest first; below the last is "sd". */
export interface DimensionTier {
  label: "4k" | "1080" | "720" | "480";
  minHeight: number;
  minWidth: number;
}

/**
 * The cut-offs `normalizeResolutionFromDimensions` uses. Shared with the SQL
 * that recognises rows it would store differently (`src/lib/system-fixes/run.ts`).
 */
export const DIMENSION_TIERS: readonly DimensionTier[] = [
  { label: "4k", minHeight: 2000, minWidth: 3000 },
  { label: "1080", minHeight: 1000, minWidth: 1600 },
  { label: "720", minHeight: 700, minWidth: 1000 },
  { label: "480", minHeight: 450, minWidth: 600 },
];

/** Plex `videoResolution` spellings with a fixed tier (lower-cased, trimmed). */
const SERVER_RESOLUTION_LABELS: Record<string, string> = {
  "8k": "4k",
  "4k": "4k",
  uhd: "4k",
  sd: "sd",
};

/**
 * Normalizes a media server's own resolution label (Plex `Media.videoResolution`:
 * "4k", "1080", "720", "576", "480", "sd", or a bare pixel height such as
 * "2160" / "1080p" / "1080i") to the stored format. Numeric labels are read as
 * a height with the same tiers as `normalizeResolutionFromDimensions` ("576" →
 * "480", "360" → "sd"). Anything else is unrecognised.
 *
 * The numeric labels Plex sends (480, 576, 720, 1080, 2160) land in the same
 * tier under the first height cut-offs (900 / 600 / 300) and the current ones,
 * so no stored row needs migrating for them. A numeric label from 300 to 449
 * ("360") was stored as "480" by the first cut-offs and is "sd" now; a row
 * holding one keeps "480" until a full sync re-reads the item.
 *
 * Returns: "4k", "1080", "720", "480", "sd", or undefined
 */
export function normalizeServerResolutionLabel(
  label: string | number | null | undefined
): string | undefined {
  if (label == null) return undefined;
  const lower = String(label).trim().toLowerCase();
  if (!lower) return undefined;
  const known = SERVER_RESOLUTION_LABELS[lower];
  if (known) return known;
  const match = /^(\d+)[pi]?$/.exec(lower);
  if (!match) return undefined;
  const height = parseInt(match[1], 10);
  if (!height) return undefined;
  return normalizeResolutionFromDimensions(undefined, height);
}

/**
 * The resolution stored for a media version: the server's own label when it
 * is present and recognised, else the dimensions, else the raw label as given.
 * Shared by the sync and `PlexClient.getItemMediaResolutions` so the stored
 * value and the transcode manager's per-version lookup agree.
 */
export function resolveMediaResolution(
  label: string | number | null | undefined,
  width?: number | null,
  height?: number | null
): string | undefined {
  return (
    normalizeServerResolutionLabel(label) ??
    normalizeResolutionFromDimensions(width ?? undefined, height ?? undefined) ??
    (label != null && String(label).trim() ? String(label) : undefined)
  );
}

/**
 * SQL twin of `normalizeResolutionLabel()` for raw aggregate queries.
 *
 * `expr` is the column expression to label (e.g. `mi.resolution`). It
 * mirrors the TS function step for step — lower-case, drop the FIRST `p`,
 * look the result up, else read the leading digits the way `parseInt` does
 * (`"1080i"` → 1080, `"abc"` → none) — because two hand-copied CASEs used to
 * live in the series routes and drifted from it and from each other (one had
 * 1080/720/480 cut-offs against the helper's 900/600/300, so a show's chips
 * disagreed with its seasons'). `tests/integration/media/resolution-label-sql.test.ts`
 * runs this CASE against the TS function over the same inputs. Like the TS
 * function, its numeric cut-offs differ from the stored-value `DIMENSION_TIERS`.
 */
export function resolutionLabelSql(expr: string): string {
  // LOWER + first-`p` removal, as `resolution.toLowerCase().replace("p", "")`.
  const key = `regexp_replace(LOWER(${expr}), 'p', '')`;
  // Leading digits after optional whitespace, as `parseInt` reads them; capped
  // so the cast cannot overflow.
  const height = `CAST(LEFT(substring(${key} from '^\\s*([0-9]+)'), 15) AS BIGINT)`;
  return `CASE
    WHEN ${expr} IS NULL OR ${expr} = '' THEN 'Other'
    WHEN ${key} IN ('4k', '2160') THEN '4K'
    WHEN ${key} = '1080' THEN '1080P'
    WHEN ${key} = '720' THEN '720P'
    WHEN ${key} = '480' THEN '480P'
    WHEN ${key} IN ('360', 'sd') THEN 'SD'
    WHEN ${key} ~ '^\\s*[0-9]' THEN
      CASE
        WHEN ${height} >= 2000 THEN '4K'
        WHEN ${height} >= 900 THEN '1080P'
        WHEN ${height} >= 600 THEN '720P'
        WHEN ${height} >= 300 THEN '480P'
        ELSE 'SD'
      END
    ELSE 'Other'
  END`;
}
