/**
 * The search box on the Matches, Pending and Exceptions pages: a query is
 * split on whitespace into terms, and an item answers it when every term
 * appears (case- and accent-insensitive) in at least one of its fields.
 * Client-safe: no server imports.
 */

/** Lower-cased, accents stripped, so "Amelie" finds "Amélie". */
function fold(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/** The query's terms; empty when the query is blank (no search). */
export function parseItemSearch(query: string): string[] {
  return fold(query).split(/\s+/).filter((term) => term.length > 0);
}

export type SearchField = string | number | null | undefined;

/** Whether an item's fields hold every term. No terms matches everything. */
export function matchesItemSearch(terms: readonly string[], fields: readonly SearchField[]): boolean {
  if (terms.length === 0) return true;
  const haystack = fold(
    fields
      .filter((f): f is string | number => f !== null && f !== undefined && f !== "")
      .join("\n"),
  );
  return terms.every((term) => haystack.includes(term));
}

/** The items that answer the terms (the same array when there are none). */
export function filterBySearch<T>(
  items: readonly T[],
  terms: readonly string[],
  fieldsOf: (item: T) => readonly SearchField[],
): T[] {
  if (terms.length === 0) return items as T[];
  return items.filter((item) => matchesItemSearch(terms, fieldsOf(item)));
}

/**
 * Narrows each group's items to the search. While searching, a group none
 * of whose items answer is left out; without a search every group stays,
 * empty ones included.
 */
export function searchGroups<G, T>(
  groups: readonly G[],
  terms: readonly string[],
  itemsOf: (group: G) => readonly T[],
  fieldsOf: (item: T) => readonly SearchField[],
): Array<{ group: G; items: T[] }> {
  const out: Array<{ group: G; items: T[] }> = [];
  for (const group of groups) {
    const items = filterBySearch(itemsOf(group), terms, fieldsOf);
    if (terms.length > 0 && items.length === 0) continue;
    out.push({ group, items });
  }
  return out;
}
