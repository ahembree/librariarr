/**
 * A dashboard breakdown value turned into a Query page search: a card in
 * "search" click mode builds a `QueryDefinition` for the clicked value and
 * hands it to `/library/query` through sessionStorage, where the page loads it
 * into the builder and runs it once.
 */

import type { Condition, ConditionGroup } from "@/lib/conditions/types";
import type { QueryDefinition } from "@/lib/query/types";
import { generateId } from "@/lib/utils";

export type BreakdownMediaType = "MOVIE" | "SERIES" | "MUSIC";

/**
 * What a clicked value searches for: `value` compared with `equals`, or —
 * `value: null` — the field being empty. `orEmpty` also admits empty rows (a
 * bucket such as Quality's "Other" that holds both unknown and missing values).
 */
export interface BreakdownFilter {
  field: string;
  value: string | null;
  orEmpty?: boolean;
}

/** The sessionStorage key the dashboard writes and the Query page consumes once. */
export const QUERY_HANDOFF_KEY = "query-builder-handoff";

/** The URL the dashboard opens after writing a handoff. */
export const QUERY_PAGE_URL = "/library/query";

function rule(field: string, operator: string, value: string, condition: "AND" | "OR"): Condition {
  return { id: generateId(), field, operator, value, condition };
}

/**
 * The query for one breakdown value: the value's rule(s) in one group, scoped
 * to the card's media types and the dashboard's server. Series results list
 * episodes, as the cards count them.
 */
export function buildBreakdownQuery(
  filter: BreakdownFilter,
  mediaTypes: readonly BreakdownMediaType[],
  serverId?: string,
): QueryDefinition {
  const rules: Condition[] =
    filter.value === null
      ? [rule(filter.field, "isNull", "", "AND")]
      : [
          rule(filter.field, "equals", filter.value, "AND"),
          ...(filter.orEmpty ? [rule(filter.field, "isNull", "", "OR")] : []),
        ];
  const group: ConditionGroup = { id: generateId(), condition: "AND", rules, groups: [] };
  return {
    mediaTypes: [...mediaTypes],
    serverIds: serverId ? [serverId] : [],
    groups: [group],
    sortBy: "title",
    sortOrder: "asc",
    includeEpisodes: mediaTypes.length === 0 || mediaTypes.includes("SERIES"),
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
