"use client";

import { BarChart3 } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { AUTO_HEX, OTHER_HEX } from "@/components/dashboard/chart-palette";
import type { CardDisplay } from "@/lib/dashboard/card-display";
import type { BreakdownFilter } from "@/lib/dashboard/breakdown-query";
import {
  BreakdownCard,
  type BreakdownEntry,
} from "@/components/dashboard/breakdown-card";

interface BreakdownChartProps {
  title: string;
  icon?: LucideIcon;
  breakdown: {
    value: string | null;
    type: string;
    _count: number;
    /** The stored value a search compares, when `value` is a display form of it (null: none stored). */
    searchValue?: string | null;
  }[];
  hexColors?: Record<string, string>;
  nullLabel?: string;
  filterType?: "MOVIE" | "SERIES" | "MUSIC";
  lockedFilterType?: boolean;
  availableTypes?: string[];
  /** Transform labels for display. Defaults to toUpperCase. */
  labelTransform?: (value: string) => string;
  /** The card's saved display choices (see `BreakdownCard`). */
  display?: CardDisplay;
  onDisplayChange?: (next: CardDisplay | undefined) => void;
  /** The query field a clicked value searches; with `onSearch`, the card offers search mode. */
  searchField?: string;
  onSearch?: (filter: BreakdownFilter, mediaTypes: ("MOVIE" | "SERIES" | "MUSIC")[]) => void;
  /** The card counts each value once per show (Genre), so a search lists shows. */
  searchPerShow?: boolean;
  /** The types the card counts at all (see `BreakdownCard`). */
  countedTypes?: ("MOVIE" | "SERIES" | "MUSIC")[];
}

/** Generic categorical distribution card (codecs, ratings, genres, …) —
 *  aggregates raw per-type rows into the unified BreakdownCard. Colors
 *  come from the chip-color map when provided, else the shared palette
 *  assigned by rank. */
export function BreakdownChart({
  title,
  icon = BarChart3,
  breakdown,
  hexColors,
  nullLabel = "Unknown",
  filterType,
  lockedFilterType,
  availableTypes,
  labelTransform = (v) => v.toUpperCase(),
  display,
  onDisplayChange,
  searchField,
  onSearch,
  searchPerShow,
  countedTypes,
}: BreakdownChartProps) {
  const aggregated = new Map<string, BreakdownEntry>();
  // Each label's stored value (null: the value is missing), for its search.
  const storedValue = new Map<string, string | null>();
  for (const item of breakdown) {
    const present = item.value != null && item.value.trim() !== "";
    const label = present ? labelTransform(item.value as string) : nullLabel;
    if (!storedValue.has(label)) {
      storedValue.set(label, item.searchValue !== undefined ? item.searchValue : present ? item.value : null);
    }
    const entry =
      aggregated.get(label) ?? { label, movies: 0, series: 0, music: 0 };
    if (item.type === "MOVIE") entry.movies += item._count;
    else if (item.type === "MUSIC") entry.music += item._count;
    else entry.series += item._count;
    aggregated.set(label, entry);
  }

  // Rank by overall total to assign stable palette colors by prominence.
  const entries = Array.from(aggregated.values()).sort(
    (a, b) =>
      b.movies + b.series + b.music - (a.movies + a.series + a.music),
  );
  const hexMap: Record<string, string> = {};
  entries.forEach((e, i) => {
    hexMap[e.label] =
      e.label === "Other" && !hexColors?.[e.label]
        ? OTHER_HEX
        : (hexColors?.[e.label] ??
          // Past the palette, rotate hues deterministically instead of
          // wrapping — a modulo wrap can hand two visible labels the same
          // color once a type filter re-ranks ≥16 values into one view.
          (i < AUTO_HEX.length
            ? AUTO_HEX[i]
            : `oklch(0.7 0.15 ${(i * 47) % 360})`));
  });

  return (
    <BreakdownCard
      title={title}
      icon={icon}
      entries={entries}
      colorFor={(label) => hexMap[label] ?? OTHER_HEX}
      filterType={filterType}
      lockedFilterType={lockedFilterType}
      availableTypes={availableTypes}
      display={display}
      onDisplayChange={onDisplayChange}
      searchFilterFor={
        searchField
          ? (label) =>
              storedValue.has(label)
                ? { field: searchField, value: storedValue.get(label) ?? null, ...(searchPerShow && { perShow: true }) }
                : null
          : undefined
      }
      onSearch={onSearch}
      countedTypes={countedTypes}
    />
  );
}
