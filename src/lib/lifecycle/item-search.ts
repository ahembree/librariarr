/**
 * The search box on the Matches, Pending and Exceptions pages: a query is
 * split on whitespace into words, each of which must appear in one of an
 * item's fields, and quoted phrases, each of which must be one of its fields
 * exactly. Case- and accent-insensitive.
 * Client-safe: no server imports.
 */

/** Lower-cased, accents stripped, so "Amelie" finds "Amélie". */
function fold(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

/**
 * One term of a query: a word an item's fields must contain, or a quoted
 * phrase one of its fields must be exactly (any case, accents aside).
 */
export interface SearchTerm {
  text: string;
  exact: boolean;
}

/**
 * The query's terms; empty when the query is blank (no search). Text in
 * double quotes is one exact term: `"ER"` finds the show ER, not Heroes,
 * which `ER` alone finds by containing it. The closing quote may be left
 * off, so the list follows the query while it is typed (`"E`, `"ER`).
 */
export function parseItemSearch(query: string): SearchTerm[] {
  const terms: SearchTerm[] = [];
  // Phone keyboards type curly quotes (iOS "smart punctuation" is on by
  // default): read them as the straight quote they stand for.
  const straightened = query.replace(/[\u201c\u201d\u201e\u201f\u2033\u00ab\u00bb]/g, '"');
  for (const m of fold(straightened).matchAll(/"([^"]*)(?:"|$)|([^\s"]+)/g)) {
    if (m[2] !== undefined) {
      terms.push({ text: m[2], exact: false });
      continue;
    }
    const phrase = m[1].trim().replace(/\s+/g, " ");
    if (phrase) terms.push({ text: phrase, exact: true });
  }
  return terms;
}

export type SearchField = string | number | null | undefined;

/** Whether an item's fields answer every term. No terms matches everything. */
export function matchesItemSearch(terms: readonly SearchTerm[], fields: readonly SearchField[]): boolean {
  if (terms.length === 0) return true;
  const values = fields
    .filter((f): f is string | number => f !== null && f !== undefined && f !== "")
    .map((f) => fold(String(f)).trim().replace(/\s+/g, " "));
  return terms.every((term) =>
    term.exact
      ? values.some((value) => value === term.text)
      : values.some((value) => value.includes(term.text)),
  );
}

/** The items that answer the terms (the same array when there are none). */
export function filterBySearch<T>(
  items: readonly T[],
  terms: readonly SearchTerm[],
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
  terms: readonly SearchTerm[],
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
