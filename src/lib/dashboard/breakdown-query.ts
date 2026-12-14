/**
 * A dashboard breakdown value turned into a Query page search: a card in
 * "search" click mode builds a `QueryDefinition` for the clicked value and
 * hands it to `/library/query` through sessionStorage, where the page loads it
 * into the builder and runs it once.
 */

import type { Condition, ConditionGroup } from "@/lib/conditions/types";
import { CONDITION_FIELDS } from "@/lib/conditions/fields";
import { DURATION_MS_PER_MIN, MB_IN_BYTES } from "@/lib/conditions/constants";
import { getDimensionMeta, isPlayDimension } from "@/lib/dashboard/custom-dimensions";
import type { QueryDefinition } from "@/lib/query/types";
import { generateId } from "@/lib/utils";

export type BreakdownMediaType = "MOVIE" | "SERIES" | "MUSIC";

/**
 * What a clicked value searches for: `value` compared with `equals`, or —
 * `value: null` — the field being empty. `orEmpty` also admits empty rows (a
 * bucket such as Quality's "Other" that holds both unknown and missing values).
 * `range` (a numeric bucket, `[min, max)` in the query field's unit, either end
 * open), `between` (a date range, "YYYY-MM-DD,YYYY-MM-DD", both days included)
 * and `notEmpty` (the field set, any value) replace the `equals` comparison.
 */
export interface BreakdownFilter {
  field: string;
  value: string | null;
  orEmpty?: boolean;
  range?: [number | null, number | null];
  between?: string;
  notEmpty?: boolean;
  /**
   * A stream query: the comparison above applies to one stream of this type
   * (`field` a stream field such as `sqLanguage`), any of the item's.
   */
  stream?: "audio" | "subtitle";
  /** Any of these (a Count card's selected values, a bucket of two spellings); replaces every comparison above. */
  anyOf?: BreakdownFilter[];
  /**
   * The card counted this value once per show (Genre), so the search lists
   * shows rather than episodes. A query lists shows only when every filter's
   * value was counted that way.
   */
  perShow?: boolean;
}

const ALL_TYPES: BreakdownMediaType[] = ["MOVIE", "SERIES", "MUSIC"];

/** The sessionStorage key the dashboard writes and the Query page consumes once. */
export const QUERY_HANDOFF_KEY = "query-builder-handoff";

/** The URL the dashboard opens after writing a handoff. */
export const QUERY_PAGE_URL = "/library/query";

function rule(field: string, operator: string, value: string, condition: "AND" | "OR"): Condition {
  return { id: generateId(), field, operator, value, condition };
}

function rulesOf(filter: BreakdownFilter): Condition[] {
  if (filter.notEmpty) return [rule(filter.field, "isNotNull", "", "AND")];
  if (filter.range) {
    const [min, max] = filter.range;
    const rules: Condition[] = [];
    if (min !== null) rules.push(rule(filter.field, "greaterThanOrEqual", String(min), "AND"));
    if (max !== null) rules.push(rule(filter.field, "lessThan", String(max), "AND"));
    return rules;
  }
  if (filter.between !== undefined) return [rule(filter.field, "between", filter.between, "AND")];
  if (filter.value === null) return [rule(filter.field, "isNull", "", "AND")];
  return [
    rule(filter.field, "equals", filter.value, "AND"),
    ...(filter.orEmpty ? [rule(filter.field, "isNull", "", "OR")] : []),
  ];
}

/** The library types a query field cannot be judged on (Country is movies only). */
function invalidTypesOf(field: string): readonly string[] {
  return CONDITION_FIELDS.find((f) => f.value === field)?.invalidForLibraryType ?? [];
}

/** The most rules and sub-groups one query group may hold (`queryGroupSchema`). */
const MAX_GROUP_RULES = 50;
const MAX_SUB_GROUPS = 10;

/** One alternative of an OR: a single rule, or a group (a rule pair that must both hold, a stream query). */
type Alternative = { rule: Condition } | { group: ConditionGroup };

/** A filter's alternatives, flattened: `anyOf` members, and an `orEmpty` comparison's two rules. */
function alternativesOf(filter: BreakdownFilter): Alternative[] {
  if (filter.anyOf) return filter.anyOf.flatMap(alternativesOf);
  if (filter.stream) return [{ group: groupOf(filter) }];
  const rules = rulesOf(filter);
  if (rules.length === 1 || filter.orEmpty) return rules.map((r) => ({ rule: r }));
  return [{ group: groupOf(filter) }];
}

/**
 * A group matching any of `alternatives`: single rules OR'd in the group
 * itself, the rest as OR'd sub-groups. More than a group may hold are split
 * into OR'd sub-groups of their own, as deep as needed, so a Count card with
 * many selected values still builds a query the Query page accepts.
 */
function anyOfGroup(alternatives: Alternative[], condition: "AND" | "OR"): ConditionGroup {
  const rules = alternatives.flatMap((a) => ("rule" in a ? [a.rule] : []));
  const groups = alternatives.flatMap((a) => ("group" in a ? [a.group] : []));
  if (rules.length <= MAX_GROUP_RULES && groups.length <= MAX_SUB_GROUPS) {
    return {
      id: generateId(),
      condition,
      rules: rules.map((r, i) => ({ ...r, condition: i === 0 ? "AND" : "OR" })),
      groups: groups.map((g, i) => ({ ...g, condition: rules.length === 0 && i === 0 ? "AND" : "OR" })),
    };
  }
  const chunks: Alternative[][] = [];
  for (let i = 0; i < rules.length; i += MAX_GROUP_RULES) {
    chunks.push(rules.slice(i, i + MAX_GROUP_RULES).map((r) => ({ rule: r })));
  }
  for (let i = 0; i < groups.length; i += MAX_SUB_GROUPS) {
    chunks.push(groups.slice(i, i + MAX_SUB_GROUPS).map((g) => ({ group: g })));
  }
  return anyOfGroup(chunks.map((chunk) => ({ group: anyOfGroup(chunk, "AND") })), condition);
}

/** One filter as a query group: its rules (a stream query for a stream filter), or any of its alternatives. */
function groupOf(filter: BreakdownFilter, condition: "AND" | "OR" = "AND"): ConditionGroup {
  if (filter.anyOf) return anyOfGroup(alternativesOf(filter), condition);
  return {
    id: generateId(),
    condition,
    rules: rulesOf(filter),
    groups: [],
    ...(filter.stream && { streamQuery: { streamType: filter.stream, quantifier: "any" as const } }),
  };
}

/** Every field a filter compares, its alternatives' included. */
function fieldsOf(filter: BreakdownFilter): string[] {
  return filter.anyOf ? filter.anyOf.flatMap(fieldsOf) : [filter.field];
}

/**
 * The query for breakdown values — one group per filter, all of which must
 * hold (a heatmap cell is two) — scoped to the card's media types (empty:
 * every type) less any a field cannot be judged on, and to the dashboard's
 * server. Series results list episodes, as the cards count them.
 */
export function buildBreakdownQuery(
  filters: BreakdownFilter | readonly BreakdownFilter[],
  mediaTypes: readonly BreakdownMediaType[],
  serverId?: string,
): QueryDefinition {
  const list = Array.isArray(filters) ? (filters as readonly BreakdownFilter[]) : [filters as BreakdownFilter];
  // No filter at all (a Count card summing every value) is every item in scope:
  // one empty group, which the Query page shows as a group to add conditions to.
  const groups: ConditionGroup[] =
    list.length > 0
      ? list.map((filter) => groupOf(filter))
      : [{ id: generateId(), condition: "AND", rules: [], groups: [] }];
  const fields = list.flatMap(fieldsOf);
  const invalid = new Set(fields.flatMap((f) => invalidTypesOf(f)));
  if (invalid.size > 0) {
    const scope = mediaTypes.length > 0 ? mediaTypes : ALL_TYPES;
    const valid = scope.filter((t) => !invalid.has(t));
    // Never narrow to nothing: an empty list means every type.
    if (valid.length > 0) mediaTypes = valid;
  }
  const seriesInScope = mediaTypes.length === 0 || mediaTypes.includes("SERIES");
  const perShow = list.length > 0 && list.every((f) => f.perShow === true);
  return {
    mediaTypes: [...mediaTypes],
    serverIds: serverId ? [serverId] : [],
    groups,
    sortBy: "title",
    sortOrder: "asc",
    includeEpisodes: seriesInScope && !perShow,
  };
}

/**
 * How long a handoff waits for the Query page. One older than this was left by
 * a navigation that never arrived (another link clicked first), and must not
 * replace the draft of a later, unrelated visit.
 */
export const QUERY_HANDOFF_MAX_AGE_MS = 60_000;

/**
 * Store a query for the Query page to load and run. False when storage is
 * unavailable — `storage` defaults to `sessionStorage`, read inside the `try`,
 * as reading it throws where the browser denies storage.
 */
export function writeQueryHandoff(definition: QueryDefinition, storage?: Storage, now = Date.now()): boolean {
  try {
    (storage ?? sessionStorage).setItem(QUERY_HANDOFF_KEY, JSON.stringify({ at: now, definition }));
    return true;
  } catch {
    return false;
  }
}

/** Take (read and remove) a handed-off query; null when there is none, it is malformed or it is stale. */
export function takeQueryHandoff(storage?: Storage, now = Date.now()): QueryDefinition | null {
  try {
    const store = storage ?? sessionStorage;
    const raw = store.getItem(QUERY_HANDOFF_KEY);
    if (raw === null) return null;
    store.removeItem(QUERY_HANDOFF_KEY);
    const handoff = JSON.parse(raw) as { at?: unknown; definition?: Partial<QueryDefinition> | null } | null;
    if (!handoff || typeof handoff.at !== "number" || now - handoff.at > QUERY_HANDOFF_MAX_AGE_MS || now < handoff.at) {
      return null;
    }
    const def = handoff.definition;
    if (!def || !Array.isArray(def.groups) || def.groups.length === 0) return null;
    return {
      mediaTypes: Array.isArray(def.mediaTypes) ? def.mediaTypes : [],
      serverIds: Array.isArray(def.serverIds) ? def.serverIds : [],
      groups: def.groups,
      sortBy: typeof def.sortBy === "string" ? def.sortBy : "title",
      sortOrder: def.sortOrder === "desc" ? "desc" : "asc",
      includeEpisodes: def.includeEpisodes === true,
    };
  } catch {
    return null;
  }
}

/** Custom-card dimensions whose query field has another name. */
const DIMENSION_FIELD: Record<string, string> = { countries: "country" };

/** A custom-card dimension's stored unit per query-field unit (bytes per MB, ms per minute). */
const DIMENSION_UNIT: Record<string, number> = { fileSize: MB_IN_BYTES, duration: DURATION_MS_PER_MIN };

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** A timeline or date-dimension bucket's granularity. */
export type DateBucket = "day" | "week" | "month" | "quarter" | "year";

/**
 * The days a date bucket label covers, as a `between` value
 * ("YYYY-MM-DD,YYYY-MM-DD", both included), or null for a label that is not
 * one of `bin`'s: "YYYY-MM-DD" (a day, or the Monday a week starts on, as
 * Postgres' `date_trunc('week')`), "YYYY-MM", "YYYY-Qn", "YYYY".
 */
export function dateBucketDays(label: string, bin: DateBucket): string | null {
  switch (bin) {
    case "day":
    case "week": {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(label);
      if (!m) return null;
      const start = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
      if (isNaN(start.getTime()) || isoDay(start) !== label) return null;
      if (bin === "day") return `${label},${label}`;
      const end = new Date(start);
      end.setUTCDate(end.getUTCDate() + 6);
      return `${label},${isoDay(end)}`;
    }
    case "month": {
      const m = /^(\d{4})-(\d{2})$/.exec(label);
      if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return null;
      const last = String(lastDayOfMonth(Number(m[1]), Number(m[2]))).padStart(2, "0");
      return `${m[1]}-${m[2]}-01,${m[1]}-${m[2]}-${last}`;
    }
    case "quarter": {
      const m = /^(\d{4})-Q([1-4])$/.exec(label);
      if (!m) return null;
      const first = (Number(m[2]) - 1) * 3 + 1;
      const lastMonth = first + 2;
      const pad = (n: number) => String(n).padStart(2, "0");
      return `${m[1]}-${pad(first)}-01,${m[1]}-${pad(lastMonth)}-${pad(lastDayOfMonth(Number(m[1]), lastMonth))}`;
    }
    case "year":
      return /^\d{4}$/.test(label) ? `${label}-01-01,${label}-12-31` : null;
  }
}

/** The timeline's own scope: its date field set — the timeline leaves out items without one. */
export function dateSetFilter(dimensionId: string): BreakdownFilter | null {
  const meta = getDimensionMeta(dimensionId);
  if (!meta || meta.category !== "date_bucket") return null;
  return { field: DIMENSION_FIELD[meta.id] ?? meta.id, value: null, notEmpty: true };
}

/** A timeline point's search: the card's date field over the point's bucket. */
export function timelinePointFilter(dimensionId: string, label: string, bin: DateBucket): BreakdownFilter | null {
  const meta = getDimensionMeta(dimensionId);
  if (!meta || meta.category !== "date_bucket") return null;
  const between = dateBucketDays(label, bin);
  return between ? { field: DIMENSION_FIELD[meta.id] ?? meta.id, value: label, between } : null;
}

/**
 * A Count card's search: any of its selected values, or — no selection, the
 * card counting every value — no filter at all (every item in scope). Null
 * when a selected value has no search.
 */
export function countCardFilters(dimensionId: string, values: readonly string[] | undefined): BreakdownFilter[] | null {
  if (!values || values.length === 0) return getDimensionMeta(dimensionId) ? [] : null;
  const alternatives = values.map((v) => customDimensionFilter(dimensionId, v));
  if (alternatives.some((f) => f === null)) return null;
  const all = alternatives as BreakdownFilter[];
  if (all.length === 1) return [all[0]];
  return [{ field: all[0].field, value: null, anyOf: all, ...(all.every((f) => f.perShow) && { perShow: true }) }];
}

/**
 * The search for one value a custom card shows for `dimensionId`, or null
 * when the label stands for no searchable value. The dimension's null label is
 * the field being empty; a numeric bucket is its range; a date bucket
 * ("YYYY-MM" or "YYYY") is its days.
 */
export function customDimensionFilter(dimensionId: string, label: string): BreakdownFilter | null {
  const meta = getDimensionMeta(dimensionId);
  // A play's value (stream decision, player, …) is no criterion of an item.
  if (!meta || isPlayDimension(meta)) return null;
  const field = DIMENSION_FIELD[meta.id] ?? meta.id;

  if (meta.category === "numeric_bucket") {
    const bucket = meta.bucketConfig?.ranges.find(([, , l]) => l === label);
    if (bucket) {
      const unit = DIMENSION_UNIT[meta.id] ?? 1;
      const [min, max] = bucket;
      return { field, value: label, range: [min === null ? null : min / unit, max === null ? null : max / unit] };
    }
  }
  // A JSON-array value (Genre, Countries) is counted once per show (artist
  // for music), and is never null: an item without one has no row, so its
  // null label is a stored value, and a blank one ([""]) is no value a query
  // can name (an empty array is what "is empty" matches).
  if (meta.category === "json_unnest") return label.trim() === "" ? null : { field, value: label, perShow: true };

  if (meta.category === "stream_group") return streamLanguageFilter(meta, field, label);

  // The card folds a blank stored value into the null label (`foldsBlankValues`).
  if (label.trim() === "") return { field, value: null };
  if (label === meta.nullLabel) {
    // A direct text field's null label also holds any value stored as that
    // very text, merged with the empty rows.
    const type = CONDITION_FIELDS.find((f) => f.value === field)?.type;
    if (meta.category === "direct" && type === "text") return { field, value: label, orEmpty: true };
    return { field, value: null };
  }

  switch (meta.category) {
    case "numeric_bucket":
      return null;
    case "date_bucket": {
      // Its own granularity's label, else a year (a dimension binned by year).
      const between = dateBucketDays(label, meta.dateBucketGranularity ?? "month") ?? dateBucketDays(label, "year");
      return between ? { field, value: label, between } : null;
    }
    default:
      return { field, value: label };
  }
}

/**
 * Whether a custom card shows a dimension's blank stored values ("") under its
 * null label, with the missing ones: so "Unknown" holds both, as its search
 * (`isNull`, which matches both) does. Not for a JSON-array value, whose blank
 * is a value of its own.
 */
export function foldsBlankValues(dimensionId: string): boolean {
  const category = getDimensionMeta(dimensionId)?.category;
  return category === "direct" || category === "stream_group";
}

/**
 * An Audio/Subtitle Language value's search. A known language is the
 * criterion (any stream of the type in that language). The card's null label
 * ("Unknown") counts the items with a stream whose language is missing or
 * stored as that word, so it searches a stream query for either — the plain
 * criterion's "is empty" means "no known language at all" (items without a
 * stream of the type included), and it reads "unknown" as no language.
 */
function streamLanguageFilter(
  meta: { nullLabel: string; streamType?: number },
  field: string,
  label: string,
): BreakdownFilter {
  const stream = meta.streamType === 3 ? "subtitle" : "audio";
  const missing: BreakdownFilter = { field: "sqLanguage", value: null, stream };
  if (label.trim() === "") return missing;
  if (label === meta.nullLabel) {
    return { field: "sqLanguage", value: null, anyOf: [missing, { field: "sqLanguage", value: label, stream }] };
  }
  if (label.toLowerCase() === meta.nullLabel.toLowerCase()) return { field: "sqLanguage", value: label, stream };
  return { field, value: label };
}
