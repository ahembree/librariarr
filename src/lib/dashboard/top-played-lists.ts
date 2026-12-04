/**
 * Which of Top Played's three lists (movies, series, music) a card shows.
 *
 * A list shows when the Insights type filter allows it, the library has that
 * type (a type whose libraries were all removed or turned off has no list —
 * it could only ever be empty), and the card has not hidden it (its saved
 * `display.hidden` holds the type). Hiding never leaves a card with no list:
 * when every remaining list is hidden, the hidden choice is ignored.
 */

import type { CardMediaType } from "@/lib/dashboard/card-display";

export const TOP_PLAYED_TYPES: readonly CardMediaType[] = ["MOVIE", "SERIES", "MUSIC"];

export const TOP_PLAYED_LIST_LABELS: Record<CardMediaType, string> = {
  MOVIE: "Movies",
  SERIES: "Series",
  MUSIC: "Music",
};

/**
 * The types the card can list: those the filter allows and the library has.
 * Unknown library types (`availableTypes` undefined or empty) allow every type.
 */
export function topPlayedListTypes(
  filterType: CardMediaType | undefined,
  availableTypes: readonly string[] | undefined,
): CardMediaType[] {
  const known = availableTypes && availableTypes.length > 0;
  return TOP_PLAYED_TYPES.filter(
    (t) => (!filterType || filterType === t) && (!known || availableTypes.includes(t)),
  );
}

/** The listable types the card shows, after its hidden choice (never none when one is listable). */
export function visibleTopPlayedTypes(
  listTypes: readonly CardMediaType[],
  hidden: readonly string[] | undefined,
): CardMediaType[] {
  const shown = listTypes.filter((t) => !hidden?.includes(t));
  return shown.length > 0 ? shown : [...listTypes];
}

/**
 * The card's hidden values after turning list `type` on or off, built from
 * what is on screen rather than the saved values: when every listable type is
 * saved as hidden the card shows them all, and editing the saved values alone
 * would change nothing. Values for types the card cannot list now (a library
 * removed, a filter set) are kept, so they apply again when the type returns.
 */
export function toggleTopPlayedList(
  listTypes: readonly CardMediaType[],
  shownTypes: readonly CardMediaType[],
  hidden: readonly string[] | undefined,
  type: CardMediaType,
  on: boolean,
): string[] {
  const kept = (hidden ?? []).filter((v) => !listTypes.includes(v as CardMediaType));
  const shownAfter = new Set(shownTypes);
  if (on) shownAfter.add(type);
  else shownAfter.delete(type);
  if (shownAfter.size === 0) return [...(hidden ?? [])];
  return [...kept, ...listTypes.filter((t) => !shownAfter.has(t))];
}
