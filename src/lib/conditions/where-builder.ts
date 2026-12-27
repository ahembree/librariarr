/**
 * Shared WHERE-clause primitives for the lifecycle rule engine and the
 * query builder. Both engines build Prisma `MediaItemWhereInput` trees
 * from nested AND/OR rule groups; the per-field handlers diverge slightly
 * but these primitives must stay identical so the two engines produce
 * structurally equivalent WHERE clauses for equivalent rules.
 *
 * NULL semantics rationale (the core reason these helpers exist):
 *
 *   Phase 1 (Prisma WHERE) runs PostgreSQL three-valued logic — NULL rows
 *   evaluate to UNKNOWN under `{ field: { not: X } }` and `{ NOT: { field: ... } }`
 *   and are EXCLUDED from the result.
 *
 *   Phase 2 (the in-memory evaluator in rules/lifecycle-engine.ts) answers
 *   for a NULL value by operator (`nullValueResult`): a negative-shaped
 *   operator matches it, a positive one does not, and `negate` then flips
 *   that. So NULL rows are INCLUDED for negative operators and for negated
 *   positive predicates.
 *
 *   Without `withNullSafety` / `applyNegateNullable`, Phase 1 drops items
 *   that Phase 2 would have matched — the engine's two phases must agree
 *   or matches and post-filters disagree on the same item.
 */
import { Prisma } from "@/generated/prisma/client";
import { isNonNullableField, isNonNullableNonTextField, isNonNullableTextField } from "./field-metadata";
import {
  isEnumerableField,
  isOperatorApplicable,
  isValueValidForRule,
  isExternalField,
  isCrossSystemField,
  isSeriesAggregateField,
  SEASONS_BEHIND_LATEST_FIELD,
  failsClosedOnEmpty,
} from "./helpers";
import { isStreamQueryField } from "./stream-query";
import { MB_IN_BYTES, DURATION_MS_PER_MIN } from "./constants";
import { COMPLETED_PLAY_FILTER } from "@/lib/media/watch-completion";
import { wildcardToRegex } from "./wildcard";
import { isUserLastPlayedField, ruleUserOf } from "./user-last-played";
import { isCreditField, isDeadCreditRule } from "./credit-fields";
import type { Condition } from "./types";

function applyNegate(clause: Prisma.MediaItemWhereInput, negate?: boolean): Prisma.MediaItemWhereInput {
  if (!negate) return clause;
  return { NOT: clause };
}

/**
 * Prisma's `mode: "insensitive"` compiles to Postgres `ILIKE`, in which `%`,
 * `_`, and `\` are pattern metacharacters — so an un-escaped `equals "%"`
 * becomes `ILIKE '%'` and matches EVERY row (a fail-open), while Phase 2's
 * `===` / `.includes()` treat the same value literally. Escaping restores
 * parity. The helper lives in `@/lib/filters/escape-like` (the media list
 * routes and `build-where.ts` need it too, and the filter layer must not
 * depend on the rule engine); it is re-exported here so every existing
 * rule-engine import keeps working. Apply to every value handed to an
 * insensitive `equals` / `not` / `contains` comparison.
 */
import { escapeLike } from "@/lib/filters/escape-like";
export { escapeLike };

/**
 * Wrap a "not"-shaped clause (notEquals / notContains / etc.) so that NULL
 * rows are correctly INCLUDED in the result. Prisma's `{ field: { not: X } }`
 * and `{ NOT: { field: { contains: X } } }` evaluate to UNKNOWN for NULL
 * rows under PostgreSQL three-valued logic, which excludes them — but the
 * Phase 2 in-memory evaluator INCLUDES them (`nullValueResult`), so without
 * this wrapper Phase 1 drops items that Phase 2 would have matched. For non-nullable columns the wrapper is a
 * no-op (no NULL rows exist).
 */
function withNullSafety(field: string, notClause: Prisma.MediaItemWhereInput): Prisma.MediaItemWhereInput {
  if (isNonNullableField(field)) return notClause;
  return { OR: [{ [field]: null }, notClause] };
}

/**
 * Negate a *positive* Phase 1 predicate (e.g. `{ field: { lt: X } }`,
 * `{ field: { equals: Y } }`) for a specific field, applying NULL-safety on
 * negate. PostgreSQL's three-valued logic excludes NULL rows from both the
 * positive clause AND its NOT — but Phase 2 answers a positive predicate on
 * NULL with false (`nullValueResult`), and `negate` flips that to true. So
 * Phase 2 INCLUDES NULL rows for negated positive predicates, and Phase 1
 * must match.
 *
 * Use this in field handlers wherever the input clause is a positive predicate.
 * For clauses that are already null-safe (e.g. notEquals after withNullSafety),
 * sentinel constants (UNSATISFIABLE_WHERE, MATCH_ALL_WHERE), or relation
 * queries (which don't have NULL-row semantics), use plain `applyNegate`.
 */
function applyNegateNullable(field: string, positiveClause: Prisma.MediaItemWhereInput, negate?: boolean): Prisma.MediaItemWhereInput {
  if (!negate) return positiveClause;
  return withNullSafety(field, { NOT: positiveClause });
}

/**
 * An always-false Prisma `WhereInput`. Used as a deliberate "this rule should
 * not match any item" sentinel — e.g. for unconfigured contains/notContains
 * rules where the values list is empty. The contradiction (id equals two
 * distinct literals) survives AND/OR composition without flipping to "match
 * everything", as would happen with `{ AND: [] }` (no constraint) or
 * `{ NOT: {} }` (NOT of match-everything).
 */
export const UNSATISFIABLE_WHERE: Prisma.MediaItemWhereInput = {
  AND: [
    { id: { equals: "__librariarr_unsatisfiable_a__" } },
    { id: { equals: "__librariarr_unsatisfiable_b__" } },
  ],
};

/**
 * An always-true Prisma `WhereInput`. Used for the semantically-correct
 * "matches every row" case — e.g. `isNotNull` on a non-nullable column.
 *
 * Empty `{}` cannot be used: `evaluateGroup` (group-composition.ts) filters out empty
 * clauses, and the safety net at evaluateLifecycleRules() returns 0 when all clauses
 * collapsed to empty. A non-empty always-true predicate survives composition
 * and inverts correctly via applyNegate.
 */
const MATCH_ALL_WHERE: Prisma.MediaItemWhereInput = {
  id: { not: "__librariarr_never_id__" },
};

/**
 * Run the rule-dispatcher safety guards in the canonical order:
 *
 *   1. Unconfigured contains / notContains / wildcard → match-nothing.
 *   2. Operator does not apply to the field's type → match-nothing.
 *   3. Malformed value (NaN for numerics, unparseable date, etc.) → match-nothing.
 *
 * Returns `UNSATISFIABLE_WHERE` for any guard hit; returns `null` when the
 * rule passes all guards and the dispatcher should continue to field-specific
 * routing. Each guard returns a non-`{}` clause directly so the result
 * survives composition without `applyNegate` flipping it to "match everything".
 */
function validateRulePreamble(
  field: string,
  operator: string,
  value: string | number,
): Prisma.MediaItemWhereInput | null {
  if (isUnconfiguredContainsRule(operator, value)) return UNSATISFIABLE_WHERE;
  if (!isOperatorApplicable(operator, field)) return UNSATISFIABLE_WHERE;
  if (!isValueValidForRule(operator, value, field)) return UNSATISFIABLE_WHERE;
  return null;
}

/**
 * A contains/notContains/wildcard rule with no meaningful value is
 * unconfigured. Treat it as match-nothing so partially configured rules
 * can never sweep the library.
 *
 * For contains/notContains: an empty multi-select (`""`, `"|"`, whitespace-only)
 *   means no values are selected — `notContains <nothing>` would otherwise be
 *   vacuously true and match every item with a non-empty field.
 * For matchesWildcard/notMatchesWildcard: an empty pattern (`""`,
 *   whitespace-only) means no pattern was supplied. Treating it as the
 *   regex `^$` would make `notMatchesWildcard ""` match every item with a
 *   non-empty field. `*` is intentional (matches everything) and is NOT
 *   treated as unconfigured.
 */
export function isUnconfiguredContainsRule(operator: string, value: string | number): boolean {
  if (operator === "contains" || operator === "notContains") {
    return String(value).split("|").map((s) => s.trim()).filter(Boolean).length === 0;
  }
  if (operator === "matchesWildcard" || operator === "notMatchesWildcard") {
    return String(value).trim() === "";
  }
  return false;
}

// ─── Per-field WHERE-emitting handlers ───────────────────────────────────
//
// Shared by the lifecycle rule engine and the query builder. Each handler
// builds a single-rule Prisma WHERE clause for one field (or one Set of
// fields, like dates and numerics). The dispatcher in each engine selects
// the handler via FIELD_HANDLERS[field], falling back to textGenericHandler
// for unrecognized text fields.
//
// Handlers are pure: same (operator, value, field, negate) inputs always
// produce the same output. Safety guards (UNSATISFIABLE_WHERE for unknown
// operators / malformed values) are applied in the dispatcher BEFORE the
// handler runs — handlers assume valid operator/value pairs.
//
// Fields NOT covered here (kept inline in each engine's dispatcher):
//   - Stream-count fields (audioStreamCount, subtitleStreamCount) — always
//     post-filtered in Phase 2; engines skip them before the handler lookup
//   - Stream-query (sq*), cross-system, arr/seerr, series-aggregate —
//     handled at higher layers (Phase 2, group-level, enrichment)

type FieldHandler = (
  operator: string,
  value: string | number,
  field: string,
  negate?: boolean,
) => Prisma.MediaItemWhereInput;

const DATE_HANDLER_FIELDS = new Set(["lastPlayedAt", "addedAt", "originallyAvailableAt"]);
const NUMERIC_HANDLER_FIELDS = new Set([
  "playCount", "videoBitrate", "audioChannels", "year",
  "videoBitDepth", "audioSamplingRate", "audioBitrate",
  "rating", "audienceRating", "ratingCount",
  "imdbRating", "tmdbRating", "rtCriticRating", "rtAudienceRating",
  "versionCount",
]);

const fileSizeHandler: FieldHandler = (operator, value, _field, negate) => {
  let clause: Prisma.MediaItemWhereInput;
  if (operator === "isNull") return applyNegate({ fileSize: null }, negate);
  if (operator === "isNotNull") return applyNegate({ fileSize: { not: null } }, negate);
  // `between` carries a "min,max" pair — it must be parsed per-half BEFORE
  // the single-value conversion below, which would throw RangeError on
  // BigInt(NaN) for any comma value and crash the whole evaluation.
  if (operator === "between") {
    const [minStr, maxStr] = String(value).split(",");
    const minBytes = BigInt(Math.round(Number(minStr) * MB_IN_BYTES));
    const maxBytes = BigInt(Math.round(Number(maxStr) * MB_IN_BYTES));
    return applyNegateNullable("fileSize", { fileSize: { gte: minBytes, lte: maxBytes } }, negate);
  }
  const bytesValue = BigInt(Math.round(Number(value) * MB_IN_BYTES));
  switch (operator) {
    // Positive operators on nullable BigInt: applyNegateNullable adds OR null on negate.
    case "greaterThan":
      return applyNegateNullable("fileSize", { fileSize: { gt: bytesValue } }, negate);
    case "greaterThanOrEqual":
      return applyNegateNullable("fileSize", { fileSize: { gte: bytesValue } }, negate);
    case "lessThan":
      return applyNegateNullable("fileSize", { fileSize: { lt: bytesValue } }, negate);
    case "lessThanOrEqual":
      return applyNegateNullable("fileSize", { fileSize: { lte: bytesValue } }, negate);
    case "equals":
      return applyNegateNullable("fileSize", { fileSize: bytesValue }, negate);
    case "notEquals":
      clause = withNullSafety("fileSize", { fileSize: { not: bytesValue } });
      break;
    default:
      return {};
  }
  return applyNegate(clause, negate);
};

const durationHandler: FieldHandler = (operator, value, _field, negate) => {
  const msValue = Number(value) * DURATION_MS_PER_MIN;
  let clause: Prisma.MediaItemWhereInput;
  switch (operator) {
    // Positive operators on nullable column: applyNegateNullable adds OR null
    // on negate so Phase 1 NOT(positive) matches Phase 2's NULL-included result.
    case "greaterThan": return applyNegateNullable("duration", { duration: { gt: msValue } }, negate);
    case "greaterThanOrEqual": return applyNegateNullable("duration", { duration: { gte: msValue } }, negate);
    case "lessThan": return applyNegateNullable("duration", { duration: { lt: msValue } }, negate);
    case "lessThanOrEqual": return applyNegateNullable("duration", { duration: { lte: msValue } }, negate);
    case "equals": return applyNegateNullable("duration", { duration: Math.round(msValue) }, negate);
    case "between": {
      const [minStr, maxStr] = String(value).split(",");
      return applyNegateNullable("duration", { duration: { gte: Number(minStr) * DURATION_MS_PER_MIN, lte: Number(maxStr) * DURATION_MS_PER_MIN } }, negate);
    }
    // Negative (already null-safe via withNullSafety) + isNull/isNotNull
    // (explicit NULL clauses) use plain applyNegate.
    case "notEquals": clause = withNullSafety("duration", { duration: { not: Math.round(msValue) } }); break;
    case "isNull": clause = { duration: null }; break;
    case "isNotNull": clause = { duration: { not: null } }; break;
    default: return {};
  }
  return applyNegate(clause, negate);
};

const isWatchlistedHandler: FieldHandler = (operator, value, _field, negate) => {
  // Non-nullable Boolean: every row has a value. Same semantics as the
  // generic isNull/isNotNull handler (`textGenericHandler`).
  if (operator === "isNull") return applyNegate(UNSATISFIABLE_WHERE, negate);
  if (operator === "isNotNull") return applyNegate(MATCH_ALL_WHERE, negate);

  const boolVal = String(value).toLowerCase() === "true";
  let clause: Prisma.MediaItemWhereInput;
  switch (operator) {
    case "equals":
      clause = { isWatchlisted: boolVal };
      break;
    case "notEquals":
      clause = { isWatchlisted: !boolVal };
      break;
    default:
      // Unknown operator on a non-nullable column — refuse to match anything
      // (UNSATISFIABLE bypasses applyNegate so even negate=true returns nothing).
      return UNSATISFIABLE_WHERE;
  }
  return applyNegate(clause, negate);
};

const dateHandler: FieldHandler = (operator, value, field, negate) => {
  let clause: Prisma.MediaItemWhereInput;
  switch (operator) {
    // Positive operators on nullable date column: applyNegateNullable wraps
    // with OR null on negate so Phase 1 matches Phase 2's NULL-included path.
    case "before":
      return applyNegateNullable(field, { [field]: { lt: new Date(String(value)) } }, negate);
    case "after":
      return applyNegateNullable(field, { [field]: { gt: new Date(String(value)) } }, negate);
    case "inLastDays": {
      const daysAgo = new Date();
      daysAgo.setDate(daysAgo.getDate() - Number(value));
      return applyNegateNullable(field, { [field]: { gte: daysAgo } }, negate);
    }
    case "notInLastDays": {
      const daysAgo = new Date();
      daysAgo.setDate(daysAgo.getDate() - Number(value));
      return applyNegateNullable(field, { [field]: { lt: daysAgo } }, negate);
    }
    // Day boundaries are computed in UTC (setUTCDate / UTC-midnight day-start)
    // so Phase-1 windows align with Phase 2's UTC `toISOString().split("T")[0]`
    // day comparison — on non-UTC deployments local-tz boundaries would
    // disagree and drop items the in-memory phase matches.
    case "equals": {
      const dayStart = new Date(String(value));
      const dayEnd = new Date(dayStart);
      dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);
      return applyNegateNullable(field, { [field]: { gte: dayStart, lt: dayEnd } }, negate);
    }
    case "between": {
      const [fromStr, toStr] = String(value).split(",");
      const endDate = new Date(toStr);
      endDate.setUTCDate(endDate.getUTCDate() + 1);
      return applyNegateNullable(field, { [field]: { gte: new Date(fromStr), lt: endDate } }, negate);
    }
    // Negative (already null-safe via withNullSafety).
    case "notEquals": {
      const dayStart = new Date(String(value));
      const dayEnd = new Date(dayStart);
      dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);
      clause = withNullSafety(field, { OR: [{ [field]: { lt: dayStart } }, { [field]: { gte: dayEnd } }] });
      break;
    }
    case "isNull":
      clause = { [field]: null };
      break;
    case "isNotNull":
      clause = { [field]: { not: null } };
      break;
    default:
      return {};
  }
  return applyNegate(clause, negate);
};

const numericHandler: FieldHandler = (operator, value, field, negate) => {
  const numValue = Number(value);
  let clause: Prisma.MediaItemWhereInput;
  switch (operator) {
    // Positive operators on nullable column: applyNegateNullable wraps with
    // OR null on negate. For non-nullable columns (playCount) the helper is
    // a no-op.
    case "equals":
      return applyNegateNullable(field, { [field]: numValue }, negate);
    case "greaterThan":
      return applyNegateNullable(field, { [field]: { gt: numValue } }, negate);
    case "greaterThanOrEqual":
      return applyNegateNullable(field, { [field]: { gte: numValue } }, negate);
    case "lessThan":
      return applyNegateNullable(field, { [field]: { lt: numValue } }, negate);
    case "lessThanOrEqual":
      return applyNegateNullable(field, { [field]: { lte: numValue } }, negate);
    case "between": {
      const [minStr, maxStr] = String(value).split(",");
      return applyNegateNullable(field, { [field]: { gte: Number(minStr), lte: Number(maxStr) } }, negate);
    }
    // Negative (already null-safe via withNullSafety) + isNull/isNotNull
    // (explicit NULL clauses or sentinels for non-nullable columns).
    case "notEquals":
      clause = withNullSafety(field, { [field]: { not: numValue } });
      break;
    case "isNull":
      if (isNonNullableNonTextField(field)) {
        clause = UNSATISFIABLE_WHERE;
        break;
      }
      clause = { [field]: null };
      break;
    case "isNotNull":
      if (isNonNullableNonTextField(field)) {
        clause = MATCH_ALL_WHERE;
        break;
      }
      clause = { [field]: { not: null } };
      break;
    default:
      return {};
  }
  return applyNegate(clause, negate);
};

/**
 * Season Number / Episode Number. A music track keeps its disc and track
 * numbers in the same columns, so the field reads NULL on anything but a
 * SERIES row — in Phase 1 here, in Phase 2 through `episodeLevelValue`. Every
 * clause is the numeric handler's over that value: a positive comparison
 * requires an episode, and "no value" also covers every non-episode row.
 */
const episodeNumberHandler: FieldHandler = (operator, value, field, negate) => {
  const numValue = Number(value);
  const isEpisode: Prisma.MediaItemWhereInput = { type: "SERIES" };
  const noValue: Prisma.MediaItemWhereInput = { OR: [{ [field]: null }, { type: { not: "SERIES" } }] };
  let comparison: Prisma.MediaItemWhereInput;
  switch (operator) {
    case "equals": comparison = { [field]: numValue }; break;
    case "greaterThan": comparison = { [field]: { gt: numValue } }; break;
    case "greaterThanOrEqual": comparison = { [field]: { gte: numValue } }; break;
    case "lessThan": comparison = { [field]: { lt: numValue } }; break;
    case "lessThanOrEqual": comparison = { [field]: { lte: numValue } }; break;
    case "between": {
      const [minStr, maxStr] = String(value).split(",");
      comparison = { [field]: { gte: Number(minStr), lte: Number(maxStr) } };
      break;
    }
    // Negative-shaped: a row without a value matches (withNullSafety's rule).
    case "notEquals":
      return applyNegate({ OR: [{ [field]: null }, { type: { not: "SERIES" } }, { [field]: { not: numValue } }] }, negate);
    case "isNull":
      return applyNegate(noValue, negate);
    case "isNotNull":
      return applyNegate({ AND: [isEpisode, { [field]: { not: null } }] }, negate);
    default:
      return {};
  }
  // Positive: NULL-safe on negate, as applyNegateNullable — NOT(episode AND
  // comparison) is already true on a non-episode row, and the `field IS NULL`
  // arm covers an episode without a number.
  return applyNegateNullable(field, { AND: [isEpisode, comparison] }, negate);
};

const resolutionHandler: FieldHandler = () => {
  // Resolution comparisons need normalizeResolutionLabel (height-style DB
  // values like "1024p" must compare as "1080P"), which SQL IN-lists cannot
  // express — raw-value lists would make Phase 1 disagree with Phase 2 in both
  // directions (e.g. `notContains 1080P` matches a "1024p" item in SQL but
  // not in memory). hasResolutionRules routes every resolution rule through
  // the in-memory phase; the prefilter treats this {} as EXTERNAL.
  return {};
};
const genreLabelsHandler: FieldHandler = () => {
  // `genre`, `labels` and `country` are JSONB arrays, and Phase 2's
  // `matchArrayField` compares them case-INsensitively, as every scalar text
  // field compares (`mode: "insensitive"` in Phase 1, lowercased in Phase 2).
  //
  // Prisma's `array_contains` is the only array predicate available here and it
  // is case-SENSITIVE, with no insensitive form: matching `["Action"]` against
  // "action" needs `EXISTS (SELECT 1 FROM jsonb_array_elements_text(genres) e
  // WHERE lower(e) = lower($1))`, which a typed `MediaItemWhereInput` cannot
  // express. A SQL clause would disagree with Phase 2 on any value whose case
  // differs from the stored tag — `notContains` / `notEquals` by matching
  // EVERYTHING in SQL while matching almost nothing in memory. The case does
  // differ in practice: `/api/media/distinct-values` builds the enumerable
  // dropdown with a case-sensitive `SELECT DISTINCT`, so a multi-server library
  // lists "Sci-Fi" and "sci-fi" as separate options.
  //
  // So every operator goes through the in-memory phase, exactly like
  // `resolutionHandler` above and for the same reason (SQL cannot express the
  // normalization). `hasArrayFieldRules` forces Phase 2 in both engines; the
  // pre-filter treats this {} as EXTERNAL, so it stays a superset. That covers
  // isNull/isNotNull too: a `Prisma.DbNull` test reads a stored empty array
  // `[]` as "not empty", while `matchArrayField` reads it as empty.
  return {};
};

/**
 * Fallback handler for text fields (parentTitle, albumTitle, videoProfile,
 * videoFrameRate, aspectRatio, scanType, contentRating, studio, videoCodec,
 * audioCodec, container, etc.). For enumerable fields, `contains`/`notContains`
 * are presented in the UI as multi-select dropdowns — semantics is list
 * membership, not substring search.
 *
 * The dispatcher calls this when FIELD_HANDLERS has no entry for the field.
 */
const textGenericHandler: FieldHandler = (operator, value, field, negate) => {
  const enumerable = isEnumerableField(field);
  let clause: Prisma.MediaItemWhereInput;
  switch (operator) {
    case "equals":
      // Positive: applyNegateNullable adds OR null on negate.
      return applyNegateNullable(field, { [field]: { equals: escapeLike(String(value)), mode: "insensitive" } }, negate);
    case "notEquals":
      clause = withNullSafety(field, { [field]: { not: escapeLike(String(value)), mode: "insensitive" } });
      break;
    case "contains": {
      const values = String(value).split("|").filter(Boolean);
      let positive: Prisma.MediaItemWhereInput;
      if (enumerable) {
        positive = values.length === 0
          ? { [field]: { equals: escapeLike(String(value)), mode: "insensitive" } }
          : { OR: values.map((v) => ({ [field]: { equals: escapeLike(v), mode: "insensitive" as const } })) };
      } else if (values.length > 1) {
        positive = { OR: values.map((v) => ({ [field]: { contains: escapeLike(v), mode: "insensitive" as const } })) };
      } else {
        positive = { [field]: { contains: escapeLike(String(value)), mode: "insensitive" } };
      }
      return applyNegateNullable(field, positive, negate);
    }
    case "notContains": {
      const values = String(value).split("|").filter(Boolean);
      let notClause: Prisma.MediaItemWhereInput;
      if (enumerable) {
        notClause = values.length === 0
          ? { NOT: { [field]: { equals: escapeLike(String(value)), mode: "insensitive" } } }
          : { AND: values.map((v) => ({ NOT: { [field]: { equals: escapeLike(v), mode: "insensitive" as const } } })) };
      } else if (values.length > 1) {
        notClause = { AND: values.map((v) => ({ NOT: { [field]: { contains: escapeLike(v), mode: "insensitive" as const } } })) };
      } else {
        notClause = { NOT: { [field]: { contains: escapeLike(String(value)), mode: "insensitive" } } };
      }
      clause = withNullSafety(field, notClause);
      break;
    }
    case "isNull":
      // Prisma 7 rejects `{ field: null }` on non-nullable columns. Branch
      // by Prisma scalar type from field-metadata.ts:
      //   - non-nullable String: "no value" = empty string
      //   - non-nullable non-String (Int/Float/Boolean/DateTime/BigInt):
      //     column can never be null → UNSATISFIABLE (matches 0 rows).
      //     applyNegate inverts to match-all correctly when negate=true.
      //   - nullable: legacy clause covers SQL NULL OR empty string
      if (isNonNullableNonTextField(field)) {
        clause = UNSATISFIABLE_WHERE;
        break;
      }
      clause = isNonNullableTextField(field)
        ? { [field]: "" }
        : { OR: [{ [field]: null }, { [field]: "" }] };
      break;
    case "isNotNull":
      // Symmetric to isNull. Non-nullable non-String columns always have a
      // value → MATCH_ALL_WHERE (an always-true non-empty clause).
      // applyNegate(MATCH_ALL, true) correctly produces match-none.
      if (isNonNullableNonTextField(field)) {
        clause = MATCH_ALL_WHERE;
        break;
      }
      clause = isNonNullableTextField(field)
        ? { NOT: { [field]: "" } }
        : { AND: [{ [field]: { not: null } }, { NOT: { [field]: "" } }] };
      break;
    default:
      return {};
  }
  return applyNegate(clause, negate);
};

/** External-id sources written by sync — the finite domain hasExternalId
 *  wildcards match against (both phases use the same list). */
const KNOWN_EXTERNAL_ID_SOURCES = ["TMDB", "TVDB", "IMDB", "MUSICBRAINZ"] as const;

/**
 * hasExternalId presence check via the `externalIds` relation. The "value"
 * is the source name (TMDB, TVDB, IMDB, MUSICBRAINZ) for the per-source
 * operators (equals/contains/wildcard and their negations).
 *
 * isNull / isNotNull are VALUELESS — the builder clears the value when one is
 * selected — so they ask about the id LIST instead: "no external ids at all"
 * / "at least one", matching every other list-shaped field. Aliased onto
 * notEquals/equals they would compare against the cleared value and emit
 * `{ none: { source: "" } }` — true for every row, so "Is Empty" would match
 * the whole library. Keep this in step with `matchExternalIdField` in
 * ./external-id-eval.
 */
const hasExternalIdHandler: FieldHandler = (operator, value, _field, negate) => {
  // hasExternalId is enumerable, so the UI offers `contains`/`notContains`
  // as a multi-select over sources (e.g. "TMDB|IMDB"). Without these cases
  // the handler would return {} and, with no detector to trigger Phase 2,
  // sweep the whole library. Treat them as source list-membership.
  const sources = String(value).split("|").map((v) => v.trim()).filter(Boolean);
  let clause: Prisma.MediaItemWhereInput;
  switch (operator) {
    // List-emptiness: `some: {}` / `none: {}` place no constraint on source.
    case "isNotNull":
      clause = { externalIds: { some: {} } };
      break;
    case "isNull":
      clause = { externalIds: { none: {} } };
      break;
    case "equals":
      clause = { externalIds: { some: { source: String(value) } } };
      break;
    case "notEquals":
      clause = { externalIds: { none: { source: String(value) } } };
      break;
    case "contains":
      clause = { externalIds: { some: { source: { in: sources } } } };
      break;
    case "notContains":
      clause = { externalIds: { none: { source: { in: sources } } } };
      break;
    case "matchesWildcard": {
      const re = wildcardToRegex(String(value).toLowerCase());
      const matched = KNOWN_EXTERNAL_ID_SOURCES.filter((src) => re.test(src.toLowerCase()));
      clause = matched.length > 0
        ? { externalIds: { some: { source: { in: matched } } } }
        : UNSATISFIABLE_WHERE;
      break;
    }
    case "notMatchesWildcard": {
      const re = wildcardToRegex(String(value).toLowerCase());
      const matched = KNOWN_EXTERNAL_ID_SOURCES.filter((src) => re.test(src.toLowerCase()));
      clause = { externalIds: { none: { source: { in: matched } } } };
      break;
    }
    default:
      return {};
  }
  return applyNegate(clause, negate);
};

/**
 * Stream relation handler for audioLanguage, subtitleLanguage, and
 * streamAudioCodec — fields backed by the `streams` Prisma relation.
 * Wildcard operators (matchesWildcard, notMatchesWildcard) return `{}`
 * unchanged so Phase 2 can do the regex match in-memory.
 *
 * For language fields the handler excludes streams whose language is
 * NULL / "" / "Unknown" via `knownLangFilter`; the database stores those
 * placeholders but the rule UI treats them as no value. Codec fields
 * don't carry that placeholder set, so the filter is empty.
 */
const streamRelationHandler: FieldHandler = (operator, value, field, negate) => {
  if (operator === "matchesWildcard" || operator === "notMatchesWildcard") return {};
  const streamType = field === "subtitleLanguage" ? 3 : 2;
  const streamField = field === "streamAudioCodec" ? "codec" : "language";
  const isLangField = field === "audioLanguage" || field === "subtitleLanguage";
  // mode:"insensitive" makes the placeholder exclusion catch "unknown" /
  // "UNKNOWN" variants too — Phase 2 filters on the lowercased value.
  const knownLangFilter = isLangField
    ? { language: { not: null, notIn: ["", "unknown"], mode: "insensitive" as const } }
    : {};
  // Phase 2 refuses to match an item that has no KNOWN language of this type
  // under ANY of the four value-comparison operators: "Unknown" != "English"
  // must not read as true (see the "unknown language filtering" tests), and it
  // bypasses `negate` there rather than flipping to true. The positive
  // operators get that for free in SQL — nothing to equal. Every other shape
  // does not: a bare `NOT { streams: { some: … } }` is satisfied by a row with
  // no such stream at all, or only an Unknown one, which Phase 2 rejects.
  // Because Phase 2 only runs when something else in the rule set demands it
  // (a wildcard, an Arr field, …), an unguarded clause would make the same
  // rule match a DIFFERENT set depending on an unrelated rule beside it — on a
  // DELETE rule set, a different set of files.
  //
  // So the guard is applied ONCE, to the finished clause, AFTER `negate`:
  // `hasKnownLanguage AND (predicate, possibly negated)` is exactly Phase 2's
  // "no known language → false, negate not applied". ANDing it into the
  // individual `notEquals`/`notContains` branches instead would leave the
  // `negate: true` forms of all four operators failing open — `NOT
  // (audioLanguage equals German)` would match every item with no audio
  // track, and a group-level NOT produces exactly that via
  // pushDownGroupNegation.
  //
  // isNull / isNotNull are excluded: they ARE the has-a-known-value question,
  // and they already agree with Phase 2 in both negate directions.
  // Codec fields carry no placeholder set, so they keep the plain semantics
  // ("no audio stream" genuinely has no codec equal to X).
  const requiresKnownLang: Prisma.MediaItemWhereInput | null = isLangField
    ? { streams: { some: { streamType, ...knownLangFilter } } }
    : null;
  const withKnownLangGuard = (c: Prisma.MediaItemWhereInput): Prisma.MediaItemWhereInput =>
    requiresKnownLang ? { AND: [requiresKnownLang, c] } : c;

  let clause: Prisma.MediaItemWhereInput;
  switch (operator) {
    case "equals":
      clause = { streams: { some: { streamType, ...knownLangFilter, [streamField]: { equals: escapeLike(String(value)), mode: "insensitive" } } } };
      return withKnownLangGuard(applyNegate(clause, negate));
    case "notEquals":
      clause = { NOT: { streams: { some: { streamType, ...knownLangFilter, [streamField]: { equals: escapeLike(String(value)), mode: "insensitive" } } } } };
      return withKnownLangGuard(applyNegate(clause, negate));
    case "contains": {
      // Stream language/codec fields are enumerable — `contains` is multi-select
      // list membership, not substring search.
      const parts = String(value).split("|").filter(Boolean);
      const matchValues = parts.length > 0 ? parts : [String(value)];
      clause = { OR: matchValues.map((v) => ({ streams: { some: { streamType, ...knownLangFilter, [streamField]: { equals: escapeLike(v), mode: "insensitive" as const } } } })) };
      return withKnownLangGuard(applyNegate(clause, negate));
    }
    case "notContains": {
      const parts = String(value).split("|").filter(Boolean);
      const matchValues = parts.length > 0 ? parts : [String(value)];
      clause = { AND: matchValues.map((v) => ({ NOT: { streams: { some: { streamType, ...knownLangFilter, [streamField]: { equals: escapeLike(v), mode: "insensitive" as const } } } } })) };
      return withKnownLangGuard(applyNegate(clause, negate));
    }
    case "isNull": {
      // "Is Empty" — no stream of this type has a known value
      const hasValueFilter = isLangField
        ? knownLangFilter
        : { [streamField]: { not: null } };
      clause = { NOT: { streams: { some: { streamType, ...hasValueFilter } } } };
      break;
    }
    case "isNotNull": {
      // "Is Not Empty" — at least one stream of this type has a known value
      const hasValueFilter = isLangField
        ? knownLangFilter
        : { [streamField]: { not: null } };
      clause = { streams: { some: { streamType, ...hasValueFilter } } };
      break;
    }
    default:
      return {};
  }
  return applyNegate(clause, negate);
};

/**
 * WatchHistory relation handler for `watchedByUser`. Translates rules like
 * `watchedByUser equals "alice"` or `watchedByUser contains "alice|bob"` into
 * Prisma `watchHistory: { some/none: { serverUsername: ... } }` filters.
 *
 * The username comparison is case-insensitive (mirrors Phase 2 in-memory
 * evaluation) and is matched against `WatchHistory.serverUsername`, which
 * stores the per-server (Plex/Jellyfin/Emby) username that played the item.
 * "Any play by that user" semantics — a single matching row satisfies the
 * positive predicate.
 *
 * Every clause is additionally scoped by `COMPLETED_PLAY_FILTER`, because a
 * Tracearr-sourced row can describe a play that was merely *started*. Without
 * it, abandoning a show two minutes in would make `watchedByUser equals alice`
 * true — and on a DELETE rule that is the difference between reclaiming space
 * and destroying something nobody has actually watched. The `none` forms need
 * it just as much and in the same direction: "not watched by alice" must not be
 * falsified by a partial play. Phase 2 applies the identical predicate when it
 * eager-loads the relation, so the two phases cannot disagree.
 */
const watchedByUserHandler: FieldHandler = (operator, value, _field, negate) => {
  // Wildcard operators defer to Phase 2 — Prisma can't express regex against
  // a relation column, and `hasWildcardRules` already triggers in-memory re-eval.
  if (operator === "matchesWildcard" || operator === "notMatchesWildcard") return {};
  const strVal = String(value);
  let clause: Prisma.MediaItemWhereInput;
  switch (operator) {
    // `escapeLike`, like every other insensitive `equals` here (see its doc):
    // un-escaped, `_` in a username is a wildcard in SQL and a literal in
    // Phase 2, so the same rule would match different sets depending on whether
    // anything else forces in-memory re-evaluation. The `in:` branches below
    // stay unescaped — Prisma compiles those to `LOWER(col) IN (LOWER(…))`.
    case "equals":
      clause = { watchHistory: { some: { ...COMPLETED_PLAY_FILTER, serverUsername: { equals: escapeLike(strVal), mode: "insensitive" } } } };
      break;
    case "notEquals":
      clause = { watchHistory: { none: { ...COMPLETED_PLAY_FILTER, serverUsername: { equals: escapeLike(strVal), mode: "insensitive" } } } };
      break;
    case "contains": {
      // Enumerable multi-select — exact list membership against any user.
      const parts = strVal.split("|").filter(Boolean);
      const matchValues = parts.length > 0 ? parts : [strVal];
      clause = { watchHistory: { some: { ...COMPLETED_PLAY_FILTER, serverUsername: { in: matchValues, mode: "insensitive" } } } };
      break;
    }
    case "notContains": {
      const parts = strVal.split("|").filter(Boolean);
      const matchValues = parts.length > 0 ? parts : [strVal];
      clause = { watchHistory: { none: { ...COMPLETED_PLAY_FILTER, serverUsername: { in: matchValues, mode: "insensitive" } } } };
      break;
    }
    case "isNull":
      clause = { watchHistory: { none: { ...COMPLETED_PLAY_FILTER } } };
      break;
    case "isNotNull":
      clause = { watchHistory: { some: { ...COMPLETED_PLAY_FILTER } } };
      break;
    default:
      return {};
  }
  return applyNegate(clause, negate);
};

/**
 * Map of field name → handler. The dispatcher in each engine looks up the
 * handler here; misses fall back to `textGenericHandler`. Date and numeric
 * field sets are expanded so every member field maps to the same handler.
 */
export const FIELD_HANDLERS: Record<string, FieldHandler> = (() => {
  const handlers: Record<string, FieldHandler> = {
    fileSize: fileSizeHandler,
    duration: durationHandler,
    isWatchlisted: isWatchlistedHandler,
    resolution: resolutionHandler,
    genre: genreLabelsHandler,
    labels: genreLabelsHandler,
    country: genreLabelsHandler,
    hasExternalId: hasExternalIdHandler,
    audioLanguage: streamRelationHandler,
    subtitleLanguage: streamRelationHandler,
    streamAudioCodec: streamRelationHandler,
    watchedByUser: watchedByUserHandler,
    seasonNumber: episodeNumberHandler,
    episodeNumber: episodeNumberHandler,
  };
  for (const f of DATE_HANDLER_FIELDS) handlers[f] = dateHandler;
  for (const f of NUMERIC_HANDLER_FIELDS) handlers[f] = numericHandler;
  return handlers;
})();

/** Stream-count fields are always post-filtered in memory (Phase 2), never in the WHERE. */
export const STREAM_COUNT_FIELDS = new Set(["audioStreamCount", "subtitleStreamCount"]);

/**
 * Convert a single rule into a Prisma WHERE clause (Phase 1). Shared by the
 * lifecycle rule engine and the query builder, whose field classifiers
 * (`isExternalField`/`isExternalQueryField`,
 * `isCrossSystemField`/`isCrossSystemQueryField`) resolve to the same sets.
 *
 * Fields handled only in Phase 2 return `{}` (no constraint): external
 * Arr/Seerr, cross-system, series-aggregate, `seasonsBehindLatest`
 * (`hasSeasonsBehindLatestRules`), the people fields (`hasCreditRules`) and stream-count here, plus
 * `resolution` and the JSON-array fields (`genre`/`labels`/`country`) via their
 * handlers — SQL cannot express those two families' normalization. Every one of
 * them has a detector (`hasArrRules`, `hasResolutionRules`,
 * `hasArrayFieldRules`, …) that forces Phase 2 in both engines; a `{}` with no
 * detector behind it is a fail-open. A misplaced stream-query field returns
 * `UNSATISFIABLE_WHERE` rather than dropping the constraint and matching the
 * whole library.
 */
export function ruleToWhere(rule: Condition): Prisma.MediaItemWhereInput {
  const { field, operator, value, negate } = rule;

  const guarded = validateRulePreamble(field, operator, value);
  if (guarded) return guarded;

  if (isExternalField(field)) return {};
  if (isSeriesAggregateField(field)) return {};
  // Computed from the show's newest season (episode-fields.ts); forced into
  // Phase 2 by hasSeasonsBehindLatestRules.
  if (field === SEASONS_BEHIND_LATEST_FIELD) return {};
  if (isCrossSystemField(field)) return {};
  // User Last Played reads one user's latest play off the watchHistory rows
  // (user-last-played.ts): evaluated in Phase 2 only, forced by
  // hasUserLastPlayedRules. Without a user the rule is dead in both phases.
  if (isUserLastPlayedField(field)) return ruleUserOf(rule) ? {} : UNSATISFIABLE_WHERE;
  // The people criteria read credits attached before Phase 2 (credit-fields.ts),
  // forced by hasCreditRules. A comparison naming nobody, or an operator they
  // do not take, is dead in both phases.
  if (isCreditField(field)) return isDeadCreditRule(rule) ? UNSATISFIABLE_WHERE : {};
  // Stream-query fields only make sense inside a stream-query group (handled by
  // buildStreamQueryClause). One reaching this dispatcher is a misplaced rule.
  if (isStreamQueryField(field)) return UNSATISFIABLE_WHERE;
  if (STREAM_COUNT_FIELDS.has(field)) return {};

  const handler = FIELD_HANDLERS[field];
  if (handler) {
    const clause = handler(operator, value, field, negate);
    // A missing Plex rating matches no comparison, negated or not
    // (`failsClosedOnEmpty`): "has a score" is ANDed onto the FINISHED clause,
    // after the handler's negation and its NULL-safe OR, as the stream
    // language fields do.
    if (failsClosedOnEmpty(field, operator)) return { AND: [{ [field]: { not: null } }, clause] };
    return clause;
  }

  return textGenericHandler(operator, value, field, negate);
}
