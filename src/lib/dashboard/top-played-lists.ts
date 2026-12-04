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
