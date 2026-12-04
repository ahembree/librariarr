/**
 * A dashboard breakdown value turned into a Query page search: a card in
 * "search" click mode builds a `QueryDefinition` for the clicked value and
 * hands it to `/library/query` through sessionStorage, where the page loads it
 * into the builder and runs it once.
 */

import type { Condition, ConditionGroup } from "@/lib/conditions/types";
import { CONDITION_FIELDS } from "@/lib/conditions/fields";
import { DURATION_MS_PER_MIN, MB_IN_BYTES } from "@/lib/conditions/constants";
import { getDimensionMeta } from "@/lib/dashboard/custom-dimensions";
import type { QueryDefinition } from "@/lib/query/types";
import { generateId } from "@/lib/utils";

export type BreakdownMediaType = "MOVIE" | "SERIES" | "MUSIC";

/**
 * What a clicked value searches for: `value` compared with `equals`, or —
 * `value: null` — the field being empty. `orEmpty` also admits empty rows (a
 * bucket such as Quality's "Other" that holds both unknown and missing values).
 * `range` (a numeric bucket, `[min, max)` in the query field's unit, either end
 * open) and `between` (a date range, "YYYY-MM-DD,YYYY-MM-DD", both days
 * included) replace the `equals` comparison.
 */
export interface BreakdownFilter {
  field: string;
  value: string | null;
  orEmpty?: boolean;
  range?: [number | null, number | null];
  between?: string;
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

/**
 * Fields the dashboard counts once per show rather than per episode (Genre,
 * Country). A search on them alone lists shows, so its results match the card.
 */
const SHOW_LEVEL_FIELDS = new Set(["genre", "country"]);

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
  const groups: ConditionGroup[] = list.map((filter) => ({
    id: generateId(),
    condition: "AND",
    rules: rulesOf(filter),
    groups: [],
  }));
  const invalid = new Set(list.flatMap((f) => invalidTypesOf(f.field)));
  if (invalid.size > 0) {
    const scope = mediaTypes.length > 0 ? mediaTypes : ALL_TYPES;
    const valid = scope.filter((t) => !invalid.has(t));
    // Never narrow to nothing: an empty list means every type.
    if (valid.length > 0) mediaTypes = valid;
  }
  const seriesInScope = mediaTypes.length === 0 || mediaTypes.includes("SERIES");
  const perShow = list.length > 0 && list.every((f) => SHOW_LEVEL_FIELDS.has(f.field));
  return {
    mediaTypes: [...mediaTypes],
    serverIds: serverId ? [serverId] : [],
    groups,
    sortBy: "title",
    sortOrder: "asc",
    includeEpisodes: seriesInScope && !perShow,
  };
}

/** Store a query for the Query page to load and run. False when storage is unavailable. */
export function writeQueryHandoff(definition: QueryDefinition, storage: Storage = sessionStorage): boolean {
  try {
    storage.setItem(QUERY_HANDOFF_KEY, JSON.stringify(definition));
    return true;
  } catch {
    return false;
  }
}

/** Take (read and remove) a handed-off query; null when there is none or it is malformed. */
export function takeQueryHandoff(storage: Storage = sessionStorage): QueryDefinition | null {
  try {
    const raw = storage.getItem(QUERY_HANDOFF_KEY);
    if (raw === null) return null;
    storage.removeItem(QUERY_HANDOFF_KEY);
    const def = JSON.parse(raw) as Partial<QueryDefinition> | null;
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

/**
 * The search for one value a custom card shows for `dimensionId`, or null
 * when the label stands for no searchable value. The dimension's null label is
 * the field being empty; a numeric bucket is its range; a date bucket
 * ("YYYY-MM" or "YYYY") is its days.
 */
export function customDimensionFilter(dimensionId: string, label: string): BreakdownFilter | null {
  const meta = getDimensionMeta(dimensionId);
  if (!meta) return null;
  const field = DIMENSION_FIELD[meta.id] ?? meta.id;

  if (meta.category === "numeric_bucket") {
    const bucket = meta.bucketConfig?.ranges.find(([, , l]) => l === label);
    if (bucket) {
      const unit = DIMENSION_UNIT[meta.id] ?? 1;
      const [min, max] = bucket;
      return { field, value: label, range: [min === null ? null : min / unit, max === null ? null : max / unit] };
    }
  }
  if (label.trim() === "") return { field, value: null };
  if (label === meta.nullLabel) {
    // A JSON-array value is never null (an item without one has no row), so
    // the label is a stored value. A direct text field's null label also holds
    // any value stored as that very text, merged with the empty rows.
    if (meta.category === "json_unnest") return { field, value: label };
    const type = CONDITION_FIELDS.find((f) => f.value === field)?.type;
    if (meta.category === "direct" && type === "text") return { field, value: label, orEmpty: true };
    return { field, value: null };
  }

  switch (meta.category) {
    case "numeric_bucket":
      return null;
    case "date_bucket": {
      const month = /^(\d{4})-(\d{2})$/.exec(label);
      if (month) {
        const [, y, m] = month;
        const last = String(lastDayOfMonth(Number(y), Number(m))).padStart(2, "0");
        return { field, value: label, between: `${y}-${m}-01,${y}-${m}-${last}` };
      }
      if (/^\d{4}$/.test(label)) return { field, value: label, between: `${label}-01-01,${label}-12-31` };
      return null;
    }
    default:
      return { field, value: label };
  }
}
