/**
 * A dashboard card's own display choices — its view, how many values it
 * lists, its type pick, the values left out of its totals, (Top Played) its
 * time range and (Seerr Requests) its table sort — saved with the
 * layout (`CardEntry.display`), so they survive a reload and entering or
 * leaving the layout editor. Only what differs from the defaults is stored.
 */

import { isPlayRange, type PlayRange } from "@/lib/dashboard/play-range";

export type CardMediaType = "MOVIE" | "SERIES" | "MUSIC";

/** A card's own type pick: one type, or "ALL" — every type, whatever the Insights filter says. */
export type CardTypePick = "ALL" | CardMediaType;

/** The Seerr Requests table's sortable columns. */
export const SEERR_SORT_COLUMNS = ["user", "total", "movies", "moviePct", "series", "seriesPct", "overallPct"] as const;
export type SeerrSortColumn = (typeof SEERR_SORT_COLUMNS)[number];
export type SortDir = "asc" | "desc";

export interface CardDisplay {
  /**
   * Breakdown cards: proportion strips ("bars", the default) or a donut.
   * Seerr Requests: the ranked list (the default) or the full table.
   */
  view?: "donut" | "table";
  /**
   * Breakdown cards: values listed before the rest fold into "Other"; Seerr
   * Requests: users its list ranks. 5 by default; null lists them all.
   */
  topN?: number | null;
  /** Seerr Requests: the table's sort column; absent is Total. */
  sortBy?: SeerrSortColumn;
  /** Seerr Requests: the table's sort direction; absent is the column's own default. */
  sortDir?: SortDir;
  /**
   * The card's own type pick. Absent, the card follows the Insights type
   * filter; set, it overrides that filter until the filter is changed again
   * (the dashboard then clears every card's pick).
   */
  type?: CardTypePick;
  /** Values left out of the card's totals (clicked off in its list or legend). */
  hidden?: string[];
  /** Top Played: the time-range preset its lists rank plays over; absent is all time. */
  range?: PlayRange;
  /**
   * Breakdown cards: what clicking a value does — hide it from the totals
   * (absent, the default) or open the Query page searching for it.
   */
  click?: "search";
}

const TOP_N_CHOICES = [5, 10, 15, 20] as const;
const DEFAULT_TOP_N = 5;
/** Bounds on a card's hidden values, so a layout stays well inside the saved size cap. */
export const MAX_HIDDEN_VALUES = 30;
const MAX_HIDDEN_VALUE_LENGTH = 100;

const TYPE_PICKS = new Set<string>(["ALL", "MOVIE", "SERIES", "MUSIC"]);
const DISPLAY_KEYS = new Set(["view", "topN", "type", "hidden", "range", "click", "sortBy", "sortDir"]);
const VIEWS = new Set<unknown>(["donut", "table"]);

function isSortBy(value: unknown): value is SeerrSortColumn {
  return (SEERR_SORT_COLUMNS as readonly unknown[]).includes(value);
}

function isSortDir(value: unknown): value is SortDir {
  return value === "asc" || value === "desc";
}

/** A column's own sort direction: names A–Z, figures highest first. */
export function defaultSortDir(column: SeerrSortColumn): SortDir {
  return column === "user" ? "asc" : "desc";
}

function isTopN(value: unknown): value is number | null {
  return value === null || (TOP_N_CHOICES as readonly unknown[]).includes(value);
}

function isHiddenValue(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_HIDDEN_VALUE_LENGTH;
}

/** Whether a saved `display` is well formed: known keys only, each in range. */
export function isValidCardDisplay(raw: unknown): raw is CardDisplay {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const display = raw as Record<string, unknown>;
  for (const key of Object.keys(display)) if (!DISPLAY_KEYS.has(key)) return false;
  if (display.view !== undefined && !VIEWS.has(display.view)) return false;
  if (display.sortBy !== undefined && !isSortBy(display.sortBy)) return false;
  if (display.sortDir !== undefined && !isSortDir(display.sortDir)) return false;
  if (display.click !== undefined && display.click !== "search") return false;
  if (display.topN !== undefined && !isTopN(display.topN)) return false;
  if (display.type !== undefined && !(typeof display.type === "string" && TYPE_PICKS.has(display.type))) return false;
  if (display.range !== undefined && !isPlayRange(display.range)) return false;
  if (display.hidden !== undefined) {
    if (!Array.isArray(display.hidden) || display.hidden.length > MAX_HIDDEN_VALUES) return false;
    if (!display.hidden.every(isHiddenValue)) return false;
  }
  return true;
}

/**
 * A saved `display` with anything malformed dropped (a layout saved by an
 * older or newer version still loads), or undefined when nothing is left.
 */
export function normalizeCardDisplay(raw: unknown): CardDisplay | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const display = raw as Record<string, unknown>;
  const hidden = Array.isArray(display.hidden)
    ? [...new Set(display.hidden.filter(isHiddenValue))].slice(0, MAX_HIDDEN_VALUES)
    : [];
  return withDisplay(undefined, {
    ...(VIEWS.has(display.view) && { view: display.view as "donut" | "table" }),
    ...(isSortBy(display.sortBy) && { sortBy: display.sortBy }),
    ...(isSortDir(display.sortDir) && { sortDir: display.sortDir }),
    ...(display.click === "search" && { click: "search" as const }),
    ...(isTopN(display.topN) && { topN: display.topN }),
    ...(typeof display.type === "string" && TYPE_PICKS.has(display.type) && { type: display.type as CardTypePick }),
    ...(isPlayRange(display.range) && { range: display.range }),
    hidden,
  });
}

/**
 * `current` with `patch` applied — a key present in the patch with the value
 * undefined clears it — and every value equal to its default dropped. Undefined
 * when nothing differs from the defaults, so a card left at them stores nothing.
 */
export function withDisplay(current: CardDisplay | undefined, patch: Partial<CardDisplay>): CardDisplay | undefined {
  const merged: CardDisplay = { ...current, ...patch };
  const next: CardDisplay = {};
  if (merged.view === "donut" || merged.view === "table") next.view = merged.view;
  // A sort is stored only where it differs from the default (Total, highest first).
  const sortBy = merged.sortBy ?? "total";
  const sortDir = merged.sortDir ?? defaultSortDir(sortBy);
  if (sortBy !== "total") next.sortBy = sortBy;
  if (sortDir !== defaultSortDir(sortBy)) next.sortDir = sortDir;
  if (merged.topN !== undefined && merged.topN !== DEFAULT_TOP_N) next.topN = merged.topN;
  if (merged.type !== undefined) next.type = merged.type;
  if (merged.hidden && merged.hidden.length > 0) next.hidden = merged.hidden;
  if (merged.range !== undefined) next.range = merged.range;
  if (merged.click === "search") next.click = "search";
  return Object.keys(next).length > 0 ? next : undefined;
}

/** Whether two cards' display choices are the same (a re-read layout carries equal copies). */
export function sameCardDisplay(a: CardDisplay | undefined, b: CardDisplay | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return a === undefined && b === undefined;
  const hiddenA = a.hidden ?? [];
  const hiddenB = b.hidden ?? [];
  return (
    a.view === b.view &&
    a.topN === b.topN &&
    a.type === b.type &&
    a.range === b.range &&
    a.click === b.click &&
    a.sortBy === b.sortBy &&
    a.sortDir === b.sortDir &&
    hiddenA.length === hiddenB.length &&
    hiddenA.every((v, i) => v === hiddenB[i])
  );
}

/** `hidden` with `value` added, or removed when it is already there (capped at `MAX_HIDDEN_VALUES`). */
export function toggleHiddenValue(hidden: readonly string[] | undefined, value: string): string[] {
  const list = hidden ?? [];
  if (list.includes(value)) return list.filter((v) => v !== value);
  if (!isHiddenValue(value) || list.length >= MAX_HIDDEN_VALUES) return [...list];
  return [...list, value];
}

/**
 * The type a card shows: its own pick, else the Insights filter. A pick of a
 * type the library no longer has is ignored (the card's selector no longer
 * offers it, so it could not be cleared there). Undefined means every type.
 */
export function effectiveCardType(
  pick: CardTypePick | undefined,
  filterType: CardMediaType | undefined,
  availableTypes: readonly string[] | undefined,
): CardMediaType | undefined {
  if (pick === undefined) return filterType;
  if (pick === "ALL") return undefined;
  const available = !availableTypes || availableTypes.length === 0 || availableTypes.includes(pick);
  return available ? pick : filterType;
}

/**
 * The cards with every type pick cleared, for a change of the Insights type
 * filter — the same array when no card had one, so nothing is saved for nothing.
 */
export function clearTypePicks<T extends { display?: CardDisplay }>(cards: T[]): T[] {
  if (!cards.some((c) => c.display?.type !== undefined)) return cards;
  return cards.map((c) => {
    if (c.display?.type === undefined) return c;
    const display = withDisplay(c.display, { type: undefined });
    const { display: _old, ...rest } = c;
    void _old;
    return (display ? { ...rest, display } : rest) as T;
  });
}
