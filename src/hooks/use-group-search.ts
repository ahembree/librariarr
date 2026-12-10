"use client";

import { useCallback, useDeferredValue, useMemo, useState } from "react";
import { parseItemSearch } from "@/lib/lifecycle/item-search";
import { useSetState } from "@/hooks/use-set-state";

/**
 * The search box over a page's rule-set groups (Matches, Pending). While a
 * search is on, every group with a hit is expanded on its own; a click on a
 * group's header collapses it (or opens it again) for this search only, and
 * the expansion chosen without a search comes back once the box is cleared.
 */
export function useGroupSearch(
  expanded: ReadonlySet<string>,
  toggleExpanded: (id: string) => void,
) {
  const [query, setQueryState] = useState("");
  // Filtering a long list per keystroke would hold the input up.
  const deferredQuery = useDeferredValue(query);
  const terms = useMemo(() => parseItemSearch(deferredQuery), [deferredQuery]);
  const searching = terms.length > 0;
  const [collapsedInSearch, { toggle: toggleInSearch, clear: clearCollapsed }] = useSetState<string>();

  const setQuery = useCallback((value: string) => {
    setQueryState(value);
    clearCollapsed();
  }, [clearCollapsed]);

  const isExpanded = useCallback(
    (id: string) => (searching ? !collapsedInSearch.has(id) : expanded.has(id)),
    [searching, collapsedInSearch, expanded],
  );
  const toggle = useCallback(
    (id: string) => (searching ? toggleInSearch(id) : toggleExpanded(id)),
    [searching, toggleInSearch, toggleExpanded],
  );

  return { query, setQuery, terms, searching, isExpanded, toggle };
}
