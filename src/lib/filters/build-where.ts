import type { Prisma } from "@/generated/prisma/client";
import { RESOLUTION_DB_VALUES } from "@/lib/conditions/constants";
import { QUALITY_ORDER } from "@/lib/resolution";
import { escapeLike } from "./escape-like";
import { PROVIDER_RATING_FIELDS } from "@/lib/media/external-ratings";

/**
 * Parse a multi-select filter value. Values are pipe-separated, e.g. "4K|1080P".
 * Returns null if value is null/empty, or an array of values.
 */
function parseMulti(value: string | null): string[] | null {
  if (!value) return null;
  const vals = value.split("|").filter(Boolean);
  return vals.length > 0 ? vals : null;
}

/**
 * Parse a query param into a BigInt, returning null on any malformed input.
 * `BigInt("abc")` / `BigInt("1.5")` throw synchronously — unguarded, that
 * surfaces as an unhandled 500 on the media routes. Returns null so the caller
 * skips the clause instead.
 */
function safeBigInt(value: string | null): bigint | null {
  if (value == null || value.trim() === "") return null;
  try {
    const n = BigInt(value);
    return n < BIGINT_MIN ? BIGINT_MIN : n > BIGINT_MAX ? BIGINT_MAX : n;
  } catch {
    return null;
  }
}

/**
 * The ranges the filtered columns hold. A value outside its column's range is
 * not something Prisma or Postgres will compare against — `yearConditions=
 * gt:3000000000`, `fileSizeMin=99999999999999999999` or `addedAtMin=
 * -200000-01-01` would each fail the whole listing with a 500 — so every number
 * and date is brought into range first, in a way that keeps its meaning: a
 * bound past the end of the range matches everything or nothing, exactly as
 * it would have if the database could have compared it.
 */
export const INT_MIN = -(2 ** 31);
export const INT_MAX = 2 ** 31 - 1;
const BIGINT_MIN = -(2n ** 63n);
const BIGINT_MAX = 2n ** 63n - 1n;
/** What a Prisma DateTime round-trips as an ISO string and Postgres accepts. */
const DATE_MIN_MS = Date.parse("0001-01-01T00:00:00.000Z");
const DATE_MAX_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
const DAY_MS = 24 * 60 * 60 * 1000;

function clampInt(n: number): number {
  return Math.min(INT_MAX, Math.max(INT_MIN, n));
}

function clampDate(d: Date): Date {
  return new Date(Math.min(DATE_MAX_MS, Math.max(DATE_MIN_MS, d.getTime())));
}

interface ColumnRange {
  min: number;
  max: number;
}

const INT_RANGE: ColumnRange = { min: INT_MIN, max: INT_MAX };
// Not ±Number.MAX_VALUE: Prisma sends a float as decimal text, and the rounded
// text of MAX_VALUE is past what `double precision` accepts.
const FLOAT_RANGE: ColumnRange = { min: -1e308, max: 1e308 };

/** Parse a query param into a finite integer in the column's range, or null if not parseable. */
function safeInt(value: string | null): number | null {
  if (value == null || value.trim() === "") return null;
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? clampInt(n) : null;
}

/** Parse a query param into a valid Date in the column's range, or null for an Invalid Date. */
function safeDate(value: string | null): Date | null {
  if (value == null || value.trim() === "") return null;
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : clampDate(d);
}

/** Midnight UTC `days` days ago, never before the earliest storable date. */
function daysAgo(days: number): Date {
  const since = new Date(Math.max(DATE_MIN_MS, Date.now() - days * DAY_MS));
  since.setUTCHours(0, 0, 0, 0);
  return clampDate(since);
}

/**
 * An integer column equal to `n`: the plain value when it is in range, and a
 * filter that matches nothing when it is not — no row holds 3,000,000,000 in
 * an `integer` column.
 */
export function intEqualsFilter(n: number): number | { in: number[] } {
  return n >= INT_MIN && n <= INT_MAX ? n : { in: [] };
}

/** The filtered columns every `MediaItemVersion` row carries too. */
const VERSION_FILTER_FIELDS: ReadonlySet<string> = new Set([
  "videoCodec", "audioCodec", "container", "videoProfile", "dynamicRange", "audioProfile", "videoBitDepth", "audioChannels",
  "scanType", "videoFrameRate", "aspectRatio", "audioSamplingRate",
]);

/**
 * Build Prisma WHERE clauses from common filter search params.
 * Handles multi-select (pipe-separated), range filters, and date filters.
 *
 * `genreSpellings` (from `loadGenreSpellings`) makes the genre filter
 * case-insensitive; without it a genre matches only its exact spelling.
 *
 * `resolutionSpellings` (from `loadResolutionSpellings`) matches a resolution
 * label by every stored value `normalizeResolutionLabel` gives that label, as
 * the quality chips show it; without it a label matches only its fixed
 * spellings in `RESOLUTION_DB_VALUES` ("576" is then "Other", not "480P").
 * `resolutionOtherIncludesNull` makes "Other" also take a row with no
 * resolution — only for the series listings, whose quality chips count one as
 * Other; a movie, episode or track card shows no chip for it.
 */
export function applyCommonFilters(
  where: Prisma.MediaItemWhereInput,
  params: URLSearchParams,
  genreSpellings?: Map<string, string[]>,
  resolutionSpellings?: Map<string, string[]>,
  { resolutionOtherIncludesNull = false }: { resolutionOtherIncludesNull?: boolean } = {},
): void {
  const andClauses: Prisma.MediaItemWhereInput[] = Array.isArray(where.AND)
    ? [...where.AND]
    : where.AND
      ? [where.AND as Prisma.MediaItemWhereInput]
      : [];

  // What a file is (its resolution, codecs, size…) is asked of one VERSION at
  // a time: these clauses are built once and matched against the item's own
  // columns — its main version — or any one of its stored versions, whose
  // columns carry the same names. "4K" and "Dolby Vision" together find an
  // item with a 4K Dolby Vision version, not a 4K one beside a DV one.
  const file: Prisma.MediaItemWhereInput = {};
  const fileAnd: Prisma.MediaItemWhereInput[] = [];

  // Resolution (multi-select with standardized label mapping)
  const resolutions = parseMulti(params.get("resolution"));
  if (resolutions && resolutionSpellings) {
    const clauses = resolutions.map((label) =>
      resolutionLabelClause(label, resolutionSpellings, resolutionOtherIncludesNull),
    );
    fileAnd.push(clauses.length === 1 ? clauses[0] : { OR: clauses });
  } else if (resolutions) {
    if (resolutions.length === 1) {
      applyResolutionFilter(file, fileAnd, resolutions[0]);
    } else {
      const orClauses: Prisma.MediaItemWhereInput[] = [];
      for (const res of resolutions) {
        const dbValues = RESOLUTION_DB_VALUES[res];
        if (dbValues) {
          orClauses.push({ resolution: { in: dbValues, mode: "insensitive" } });
        } else if (res === "Other") {
          const allKnown = Object.values(RESOLUTION_DB_VALUES).flat();
          orClauses.push({
            AND: [
              { resolution: { not: null } },
              { NOT: { resolution: { in: allKnown, mode: "insensitive" } } },
            ],
          });
        }
      }
      if (orClauses.length > 0) {
        fileAnd.push({ OR: orClauses });
      }
    }
  }

  // String multi-select filters (case-insensitive contains for each).
  // `escapeLike`: `contains` is a LIKE pattern and Prisma does not escape
  // `%` / `_` / `\`, so an unescaped value is a wildcard, not a codec name
  // (the same hole as the list routes' `search` — see escape-like.ts).
  const multiContains: [string, keyof Prisma.MediaItemWhereInput][] = [
    ["videoCodec", "videoCodec"],
    ["audioCodec", "audioCodec"],
    ["container", "container"],
    ["studio", "studio"],
    ["videoProfile", "videoProfile"],
    ["scanType", "scanType"],
  ];
  for (const [param, field] of multiContains) {
    const values = parseMulti(params.get(param));
    if (values) {
      const perVersion = VERSION_FILTER_FIELDS.has(field);
      if (values.length === 1) {
        ((perVersion ? file : where) as Record<string, unknown>)[field] = { contains: escapeLike(values[0]), mode: "insensitive" };
      } else {
        (perVersion ? fileAnd : andClauses).push({
          OR: values.map((v) => ({ [field]: { contains: escapeLike(v), mode: "insensitive" } })),
        });
      }
    }
  }

  // String exact-match multi-select filters
  const multiExact: [string, keyof Prisma.MediaItemWhereInput][] = [
    ["dynamicRange", "dynamicRange"],
    ["audioProfile", "audioProfile"],
    ["contentRating", "contentRating"],
    ["videoFrameRate", "videoFrameRate"],
    ["aspectRatio", "aspectRatio"],
  ];
  for (const [param, field] of multiExact) {
    const values = parseMulti(params.get(param));
    if (values) {
      const target = (VERSION_FILTER_FIELDS.has(field) ? file : where) as Record<string, unknown>;
      if (values.length === 1) {
        target[field] = values[0];
      } else {
        target[field] = { in: values };
      }
    }
  }

  // Integer multi-select filters
  const multiInt: [string, keyof Prisma.MediaItemWhereInput][] = [
    ["videoBitDepth", "videoBitDepth"],
    ["audioChannels", "audioChannels"],
    ["audioSamplingRate", "audioSamplingRate"],
  ];
  for (const [param, field] of multiInt) {
    const values = parseMulti(params.get(param));
    if (values) {
      const parsed = values.map((v) => parseInt(v)).filter((n) => !isNaN(n));
      // An exact value no `integer` column can hold matches nothing.
      const nums = parsed.filter((n) => n >= INT_MIN && n <= INT_MAX);
      const target = (VERSION_FILTER_FIELDS.has(field) ? file : where) as Record<string, unknown>;
      if (nums.length === 1) {
        target[field] = nums[0];
      } else if (nums.length > 1 || parsed.length > 0) {
        target[field] = { in: nums };
      }
    }
  }

  // Year — multi-condition with AND/OR logic
  applyConditionFilter(where, andClauses, params, "yearConditions", "yearLogic", "year", parseInt, INT_RANGE);

  // Genre (case-insensitive match in JSON array). `array_contains` is
  // case-sensitive with no insensitive form, so each genre matches any stored
  // spelling of it — the dropdown offers one entry per genre whatever its case.
  const genreValues = parseMulti(params.get("genre"));
  if (genreValues) {
    // For multi-genre, require all genres to be present (AND)
    for (const g of genreValues) {
      const spellings = genreSpellings?.get(g.toLowerCase()) ?? [g];
      andClauses.push(
        spellings.length === 1
          ? { genres: { array_contains: spellings[0] } }
          : { OR: spellings.map((s) => ({ genres: { array_contains: s } })) },
      );
    }
  }

  // File size range (BigInt) — guard against malformed input (BigInt() throws)
  const fileSizeMin = safeBigInt(params.get("fileSizeMin"));
  const fileSizeMax = safeBigInt(params.get("fileSizeMax"));
  if (fileSizeMin != null || fileSizeMax != null) {
    file.fileSize = {};
    if (fileSizeMin != null) (file.fileSize as Record<string, bigint>).gte = fileSizeMin;
    if (fileSizeMax != null) (file.fileSize as Record<string, bigint>).lte = fileSizeMax;
  }

  // Duration range (milliseconds) — skip non-numeric input (NaN → Prisma 500)
  const durationMin = safeInt(params.get("durationMin"));
  const durationMax = safeInt(params.get("durationMax"));
  if (durationMin != null || durationMax != null) {
    file.duration = {};
    if (durationMin != null) (file.duration as Record<string, number>).gte = durationMin;
    if (durationMax != null) (file.duration as Record<string, number>).lte = durationMax;
  }

  // Play count — multi-condition with AND/OR logic
  applyConditionFilter(where, andClauses, params, "playCountConditions", "playCountLogic", "playCount", parseInt, INT_RANGE);

  // Rating — multi-condition with AND/OR logic
  applyConditionFilter(where, andClauses, params, "ratingConditions", "ratingLogic", "rating", parseFloat, FLOAT_RANGE);

  // Audience Rating — multi-condition with AND/OR logic
  applyConditionFilter(where, andClauses, params, "audienceRatingConditions", "audienceRatingLogic", "audienceRating", parseFloat, FLOAT_RANGE);

  // Each provider's score from Plex (IMDb, TMDB, Rotten Tomatoes), 0–10
  for (const field of PROVIDER_RATING_FIELDS) {
    applyConditionFilter(where, andClauses, params, `${field}Conditions`, `${field}Logic`, field, parseFloat, FLOAT_RANGE);
  }

  // Video Bitrate — multi-condition with AND/OR logic
  applyConditionFilter(file, fileAnd, params, "videoBitrateConditions", "videoBitrateLogic", "videoBitrate", parseInt, INT_RANGE);

  // Audio Bitrate — multi-condition with AND/OR logic
  applyConditionFilter(file, fileAnd, params, "audioBitrateConditions", "audioBitrateLogic", "audioBitrate", parseInt, INT_RANGE);

  // Edition — an exact value of the item's own or of one of its versions
  const editions = parseMulti(params.get("edition"));
  if (editions) file.edition = editions.length === 1 ? editions[0] : { in: editions };

  if (fileAnd.length > 0) file.AND = fileAnd;
  if (Object.keys(file).length > 0) {
    andClauses.push({ OR: [file, { versions: { some: file as Prisma.MediaItemVersionWhereInput } }] });
  }

  // Whether the item holds more than one version. A row not counted yet is neither.
  const multipleVersions = params.get("multipleVersions");
  if (multipleVersions === "true") where.versionCount = { gt: 1 };
  else if (multipleVersions === "false") where.versionCount = { lte: 1 };

  // Last played date — supports date range or "days ago"
  const lastPlayedAtDays = params.get("lastPlayedAtDays");
  const lastPlayedAtMin = params.get("lastPlayedAtMin");
  const lastPlayedAtMax = params.get("lastPlayedAtMax");
  if (lastPlayedAtDays) {
    const days = parseInt(lastPlayedAtDays);
    if (!isNaN(days) && days > 0) {
      where.lastPlayedAt = { gte: daysAgo(days) };
    }
  } else {
    const minDate = safeDate(lastPlayedAtMin);
    const maxDate = safeDate(lastPlayedAtMax);
    if (minDate || maxDate) {
      where.lastPlayedAt = {};
      if (minDate) (where.lastPlayedAt as Record<string, Date>).gte = minDate;
      if (maxDate) {
        maxDate.setUTCHours(23, 59, 59, 999);
        (where.lastPlayedAt as Record<string, Date>).lte = maxDate;
      }
    }
  }

  // Added date — supports date range or "days ago"
  const addedAtDays = params.get("addedAtDays");
  const addedAtMin = params.get("addedAtMin");
  const addedAtMax = params.get("addedAtMax");
  if (addedAtDays) {
    const days = parseInt(addedAtDays);
    if (!isNaN(days) && days > 0) {
      where.addedAt = { gte: daysAgo(days) };
    }
  } else {
    const minDate = safeDate(addedAtMin);
    const maxDate = safeDate(addedAtMax);
    if (minDate || maxDate) {
      where.addedAt = {};
      if (minDate) (where.addedAt as Record<string, Date>).gte = minDate;
      if (maxDate) {
        maxDate.setUTCHours(23, 59, 59, 999);
        (where.addedAt as Record<string, Date>).lte = maxDate;
      }
    }
  }

  // Release date — supports date range or "days ago"
  const originallyAvailableAtDays = params.get("originallyAvailableAtDays");
  const originallyAvailableAtMin = params.get("originallyAvailableAtMin");
  const originallyAvailableAtMax = params.get("originallyAvailableAtMax");
  if (originallyAvailableAtDays) {
    const days = parseInt(originallyAvailableAtDays);
    if (!isNaN(days) && days > 0) {
      where.originallyAvailableAt = { gte: daysAgo(days) };
    }
  } else {
    const minDate = safeDate(originallyAvailableAtMin);
    const maxDate = safeDate(originallyAvailableAtMax);
    if (minDate || maxDate) {
      where.originallyAvailableAt = {};
      if (minDate) (where.originallyAvailableAt as Record<string, Date>).gte = minDate;
      if (maxDate) {
        maxDate.setUTCHours(23, 59, 59, 999);
        (where.originallyAvailableAt as Record<string, Date>).lte = maxDate;
      }
    }
  }

  // Boolean: isWatchlisted
  const isWatchlisted = params.get("isWatchlisted");
  if (isWatchlisted === "true") {
    where.isWatchlisted = true;
  } else if (isWatchlisted === "false") {
    where.isWatchlisted = false;
  }

  // Stream-based relation filters (audio language, subtitle language, stream codec)
  // Note: Prisma's `in` doesn't support `mode: "insensitive"`, so we use OR + equals.
  // An insensitive `equals` compiles to ILIKE, so the value is escaped like any
  // other LIKE pattern: unescaped, `?audioLanguage=%` matched every item with an
  // audio language and `Engl_sh` matched "English" (see escape-like.ts).
  const audioLanguages = parseMulti(params.get("audioLanguage"));
  if (audioLanguages) {
    if (audioLanguages.length === 1) {
      andClauses.push({
        streams: {
          some: {
            streamType: 2,
            language: { equals: escapeLike(audioLanguages[0]), mode: "insensitive" },
          },
        },
      });
    } else {
      andClauses.push({
        OR: audioLanguages.map((l) => ({
          streams: {
            some: {
              streamType: 2,
              language: { equals: escapeLike(l), mode: "insensitive" },
            },
          },
        })),
      });
    }
  }

  const subtitleLanguages = parseMulti(params.get("subtitleLanguage"));
  if (subtitleLanguages) {
    if (subtitleLanguages.length === 1) {
      andClauses.push({
        streams: {
          some: {
            streamType: 3,
            language: { equals: escapeLike(subtitleLanguages[0]), mode: "insensitive" },
          },
        },
      });
    } else {
      andClauses.push({
        OR: subtitleLanguages.map((l) => ({
          streams: {
            some: {
              streamType: 3,
              language: { equals: escapeLike(l), mode: "insensitive" },
            },
          },
        })),
      });
    }
  }

  const streamAudioCodecs = parseMulti(params.get("streamAudioCodec"));
  if (streamAudioCodecs) {
    if (streamAudioCodecs.length === 1) {
      andClauses.push({
        streams: {
          some: {
            streamType: 2,
            codec: { contains: escapeLike(streamAudioCodecs[0]), mode: "insensitive" },
          },
        },
      });
    } else {
      andClauses.push({
        OR: streamAudioCodecs.map((c) => ({
          streams: {
            some: {
              streamType: 2,
              codec: { contains: escapeLike(c), mode: "insensitive" },
            },
          },
        })),
      });
    }
  }

  // Apply accumulated AND clauses
  if (andClauses.length > 0) {
    where.AND = andClauses;
  }
}

/**
 * Convert a comparison operator string to a Prisma filter object.
 */
/** Matches no row: what an impossible comparison (`year = 3000000000`) is. */
const MATCH_NOTHING = { in: [] as number[] };

function comparisonOpToFilter(
  value: number,
  op: string,
  range: ColumnRange,
): number | Record<string, number | number[]> {
  // A bound past the column's range: everything on one side, nothing on the
  // other (see INT_MIN) — never a value the database refuses to compare.
  if (value > range.max) {
    return op === "lt" || op === "lte" ? { lte: range.max } : MATCH_NOTHING;
  }
  if (value < range.min) {
    return op === "gt" || op === "gte" ? { gte: range.min } : MATCH_NOTHING;
  }
  switch (op) {
    case "gt": return { gt: value };
    case "lt": return { lt: value };
    case "gte": return { gte: value };
    case "lte": return { lte: value };
    case "eq":
    default: return value;
  }
}

/**
 * Parse and apply multi-condition comparison filters (e.g. "gte:2020|lte:2024").
 * Conditions are pipe-separated `op:value` pairs combined with AND or OR logic.
 */
function applyConditionFilter(
  where: Prisma.MediaItemWhereInput,
  andClauses: Prisma.MediaItemWhereInput[],
  params: URLSearchParams,
  conditionsKey: string,
  logicKey: string,
  field: keyof Prisma.MediaItemWhereInput,
  parse: (v: string) => number,
  range: ColumnRange,
): void {
  const raw = params.get(conditionsKey);
  if (!raw) return;

  const logic = params.get(logicKey) ?? "and";
  const parts = raw.split("|").filter(Boolean);
  const conditions: { op: string; value: number }[] = [];

  for (const part of parts) {
    const idx = part.indexOf(":");
    if (idx === -1) {
      const num = parse(part);
      if (!isNaN(num)) conditions.push({ op: "eq", value: num });
    } else {
      const op = part.slice(0, idx);
      const num = parse(part.slice(idx + 1));
      if (!isNaN(num)) conditions.push({ op, value: num });
    }
  }

  if (conditions.length === 0) return;

  if (conditions.length === 1) {
    (where as Record<string, unknown>)[field] = comparisonOpToFilter(conditions[0].value, conditions[0].op, range);
    return;
  }

  // Multiple conditions: combine with AND or OR
  const clauseList = conditions.map((c) => ({
    [field]: comparisonOpToFilter(c.value, c.op, range),
  }));

  if (logic === "or") {
    andClauses.push({ OR: clauseList });
  } else {
    // AND — push each condition individually
    for (const clause of clauseList) {
      andClauses.push(clause);
    }
  }
}

const AZ_LETTERS = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i));

/**
 * Apply a "starts with" alphabetical filter to a Prisma WHERE clause.
 * - Letters A-Z: filter by case-insensitive startsWith
 * - "#": filter to items NOT starting with any letter A-Z (numbers, special chars)
 */
export function applyStartsWithFilter(
  where: Prisma.MediaItemWhereInput,
  field: "title" | "parentTitle",
  startsWith: string,
): void {
  if (startsWith === "#") {
    const andClauses: Prisma.MediaItemWhereInput[] = Array.isArray(where.AND)
      ? [...where.AND]
      : where.AND
        ? [where.AND as Prisma.MediaItemWhereInput]
        : [];
    andClauses.push({
      NOT: {
        OR: AZ_LETTERS.map((l) => ({ [field]: { startsWith: l, mode: "insensitive" as const } })),
      },
    });
    where.AND = andClauses;
  } else {
    // Merge with existing field filter if present (e.g. parentTitle: { not: null }).
    // The value is a LIKE prefix: the UI only ever sends A-Z, but the public API
    // can send `%` or `_`, which unescaped would match every title.
    const existing = where[field];
    if (existing && typeof existing === "object" && !Array.isArray(existing)) {
      (where as Record<string, unknown>)[field] = {
        ...existing,
        startsWith: escapeLike(startsWith),
        mode: "insensitive",
      };
    } else {
      (where as Record<string, unknown>)[field] = { startsWith: escapeLike(startsWith), mode: "insensitive" };
    }
  }
}

const RESOLUTION_LABELS = new Set<string>(QUALITY_ORDER);

/**
 * Rows whose resolution carries `label` by `normalizeResolutionLabel`, given
 * the stored values grouped by label. With `otherIncludesNull`, "Other" also
 * takes a row with no resolution, as the series quality chips count it. A
 * value that is not a label at all is matched as a stored value.
 */
function resolutionLabelClause(
  label: string,
  spellings: Map<string, string[]>,
  otherIncludesNull: boolean,
): Prisma.MediaItemWhereInput {
  const values = spellings.get(label) ?? (RESOLUTION_LABELS.has(label) ? [] : [label]);
  return label === "Other" && otherIncludesNull
    ? { OR: [{ resolution: { in: values } }, { resolution: null }] }
    : { resolution: { in: values } };
}

function applyResolutionFilter(
  where: Prisma.MediaItemWhereInput,
  andClauses: Prisma.MediaItemWhereInput[],
  resolution: string
): void {
  const dbValues = RESOLUTION_DB_VALUES[resolution];
  if (dbValues) {
    where.resolution = { in: dbValues, mode: "insensitive" };
  } else if (resolution === "Other") {
    const allKnown = Object.values(RESOLUTION_DB_VALUES).flat();
    andClauses.push(
      { resolution: { not: null } },
      { NOT: { resolution: { in: allKnown, mode: "insensitive" } } }
    );
  } else {
    where.resolution = resolution;
  }
}
