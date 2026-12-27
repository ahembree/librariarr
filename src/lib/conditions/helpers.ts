import { CONDITION_FIELDS } from "./fields";
import { isNonNullableNonTextField } from "./field-metadata";
import { CONDITION_OPERATORS } from "./operators";
import { STREAM_QUERY_FIELDS, isStreamQueryGroup } from "./stream-query";
import type { Condition, ConditionGroup, ConditionFieldType } from "./types";
import { USER_LAST_PLAYED_FIELD } from "./user-last-played";
import { REQUESTER_EPISODE_PERCENT_FIELD, REQUESTER_WATCHED_FIELD, isRequesterWatchField } from "./requester-watch";
import { CREDIT_FIELD_OPERATORS, SERIES_CAST_FIELD, isCreditField } from "./credit-fields";

// ─── Field-set predicates ────────────────────────────────────────────────

const ARR_FIELD_VALUES = new Set(
  CONDITION_FIELDS.filter((f) => f.requiresArr).map((f) => f.value),
);
const SEERR_FIELD_VALUES = new Set(
  CONDITION_FIELDS.filter((f) => f.requiresSeerr).map((f) => f.value),
);
const SERIES_AGGREGATE_FIELD_VALUES = new Set(
  CONDITION_FIELDS.filter((f) => f.isSeriesAggregate).map((f) => f.value),
);
const EPISODE_LEVEL_FIELD_VALUES = new Set(
  CONDITION_FIELDS.filter((f) => f.episodeLevel).map((f) => f.value),
);
const STREAM_FIELD_VALUES = new Set([
  "audioLanguage",
  "subtitleLanguage",
  "streamAudioCodec",
  "audioStreamCount",
  "subtitleStreamCount",
]);
const CROSS_SYSTEM_FIELD_VALUES = new Set([
  "serverCount",
  "matchedByRuleSet",
  "hasPendingAction",
]);
const ENUMERABLE_FIELD_VALUES = new Set(
  [...CONDITION_FIELDS, ...STREAM_QUERY_FIELDS]
    .filter((f) => f.enumerable)
    .map((f) => f.value),
);

export function isArrField(field: string): boolean {
  return ARR_FIELD_VALUES.has(field);
}

export function isSeerrField(field: string): boolean {
  return SEERR_FIELD_VALUES.has(field);
}

export function isExternalField(field: string): boolean {
  return isArrField(field) || isSeerrField(field);
}

export function isStreamField(field: string): boolean {
  return STREAM_FIELD_VALUES.has(field);
}

export function isCrossSystemField(field: string): boolean {
  return CROSS_SYSTEM_FIELD_VALUES.has(field);
}

export function isSeriesAggregateField(field: string): boolean {
  return SERIES_AGGREGATE_FIELD_VALUES.has(field);
}

/** Per-episode fields (`episodeLevel` in the registry): Season Number, Episode Number, Seasons Behind Latest. */
export function isEpisodeLevelField(field: string): boolean {
  return EPISODE_LEVEL_FIELD_VALUES.has(field);
}

/**
 * The value a per-episode field reads on an in-memory row: the row's own on a
 * SERIES row (or a record that does not say its type), NULL on anything else —
 * a music track keeps its disc and track numbers in the season/episode
 * columns. Phase 1's twin is `episodeNumberHandler` (where-builder.ts).
 */
export function episodeLevelValue(item: Record<string, unknown>, field: string): unknown {
  if (item.type !== undefined && item.type !== "SERIES") return null;
  return item[field];
}

/**
 * A field is "enumerable" when its values are drawn from a known/finite set
 * (e.g. quality profile names, codecs, languages). The builder shows a
 * multi-select dropdown for `contains` / `notContains` on these fields, so
 * the engine MUST treat those operators as list-membership (exact match
 * against any selected value) rather than substring search — otherwise
 * selecting "Default" would also match "Default New".
 */
export function isEnumerableField(field: string): boolean {
  return ENUMERABLE_FIELD_VALUES.has(field);
}

// ─── Operator validity ──────────────────────────────────────────────────

const ALL_FIELD_TYPE_MAP = new Map<string, ConditionFieldType>(
  [...CONDITION_FIELDS, ...STREAM_QUERY_FIELDS].map((f) => [f.value, f.type]),
);

const OPERATOR_TYPE_MAP = new Map<string, ReadonlySet<ConditionFieldType>>(
  CONDITION_OPERATORS.map((o) => [o.value, new Set(o.types)]),
);

/**
 * Whether the given operator is applicable to the given field, based on the
 * operator/field type registries. Returns false when either is unknown or
 * the operator's allowed types do not include the field's type. The rule
 * engines call this at every evaluator entry point to short-circuit unknown
 * or mismatched rules to "match nothing" — otherwise `default: result = false`
 * in an operator switch would be vacuously flipped to true by negate=true and
 * sweep the library.
 *
 * Note: cross-system, stream-count, hasExternalId, and watchlisted fields
 * are evaluated outside the standard switch flow and are explicitly excluded
 * from this check (the engines handle them in branches that exit before the
 * negate flip).
 */
export function isOperatorApplicable(operator: string, field: string): boolean {
  const fieldType = ALL_FIELD_TYPE_MAP.get(field);
  if (!fieldType) return false;
  const types = OPERATOR_TYPE_MAP.get(operator);
  if (!types) return false;
  if (types.has(fieldType)) return true;
  // isNull / isNotNull are useful for nullable booleans too (e.g.
  // arrQualityCutoffMet, arrEnded). The operator registry omits boolean
  // from their type list to keep the rule builder UI tidy, but the engine
  // supports them via the field-specific null-check branches.
  if ((operator === "isNull" || operator === "isNotNull") && fieldType === "boolean") {
    return true;
  }
  return false;
}

/**
 * Phase-2 fields whose value is always present and has no meaningful "empty"
 * reading: `foundInArr` is a presence check; `arrMonitored` /
 * `seerrRequested` / `seerrRequestCount` are non-nullable in `ArrMetadata` /
 * `SeerrMetadata`; `serverCount` / `hasPendingAction` are always populated by
 * the cross-system enrichment; Watched by Requester matches nothing where it
 * has no answer. The engine evaluates isNull / isNotNull on
 * them to the trivial UNSATISFIABLE / MATCH_ALL result (so saved rules stay
 * well-defined), but offering the operators in the builder would only produce
 * a useless — and, on a destructive rule set, dangerous — "matches
 * everything" clause. This is the Phase-2 counterpart to
 * isNonNullableNonTextField below, which covers the Prisma columns.
 *
 * The nullable Arr booleans (`arrQualityCutoffMet`, `arrEnded`,
 * `arrHasUnaired`) are deliberately NOT here — "Arr didn't report a value"
 * is a real question for them. Neither are the list-shaped fields (`arrTag`,
 * `seerrRequestedBy`, `matchedByRuleSet`), where "is empty" means "carries no
 * tags / no requesters / matched by no rule set", nor `arrQualityProfile`,
 * which follows the non-nullable-String empty-string convention.
 */
const ALWAYS_PRESENT_PHASE2_FIELDS = new Set([
  "foundInArr",
  "arrMonitored",
  "seerrRequested",
  "seerrRequestCount",
  REQUESTER_WATCHED_FIELD,
  REQUESTER_EPISODE_PERCENT_FIELD,
  "serverCount",
  "hasPendingAction",
]);

/**
 * UI-level operator filter. Defers to isOperatorApplicable for type checking,
 * then hides isNull / isNotNull when the field is non-nullable AND not a String
 * — for those columns the engine correctly returns UNSATISFIABLE/MATCH_ALL,
 * which is technically right but produces a useless rule ("Play Count Is Empty"
 * always matches 0, "Is Not Empty" always matches all). The rule builder uses
 * this to omit those operators from the dropdown; the engine still accepts
 * them if a rule somehow contains one (e.g. from a saved rule pre-dating this
 * filter), it just returns the trivial result.
 *
 * Non-nullable String fields (title) keep isNull/isNotNull because the engine
 * substitutes empty-string semantics — "Title Is Empty" is a meaningful query.
 */
export function isOperatorVisible(operator: string, field: string): boolean {
  if (!isOperatorApplicable(operator, field)) return false;
  // A people criterion names a person, never text: it is or is not credited.
  if (isCreditField(field)) return CREDIT_FIELD_OPERATORS.has(operator);
  if (
    (operator === "isNull" || operator === "isNotNull") &&
    (isNonNullableNonTextField(field) || ALWAYS_PRESENT_PHASE2_FIELDS.has(field))
  ) {
    return false;
  }
  return true;
}

const VALUELESS_OPERATORS = new Set(["isNull", "isNotNull"]);

/** Strict numeric-string parser. Rejects "", "  ", "5abc" etc. — JS's
 * `Number("")` coerces to 0 and `Number.isFinite(0)` is true, which would
 * leak an empty `between` half (e.g. `"5,"`) past a naive check and produce
 * an always-false `between(5, 0)` clause that negate=true would flip to
 * match-all. */
function isStrictFiniteNumeric(input: string): boolean {
  if (input.trim() === "") return false;
  const n = Number(input);
  // Magnitude cap: unit conversions multiply user input (MB→bytes ×2^20),
  // and a finite-but-huge value like 1.7e308 overflows to Infinity, which
  // BigInt() then throws on — crashing the whole evaluation run.
  return Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER;
}

/**
 * Whether the rule's value is well-formed for the given field/operator combo.
 * Returns false when the value cannot be meaningfully compared — e.g.
 * `playCount > "abc"` yields `> NaN`, which is false for every item but
 * which negate=true would then flip to true (sweeping the library).
 *
 * Validity rules:
 *  - `isNull`/`isNotNull` ignore value → always valid.
 *  - `between` requires `"a,b"` with both halves valid for the field type.
 *  - Numeric fields require finite numbers (rejects NaN / "abc" / "").
 *  - Date fields require a parseable date (`inLastDays`/`notInLastDays`
 *    expect a non-negative number of days).
 *  - Boolean fields require the literal `"true"`/`"false"`.
 *  - Text fields accept any string — text comparisons can't go vacuous.
 */
export function isValueValidForRule(
  operator: string,
  value: string | number,
  field: string,
): boolean {
  if (VALUELESS_OPERATORS.has(operator)) return true;
  const fieldType = ALL_FIELD_TYPE_MAP.get(field);
  if (!fieldType) return false;
  const strValue = String(value);
  if (operator === "between") {
    const parts = strValue.split(",");
    if (parts.length !== 2) return false;
    if (fieldType === "number") {
      if (!isStrictFiniteNumeric(parts[0]) || !isStrictFiniteNumeric(parts[1])) return false;
      // Inverted ranges (min > max) are always-false clauses, which
      // negate=true would flip into match-everything — reject as malformed
      // so both phases treat the rule as dead (bypassing negate).
      return Number(parts[0]) <= Number(parts[1]);
    }
    if (fieldType === "date") {
      if (parts[0].trim() === "" || parts[1].trim() === "") return false;
      const from = new Date(parts[0]).getTime();
      const to = new Date(parts[1]).getTime();
      if (isNaN(from) || isNaN(to)) return false;
      return from <= to;
    }
    return false;
  }
  if (fieldType === "number") {
    return isStrictFiniteNumeric(strValue);
  }
  if (fieldType === "date") {
    if (operator === "inLastDays" || operator === "notInLastDays") {
      if (!isStrictFiniteNumeric(strValue)) return false;
      return Number(strValue) >= 0;
    }
    return strValue !== "" && !isNaN(new Date(strValue).getTime());
  }
  if (fieldType === "boolean") {
    const lower = strValue.toLowerCase();
    return lower === "true" || lower === "false";
  }
  // text — any string is comparable
  return true;
}

/**
 * Pre-negate Phase 2 result for a NULL (or absent) column value, mirroring
 * the Phase 1 clause shapes exactly:
 *
 *  - `isNull` → true, `isNotNull` → false (literal NULL checks).
 *  - Negative-shaped operators (`notEquals`, `notContains`,
 *    `notMatchesWildcard`) are `withNullSafety`-wrapped in Phase 1
 *    (`OR field IS NULL`), so NULL rows always match them.
 *  - Every positive predicate (equals, ordered comparisons, between,
 *    contains, matchesWildcard, date operators including `notInLastDays`,
 *    which is positive-shaped `< cutoff`) is `applyNegateNullable`-wrapped:
 *    NULL rows never match unless the rule itself is negated — which the
 *    caller applies AFTER this result.
 *
 * Phase 2 evaluators must use this instead of coercing NULL to 0/"" and
 * comparing: coerced comparisons make predicates like `lessThan` or
 * `equals 0` spuriously TRUE for missing values, diverging from the SQL.
 */
export function nullValueResult(operator: string): boolean {
  return (
    operator === "isNull" ||
    operator === "notEquals" ||
    operator === "notContains" ||
    operator === "notMatchesWildcard"
  );
}

// Non-nullable field metadata lives in ./field-metadata.ts. Re-exported here
// for backward compatibility with existing imports.
export { isNonNullableField } from "./field-metadata";

// Stable arrays for callers that need to enumerate
export const ARR_FIELDS = Array.from(ARR_FIELD_VALUES);
export const SEERR_FIELDS = Array.from(SEERR_FIELD_VALUES);
export const SERIES_AGGREGATE_FIELDS = Array.from(SERIES_AGGREGATE_FIELD_VALUES);
export const EPISODE_LEVEL_FIELDS: ReadonlySet<string> = EPISODE_LEVEL_FIELD_VALUES;
export const STREAM_FIELDS = Array.from(STREAM_FIELD_VALUES);
export const CROSS_SYSTEM_FIELDS = CROSS_SYSTEM_FIELD_VALUES;

// Constant field names used by both engines for direct comparison
export const GENRE_FIELD = "genre";
export const LABELS_FIELD = "labels";
export const COUNTRY_FIELD = "country";
export const EXTERNAL_ID_FIELD = "hasExternalId";
/**
 * Seasons Behind Latest: computed from the show's newest season in the
 * episode's library (`attachSeasonsBehindLatest`, episode-fields.ts), so it has
 * no column and is evaluated only in Phase 2.
 */
export const SEASONS_BEHIND_LATEST_FIELD = "seasonsBehindLatest";

// ─── Tree walkers ────────────────────────────────────────────────────────

/**
 * Whether any ENABLED rule in the tree satisfies `visitRule`, or any enabled
 * group satisfies `visitGroup`. A disabled group is skipped whole, sub-groups
 * included — the one walk every `has*Rules` gate shares, so a gate cannot
 * read a disabled rule differently from the engines (both phases skip them).
 */
export function anyEnabled(
  groups: ConditionGroup[],
  visitRule: (rule: Condition) => boolean,
  visitGroup?: (group: ConditionGroup) => boolean,
): boolean {
  for (const group of groups) {
    if (group.enabled === false) continue;
    if (visitGroup?.(group)) return true;
    if (group.rules.some((r) => r.enabled !== false && visitRule(r))) return true;
    if (group.groups?.length && anyEnabled(group.groups, visitRule, visitGroup)) return true;
  }
  return false;
}

function anyRuleMatches(
  groups: ConditionGroup[],
  predicate: (field: string) => boolean,
): boolean {
  return anyEnabled(groups, (r) => predicate(r.field));
}

/** At least one enabled rule anywhere — a rule set without one would match everything. */
export function hasActiveRules(groups: ConditionGroup[]): boolean {
  return anyEnabled(groups, () => true);
}

/** Wildcard operators on a library field (external fields evaluate their own). */
export function hasWildcardRules(groups: ConditionGroup[]): boolean {
  return anyEnabled(
    groups,
    (r) => !isExternalField(r.field) && (r.operator === "matchesWildcard" || r.operator === "notMatchesWildcard"),
  );
}

/** Rules that read the streams relation: a stream query group or a stream field. */
export function hasStreamRules(groups: ConditionGroup[]): boolean {
  return anyEnabled(groups, (r) => isStreamField(r.field), (g) => isStreamQueryGroup(g));
}

export function hasExternalIdFieldRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, (f) => f === EXTERNAL_ID_FIELD);
}

/**
 * Custom Format Score: the one Arr field Radarr computes only on `/moviefile`
 * (a request per 100 movies), so Arr data is fetched with scores only when a
 * rule, query or column reads it.
 */
export const CUSTOM_FORMAT_SCORE_FIELD = "arrCustomFormatScore";

export function hasCustomFormatScoreRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, (f) => f === CUSTOM_FORMAT_SCORE_FIELD);
}

export function hasArrRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, isArrField);
}

export function hasSeerrRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, isSeerrField);
}

export function hasCrossSystemRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, isCrossSystemField);
}

export function hasSeriesAggregateRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, isSeriesAggregateField);
}

/** Any per-episode field — judged per episode, never against a series aggregate. */
export function hasEpisodeLevelRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, isEpisodeLevelField);
}

/** Seasons Behind Latest has no column: it forces Phase 2 in both engines,
 *  which attach the value to each candidate first (episode-fields.ts). */
export function hasSeasonsBehindLatestRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, (f) => f === SEASONS_BEHIND_LATEST_FIELD);
}

/**
 * Whether any rule reads the `watchHistory` rows themselves — Watched By User
 * (who) and User Last Played (who and when). The engines load the relation,
 * with `serverUsername` and `watchedAt`, only then.
 */
export function hasWatchedByUserRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, (f) => f === "watchedByUser" || f === USER_LAST_PLAYED_FIELD);
}

/**
 * Whether any enabled rule is a requester criterion (requester-watch.ts): it
 * reads the plays of every copy of a title, which `attachTitlePlays` puts on
 * the records before Phase 2 (Seerr criteria always force it).
 */
export function hasRequesterWatchRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, isRequesterWatchField);
}

/** User Last Played has no Phase-1 clause: it forces Phase 2 in both engines. */
export function hasUserLastPlayedRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, (f) => f === USER_LAST_PLAYED_FIELD);
}

/**
 * The people criteria (Cast, Director, Writer, Series Cast) have no Phase-1
 * clause: they force Phase 2 in both engines, after `attachCreditKeys`.
 */
export function hasCreditRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, isCreditField);
}

/** Whether a rule set reads a show's own cast, which waits for every show's to be stored. */
export function hasSeriesCastRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, (f) => f === SERIES_CAST_FIELD);
}

/**
 * Every field whose value comes from stored `WatchHistory`, derived from the
 * field registry's `readsPlayActivity` flag rather than hardcoded — one
 * `watchedByUser` reading the relation directly, `playCount`/`lastPlayedAt`
 * denormalized from it by `watch-reconcile.ts`, and the four series aggregates
 * computed from those two.
 */
const PLAY_ACTIVITY_FIELDS = new Set(
  CONDITION_FIELDS.filter((f) => f.readsPlayActivity).map((f) => f.value),
);

/**
 * Whether a rule set asks anything about play activity.
 *
 * The trigger for `checkWatchHistoryCompleteness`. It is deliberately BROADER
 * than `hasWatchedByUserRules`: `watchedByUser` reads the rows and so goes
 * vacuous the instant they are gone, but `playCount = 0` and
 * `lastPlayedAt is null` go vacuous the same way whenever the denormalized
 * columns were never established — a server whose history has never been
 * synced, or whose items were recreated after a purge or restore with nothing
 * left to reconcile them from. Gating only the first would leave the other six
 * answering "never watched" for an entire library on no evidence at all.
 */
export function hasPlayActivityRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, (f) => PLAY_ACTIVITY_FIELDS.has(f));
}

/**
 * Plex's per-provider ratings (`PROVIDER_RATING_FIELDS` in
 * src/lib/media/external-ratings.ts, listed here so this module stays free of
 * that import). A row's ratings are empty until a full sync has read its
 * details, so a criterion reading one waits for every Plex row to be read
 * (`checkProviderRatingsCompleteness`).
 */
export const PROVIDER_RATING_CONDITION_FIELDS: ReadonlySet<string> = new Set([
  "imdbRating", "tmdbRating", "rtCriticRating", "rtAudienceRating",
]);

/** The criteria on an item's versions, which a sync has to have counted (`checkVersionsCompleteness`). */
const VERSION_CONDITION_FIELDS: ReadonlySet<string> = new Set(["versionCount", "edition"]);

/** Whether a rule set reads an item's version count or edition. */
export function hasVersionRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, (f) => VERSION_CONDITION_FIELDS.has(f));
}

/**
 * Whether a rule compares a field whose empty value is NO comparison at all:
 * Plex's per-provider ratings, and the version count of an item no sync has
 * counted. A missing score matches no comparison operator,
 * positive or negative, and `negate` does not flip that — `NOT IMDb Rating
 * >= 6` and `RT Critic Score != 9` leave unrated items out, as the Arr ratings
 * do. Is Empty / Is Not Empty still ask about the score's presence.
 */
export function failsClosedOnEmpty(field: string, operator: string): boolean {
  return (PROVIDER_RATING_CONDITION_FIELDS.has(field) || field === "versionCount") && operator !== "isNull" && operator !== "isNotNull";
}

/** Whether a rule set reads any of Plex's per-provider ratings. */
export function hasProviderRatingRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, (f) => PROVIDER_RATING_CONDITION_FIELDS.has(f));
}

/** Resolution rules are evaluated in-memory in both engines (Phase 1 cannot
 *  express normalizeResolutionLabel semantics) — see resolutionHandler. */
export function hasResolutionRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, (f) => f === "resolution");
}

/** The JSONB-array fields. Kept as one shared set so both engines' Phase-2
 *  detectors and the WHERE handler agree on the membership. */
const ARRAY_FIELDS = new Set([GENRE_FIELD, LABELS_FIELD, COUNTRY_FIELD]);

export function isArrayField(field: string): boolean {
  return ARRAY_FIELDS.has(field);
}

/** JSON-array rules (`genre`, `labels`, `country`) are evaluated in-memory in
 *  both engines: `matchArrayField` compares case-insensitively and treats a
 *  stored `[]` as empty, neither of which Prisma's case-sensitive
 *  `array_contains` / `DbNull` filters can express — see genreLabelsHandler. */
export function hasArrayFieldRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, isArrayField);
}

/** Stream-count rules are evaluated in-memory (counts over the streams
 *  relation can't honor OR position or group negation as a hoisted SQL
 *  filter). */
export function hasStreamCountRules(groups: ConditionGroup[]): boolean {
  return anyRuleMatches(groups, (f) => f === "audioStreamCount" || f === "subtitleStreamCount");
}
