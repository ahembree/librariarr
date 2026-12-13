"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useElementSize } from "@/hooks/use-element-size";
import type { BreakdownRow, CrossTabRow, CustomCardData, TimelineData } from "@/lib/dashboard/custom-card-data";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { EyeOff, Search, Settings2 } from "lucide-react";
import { SegmentedToggle } from "@/components/dashboard/insight-card";
import {
  countCardFilters,
  customDimensionFilter,
  dateSetFilter,
  foldsBlankValues,
  timelinePointFilter,
  type BreakdownFilter,
} from "@/lib/dashboard/breakdown-query";
import { customCardRequest } from "@/lib/dashboard/custom-card-data";
import {
  PieChart,
  Pie,
  BarChart,
  Bar,
  LineChart,
  Line,
  AreaChart,
  Area,
  RadarChart,
  Radar,
  Treemap,
  PolarGrid,
  PolarAngleAxis,
  XAxis,
  YAxis,
  Tooltip as RechartsTooltip,
  ResponsiveContainer,
} from "recharts";
import { customCardCountsPlays, customCardTitle, getDimensionMeta } from "@/lib/dashboard/custom-dimensions";
import { CUSTOM_CARD_ICONS, HEATMAP_GRADIENTS, type CustomCardConfig } from "@/lib/dashboard/card-registry";
import { useChipColors } from "@/components/chip-color-provider";
import { FALLBACK_HEX, type ChipColorCategory } from "@/lib/theme/chip-colors";
import { Skeleton } from "@/components/ui/skeleton";
import { AUTO_HEX, OTHER_HEX } from "@/components/dashboard/chart-palette";

const DIMENSION_CHIP_CATEGORY: Partial<Record<string, ChipColorCategory>> = {
  resolution: "resolution",
  dynamicRange: "dynamicRange",
  audioProfile: "audioProfile",
  audioCodec: "audioCodec",
};

/**
 * The heatmap colour `t` (0–1) of the way from `low` to `high`, as a CSS
 * color-mix() so the endpoints can be design tokens (`var(--chart-1)`).
 */
function heatColor(low: string, high: string, t: number): string {
  return `color-mix(in oklab, ${high} ${Math.round(t * 100)}%, ${low})`;
}

function getGradientColors(gradientId?: string) {
  const preset = HEATMAP_GRADIENTS.find((g) => g.id === gradientId) ?? HEATMAP_GRADIENTS[0];
  return { low: preset.low, high: preset.high };
}

type AggregatedEntry = { label: string; count: number; movies: number; series: number; music: number };

// Stable empties, so the memoised heatmap processing below is not re-run on
// every render of a card that has no rows of that kind.
const NO_BREAKDOWN: BreakdownRow[] = [];
const NO_CROSS_TAB: CrossTabRow[] = [];

interface HeatmapCell {
  dim1: string;
  dim2: string;
  count: number;
}

interface HeatmapData {
  cells: HeatmapCell[];
  dim1Labels: string[];
  dim2Labels: string[];
  maxCount: number;
}

interface CustomChartCardProps {
  config: CustomCardConfig;
  /** The type the card shows: its own selection, or the Insights one when locked. */
  filterType?: string;
  lockedFilterType?: boolean;
  availableTypes?: string[];
  /** The card's own type selector, and its change handler (`CustomCardSlot` holds it). */
  localFilter: string;
  onLocalFilterChange: (value: string) => void;
  /** Values clicked off in the legend, and their change handler (saved with the layout by `CustomCardSlot`). */
  hidden: readonly string[];
  onToggleHidden: (label: string) => void;
  /**
   * Whether a click on a value opens the Query page for it instead of hiding
   * it, its setter, and the search itself (`CustomCardSlot` holds all three).
   * Without `onSearch` the card offers no search mode.
   */
  searchMode?: boolean;
  onSearchModeChange?: (search: boolean) => void;
  onSearch?: (filters: BreakdownFilter[]) => void;
  /** The data for the current request is still on its way. */
  loading: boolean;
  /**
   * The current request failed. Shown as an error rather than "No data" or the
   * previous config's data under the edited card's new title.
   */
  failed: boolean;
  /** The current request's data; null while loading or after a failure. */
  data: CustomCardData | null;
  onEditConfig?: (config: CustomCardConfig) => void;
}

/**
 * A custom Insights card's chart. Its data and its type selection come from
 * `CustomCardSlot` (`src/components/dashboard/custom-card-slot.tsx`), which
 * asks for every card's data in one batch.
 */
export function CustomChartCard({
  config,
  filterType,
  lockedFilterType,
  availableTypes,
  localFilter,
  onLocalFilterChange,
  hidden,
  onToggleHidden,
  searchMode: searchModeChoice,
  onSearchModeChange,
  onSearch,
  loading,
  failed,
  data,
  onEditConfig,
}: CustomChartCardProps) {
  const { getHex } = useChipColors();
  const breakdown: BreakdownRow[] = data?.kind === "custom" ? data.breakdown : NO_BREAKDOWN;
  const heatmapRaw: CrossTabRow[] = data?.kind === "crossTab" ? data.rows : NO_CROSS_TAB;
  const timelineData: TimelineData | null = data?.kind === "timeline" ? data.timeline : null;
  const hiddenItems = useMemo(() => new Set(hidden), [hidden]);

  const isHeatmap = config.chartType === "heatmap";
  const isCount = config.chartType === "count";
  const isTimeline = config.chartType === "timeline";

  const toggleHidden = onToggleHidden;

  // Search mode: a value's click opens the Query page for it — a legend
  // entry, a chart element, a heatmap cell or axis label, a timeline point,
  // a Count card's figure.
  const canSearch = Boolean(onSearch);
  const searchMode = canSearch && Boolean(searchModeChoice);
  // An empty list is every item in scope (a Count card summing every value).
  const searchFor = (filters: (BreakdownFilter | null)[]): (() => void) | null =>
    filters.every((f) => f !== null) ? () => onSearch?.(filters as BreakdownFilter[]) : null;

  const meta = getDimensionMeta(config.dimension);
  const meta2 = config.dimension2 ? getDimensionMeta(config.dimension2) : null;
  const cardTitle = customCardTitle(config);

  // Heatmap data processing
  const heatmapData = useMemo(() => {
    if (!isHeatmap) return null;
    return processHeatmapData(
      heatmapRaw,
      filterType,
      config.topN !== undefined ? config.topN : 10,
      { nullLabel: meta?.nullLabel ?? "Unknown", foldBlank: foldsBlankValues(config.dimension) },
      { nullLabel: meta2?.nullLabel ?? "Unknown", foldBlank: config.dimension2 ? foldsBlankValues(config.dimension2) : false },
    );
  }, [isHeatmap, heatmapRaw, filterType, config.topN, config.dimension, config.dimension2, meta?.nullLabel, meta2?.nullLabel]);

  // Standard chart data (non-heatmap)
  const aggregated = !isHeatmap
    ? aggregateBreakdown(breakdown, filterType, meta?.nullLabel ?? "Unknown", foldsBlankValues(config.dimension))
    : [];
  const sorted = aggregated.sort((a, b) => b.count - a.count);
  const topN = config.topN !== undefined ? config.topN : 10;
  const displayed = applyTopN(sorted, topN);
  // The values the "Other" entry stands for once the tail is folded into it:
  // the tail, and a genuine "Other" value in the head it was merged into. One
  // value (a real "Other", or a single folded value) is searched as itself;
  // several are no one value, so have no search.
  const otherMembers =
    topN !== null && sorted.length > topN
      ? [...new Set([...sorted.slice(topN).map((e) => e.label), ...sorted.slice(0, topN).filter((e) => e.label === "Other").map((e) => e.label)])]
      : null;
  const valueSearch = (label: string) =>
    searchFor([
      otherMembers && label === "Other"
        ? otherMembers.length === 1 ? customDimensionFilter(config.dimension, otherMembers[0]) : null
        : customDimensionFilter(config.dimension, label),
    ]);
  // A timeline folds the series past its Top N into an "Other" series; a
  // series named "Other" while every series fits is a genuine value.
  const timelineRequest = isTimeline ? customCardRequest(config, {}) : null;
  const timelineTopN = timelineRequest?.kind === "timeline" ? timelineRequest.topN : undefined;
  const timelineFolded =
    timelineData !== null && typeof timelineTopN === "number" && timelineData.series.length > timelineTopN;
  // A legend entry's click: hide the value, or (search mode) search for it.
  const legendClick = (label: string, search: (() => void) | null) =>
    searchMode ? (search ?? undefined) : () => toggleHidden(label);
  const chipCategory = DIMENSION_CHIP_CATEGORY[config.dimension];
  const allWithColors = displayed.map((entry, i) => {
    // A value with no chip colour of its own (a codec such as DCA or TRUEHD,
    // "Unknown") keeps a palette colour, as the breakdown cards do, rather
    // than every one of them drawing the same grey.
    const chipHex = chipCategory ? getHex(chipCategory, entry.label) : null;
    return {
      ...entry,
      fill: entry.label === "Other"
        ? OTHER_HEX
        : chipHex && chipHex !== FALLBACK_HEX
          ? chipHex
          : AUTO_HEX[i % AUTO_HEX.length],
    };
  });
  const chartData = allWithColors.filter((entry) => !hiddenItems.has(entry.label));

  return (
    <Card className="h-full flex flex-col gap-3">
      {/* The title truncates down to 8rem before the controls wrap below it,
          so a narrow card keeps them inside its border. */}
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div className="flex min-w-0 flex-[1_1_8rem] items-center gap-2.5">
          <span className="grid h-[30px] w-[30px] shrink-0 place-items-center rounded-[8px] border border-border bg-surface-2 text-muted-foreground">
            {(() => {
              const Icon =
                (config.icon && CUSTOM_CARD_ICONS[config.icon]) || Settings2;
              return <Icon className="h-4 w-4" />;
            })()}
          </span>
          <div className="min-w-0">
            <CardTitle className="truncate text-sm font-semibold leading-tight">
              {cardTitle}
            </CardTitle>
            <p className="truncate font-mono text-[10.5px] text-faint">
              {customCardCountsPlays(config) ? (config.excludeNative ? "plays · Tracearr only" : "plays") : "custom chart"}
            </p>
          </div>
        </div>
        {/* Wraps, so a narrow card or phone keeps every control inside its border. */}
        <div className="flex min-w-0 max-w-full shrink-0 flex-wrap items-center gap-2">
          {/* Type filter (only if not locked) */}
          {!lockedFilterType && availableTypes && availableTypes.length > 1 && (
            <Select value={localFilter} onValueChange={onLocalFilterChange}>
              <SelectTrigger className="h-7 w-24 min-w-0 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="ALL">All</SelectItem>
                {availableTypes.map((t) => (
                  <SelectItem key={t} value={t}>
                    {t === "MOVIE" ? "Movies" : t === "SERIES" ? "Series" : "Music"}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {canSearch && onSearchModeChange && (
            <SegmentedToggle
              value={searchMode ? "search" : "hide"}
              onChange={(next) => onSearchModeChange(next === "search")}
              options={[
                { value: "hide", icon: EyeOff, label: "Click a value to hide it" },
                { value: "search", icon: Search, label: "Click a value to search for it" },
              ]}
            />
          )}
          {/* Edit config button */}
          {onEditConfig && (
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              aria-label="Edit chart settings"
              onClick={() => onEditConfig(config)}
            >
              <Settings2 className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="flex-1 min-h-0 flex flex-col">
        {loading ? (
          <div className="flex flex-1 flex-col justify-center gap-2">
            <Skeleton className="h-32 w-full rounded-md" />
            <div className="flex gap-3">
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-3 w-16" />
            </div>
          </div>
        ) : failed ? (
          <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
            Couldn&apos;t load this chart
          </div>
        ) : isCount ? (
          <div className="flex flex-1 items-center justify-center">
            {(() => {
              // Sum from the full pre-topN aggregation, not the post-fold list:
              // values folded into "Other" must still count toward a selection.
              const total = sorted
                .filter((e) => !config.countValues?.length || config.countValues.includes(e.label))
                .reduce((sum, e) => sum + e.count, 0)
                .toLocaleString();
              const search = searchMode ? searchFor(countCardFilters(config.dimension, config.countValues) ?? [null]) : null;
              const figureClass = "font-display text-5xl font-semibold tracking-tight tabular-nums";
              return search ? (
                <button
                  type="button"
                  onClick={search}
                  title="Click to search"
                  className={`${figureClass} rounded-md px-2 transition-opacity hover:opacity-75`}
                >
                  {total}
                </button>
              ) : (
                <span className={figureClass}>{total}</span>
              );
            })()}
          </div>
        ) : isHeatmap ? (
          heatmapData && heatmapData.cells.length > 0 ? (
            <>
              <HeatmapChart
                data={heatmapData}
                gradientId={config.heatmapGradient}
                onCellClick={
                  searchMode && config.dimension2
                    ? (d1, d2) =>
                        searchFor([
                          countedPerItem(customDimensionFilter(config.dimension, d1)),
                          countedPerItem(customDimensionFilter(config.dimension2 as string, d2)),
                        ])?.()
                    : undefined
                }
                onAxisClick={
                  searchMode && config.dimension2
                    ? (axis, label) =>
                        searchFor([
                          countedPerItem(customDimensionFilter(axis === 1 ? config.dimension : (config.dimension2 as string), label)),
                        ])?.()
                    : undefined
                }
              />
              {/* Gradient legend */}
              {(() => {
                const { low, high } = getGradientColors(config.heatmapGradient);
                return (
                  <div className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
                    <span>Low</span>
                    <div
                      className="h-2.5 flex-1 rounded-full"
                      style={{ background: `linear-gradient(to right, color-mix(in srgb, ${low} 10%, transparent), ${high})` }}
                    />
                    <span>High</span>
                  </div>
                );
              })()}
            </>
          ) : (
            <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
              No data available
            </div>
          )
        ) : isTimeline ? (
          timelineData && timelineData.points.length > 0 ? (
            <>
              <TimelineChart
                data={timelineData}
                hiddenItems={hiddenItems}
                onPointClick={
                  searchMode
                    ? (date) =>
                        searchFor([timelinePointFilter(config.dimension, date, config.timelineBin ?? "month")])?.()
                    : undefined
                }
              />
              {timelineData.series.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5">
                  {timelineData.series.map((label, i) => {
                    const isHidden = hiddenItems.has(label);
                    const color = label === "Other" ? OTHER_HEX : AUTO_HEX[i % AUTO_HEX.length];
                    // A series is a value of the breakdown dimension, among the
                    // items with the timeline's date ("Other" past the Top N is
                    // the folded rest, no one value).
                    const onClick = legendClick(
                      label,
                      config.dimension2 && !(timelineFolded && label === "Other")
                        ? searchFor([customDimensionFilter(config.dimension2, label), dateSetFilter(config.dimension)])
                        : null,
                    );
                    return (
                      <div
                        key={label}
                        className={`flex items-center gap-1.5 select-none transition-opacity ${onClick ? "cursor-pointer" : "cursor-default"} ${isHidden ? "opacity-35" : "hover:opacity-80"}`}
                        onClick={onClick}
                        title={searchMode ? (onClick ? `${label} — click to search` : `${label} — no search for this value`) : undefined}
                      >
                        <div
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: isHidden ? OTHER_HEX : color }}
                        />
                        <span className={`text-xs ${isHidden ? "line-through text-muted-foreground" : ""}`}>
                          {label}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          ) : (
            <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
              No data available
            </div>
          )
        ) : allWithColors.length === 0 ? (
          <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
            No data available
          </div>
        ) : (
          <>
            <div className="min-h-48 flex-1">
              <StandardChart
                chartType={config.chartType}
                data={chartData}
                onPick={searchMode ? (label) => valueSearch(label)?.() : undefined}
              />
            </div>
            {/* Legend — click to toggle visibility */}
            <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5">
              {allWithColors.map((entry) => {
                const isHidden = hiddenItems.has(entry.label);
                const onClick = legendClick(entry.label, valueSearch(entry.label));
                return (
                  <div
                    key={entry.label}
                    className={`flex items-center gap-1.5 select-none transition-opacity ${onClick ? "cursor-pointer" : "cursor-default"} ${isHidden ? "opacity-35" : "hover:opacity-80"}`}
                    onClick={onClick}
                    title={searchMode ? (onClick ? `${entry.label} — click to search` : `${entry.label} — no search for this value`) : undefined}
                  >
                    <div
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: isHidden ? OTHER_HEX : entry.fill }}
                    />
                    <span className={`text-xs ${isHidden ? "line-through text-muted-foreground" : ""}`}>
                      {entry.label} ({entry.count.toLocaleString()})
                    </span>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

// ── Data helpers ──────────────────────────────────────────────────

/**
 * A value's label: the dimension's null label for a missing value, and — where
 * the dimension folds them (`foldsBlankValues`) — for a blank one, which its
 * search ("is empty") matches with the missing ones.
 */
function valueLabel(value: string | null, nullLabel: string, foldBlank: boolean): string {
  if (value === null || (foldBlank && value.trim() === "")) return nullLabel;
  return value;
}

/** A value's search on a chart that counted it per item (a heatmap), not once per show. */
function countedPerItem(filter: BreakdownFilter | null): BreakdownFilter | null {
  return filter && { ...filter, perShow: false };
}

function aggregateBreakdown(
  rows: BreakdownRow[],
  filterType: string | undefined,
  nullLabel: string,
  foldBlank: boolean,
): AggregatedEntry[] {
  const map = new Map<string, { movies: number; series: number; music: number }>();

  for (const row of rows) {
    if (filterType && row.type !== filterType) continue;
    const label = valueLabel(row.value, nullLabel, foldBlank);
    const existing = map.get(label) ?? { movies: 0, series: 0, music: 0 };
    if (row.type === "MOVIE") existing.movies += row._count;
    else if (row.type === "SERIES") existing.series += row._count;
    else if (row.type === "MUSIC") existing.music += row._count;
    map.set(label, existing);
  }

  return Array.from(map.entries()).map(([label, counts]) => ({
    label,
    count: counts.movies + counts.series + counts.music,
    ...counts,
  }));
}

function applyTopN(sorted: AggregatedEntry[], topN: number | null): AggregatedEntry[] {
  if (topN === null || sorted.length <= topN) return sorted;
  const top = sorted.slice(0, topN);
  const rest = sorted.slice(topN);
  const otherCount = rest.reduce((sum, e) => sum + e.count, 0);
  if (otherCount > 0) {
    const folded = {
      label: "Other",
      count: otherCount,
      movies: rest.reduce((sum, e) => sum + e.movies, 0),
      series: rest.reduce((sum, e) => sum + e.series, 0),
      music: rest.reduce((sum, e) => sum + e.music, 0),
    };
    // A genuine value literally named "Other" (e.g. the genre/resolution bin
    // "Other") may already be in the head — merge into it rather than pushing a
    // duplicate "Other" key that would double-render and toggle-hide together.
    const existing = top.find((e) => e.label === "Other");
    if (existing) {
      existing.count += folded.count;
      existing.movies += folded.movies;
      existing.series += folded.series;
      existing.music += folded.music;
    } else {
      top.push(folded);
    }
  }
  return top;
}

function processHeatmapData(
  rows: CrossTabRow[],
  filterType: string | undefined,
  topN: number | null,
  dim1: { nullLabel: string; foldBlank: boolean },
  dim2: { nullLabel: string; foldBlank: boolean },
): HeatmapData | null {
  const filtered = filterType ? rows.filter((r) => r.type === filterType) : rows;
  if (filtered.length === 0) return null;

  // Aggregate across types
  const cellMap = new Map<string, number>();
  for (const row of filtered) {
    const d1 = valueLabel(row.dim1, dim1.nullLabel, dim1.foldBlank);
    const d2 = valueLabel(row.dim2, dim2.nullLabel, dim2.foldBlank);
    const key = `${d1}\0${d2}`;
    cellMap.set(key, (cellMap.get(key) ?? 0) + row._count);
  }

  // Per-axis totals for topN ranking
  const dim1Totals = new Map<string, number>();
  const dim2Totals = new Map<string, number>();
  for (const [key, count] of cellMap) {
    const [d1, d2] = key.split("\0");
    dim1Totals.set(d1, (dim1Totals.get(d1) ?? 0) + count);
    dim2Totals.set(d2, (dim2Totals.get(d2) ?? 0) + count);
  }

  let dim1Labels = [...dim1Totals.entries()].sort((a, b) => b[1] - a[1]).map(([l]) => l);
  let dim2Labels = [...dim2Totals.entries()].sort((a, b) => b[1] - a[1]).map(([l]) => l);

  if (topN !== null) {
    dim1Labels = dim1Labels.slice(0, topN);
    dim2Labels = dim2Labels.slice(0, topN);
  }

  const dim1Set = new Set(dim1Labels);
  const dim2Set = new Set(dim2Labels);
  const cells: HeatmapCell[] = [];
  let maxCount = 0;

  for (const [key, count] of cellMap) {
    const [d1, d2] = key.split("\0");
    if (!dim1Set.has(d1) || !dim2Set.has(d2)) continue;
    cells.push({ dim1: d1, dim2: d2, count });
    if (count > maxCount) maxCount = count;
  }

  return { cells, dim1Labels, dim2Labels, maxCount };
}

// ── Tooltip ──────────────────────────────────────────────────────

type ChartDatum = AggregatedEntry & { fill: string };

function CustomTooltip({ active, payload }: { active?: boolean; payload?: { payload: Record<string, unknown> }[] }) {
  if (!active || !payload?.length) return null;
  const d = payload[0].payload;

  // Treemap data shape: { name, size, fill }
  if ("name" in d && "size" in d && !("label" in d)) {
    return (
      <div className="rounded-md border bg-popover px-3 py-2 text-sm shadow-md">
        <p className="font-medium">{String(d.name)}</p>
        <p className="text-muted-foreground">{Number(d.size).toLocaleString()} items</p>
      </div>
    );
  }

  // Standard data shape: { label, count }
  return (
    <div className="rounded-md border bg-popover px-3 py-2 text-sm shadow-md">
      <p className="font-medium">{String(d.label)}</p>
      <p className="text-muted-foreground">{Number(d.count).toLocaleString()} items</p>
    </div>
  );
}

// ── Treemap cell content ─────────────────────────────────────────

function TreemapCell(props: {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  name?: string;
  fill?: string;
}) {
  const { x = 0, y = 0, width = 0, height = 0, name, fill } = props;
  if (width < 4 || height < 4) return null;

  const maxChars = Math.max(3, Math.floor(width / 7));
  const displayName = name && name.length > maxChars ? name.slice(0, maxChars - 1) + "\u2026" : name;

  return (
    <g>
      <rect
        x={x}
        y={y}
        width={width}
        height={height}
        rx={3}
        fill={fill}
        stroke="var(--card)"
        strokeWidth={2}
      />
      {width > 36 && height > 18 && (
        <text
          x={x + width / 2}
          y={y + height / 2}
          textAnchor="middle"
          dominantBaseline="central"
          fill="white"
          fontSize={Math.min(12, Math.max(9, width / 10))}
          fontWeight={500}
          style={{ pointerEvents: "none" }}
        >
          {displayName}
        </text>
      )}
    </g>
  );
}

// ── Heatmap chart (custom SVG) ───────────────────────────────────

function HeatmapChart({
  data,
  gradientId,
  onCellClick,
  onAxisClick,
}: {
  data: HeatmapData;
  gradientId?: string;
  /** Search mode: a filled cell's click searches for its two values. */
  onCellClick?: (dim1: string, dim2: string) => void;
  /** Search mode: an axis label's click searches for its value (axis 1: x, dim1; axis 2: y, dim2). */
  onAxisClick?: (axis: 1 | 2, label: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [tooltip, setTooltip] = useState<{
    x: number;
    y: number;
    dim1: string;
    dim2: string;
    count: number;
  } | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      setContainerWidth(entry.contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const { low, high } = getGradientColors(gradientId);

  const labelPadLeft = 90;
  const labelPadBottom = 60;
  const minCellSize = 20;
  const maxCellSize = 44;

  // Compute cellSize: expand to fill card width when few items
  const availableWidth = containerWidth - labelPadLeft;
  const naturalCellSize = availableWidth > 0 && data.dim1Labels.length > 0
    ? Math.floor(availableWidth / data.dim1Labels.length)
    : 26;
  const cellSize = Math.max(minCellSize, Math.min(maxCellSize, naturalCellSize));

  const gridW = data.dim1Labels.length * cellSize;
  const gridH = data.dim2Labels.length * cellSize;
  const svgW = labelPadLeft + gridW;
  const svgH = gridH + labelPadBottom;

  const cellLookup = useMemo(() => {
    const map = new Map<string, number>();
    for (const cell of data.cells) {
      map.set(`${cell.dim1}\0${cell.dim2}`, cell.count);
    }
    return map;
  }, [data.cells]);

  const handleMouseMove = useCallback(
    (e: React.MouseEvent, dim1: string, dim2: string, count: number) => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      setTooltip({
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
        dim1,
        dim2,
        count,
      });
    },
    [],
  );

  const handleMouseLeave = useCallback(() => setTooltip(null), []);

  return (
    <div ref={containerRef} className="relative min-h-48 flex-1 overflow-auto">
      {containerWidth > 0 && (
        <svg width={svgW} height={svgH}>
          {/* Y-axis labels (dim2) */}
          {data.dim2Labels.map((label, yi) => (
            <text
              key={`y-${yi}`}
              x={labelPadLeft - 6}
              y={yi * cellSize + cellSize / 2}
              textAnchor="end"
              dominantBaseline="central"
              className={onAxisClick ? "fill-muted-foreground cursor-pointer hover:fill-foreground" : "fill-muted-foreground"}
              fontSize={10}
              onClick={onAxisClick ? () => onAxisClick(2, label) : undefined}
            >
              {label.length > 11 ? label.slice(0, 10) + "\u2026" : label}
            </text>
          ))}

          {/* Grid cells */}
          {data.dim2Labels.map((d2, yi) =>
            data.dim1Labels.map((d1, xi) => {
              const count = cellLookup.get(`${d1}\0${d2}`) ?? 0;
              const t = data.maxCount > 0 ? count / data.maxCount : 0;

              return (
                <rect
                  key={`${xi}-${yi}`}
                  x={labelPadLeft + xi * cellSize}
                  y={yi * cellSize}
                  width={cellSize - 2}
                  height={cellSize - 2}
                  rx={3}
                  style={{ fill: count > 0 ? heatColor(low, high, t) : "var(--muted-foreground)" }}
                  opacity={count > 0 ? 1 : 0.08}
                  className={onCellClick && count > 0 ? "cursor-pointer" : undefined}
                  onClick={onCellClick && count > 0 ? () => onCellClick(d1, d2) : undefined}
                  onMouseMove={(e) => handleMouseMove(e, d1, d2, count)}
                  onMouseLeave={handleMouseLeave}
                />
              );
            }),
          )}

          {/* X-axis labels (dim1) */}
          {data.dim1Labels.map((label, xi) => (
            <text
              key={`x-${xi}`}
              x={labelPadLeft + xi * cellSize + cellSize / 2}
              y={gridH + 8}
              textAnchor="end"
              className={onAxisClick ? "fill-muted-foreground cursor-pointer hover:fill-foreground" : "fill-muted-foreground"}
              fontSize={10}
              onClick={onAxisClick ? () => onAxisClick(1, label) : undefined}
              transform={`rotate(-45, ${labelPadLeft + xi * cellSize + cellSize / 2}, ${gridH + 8})`}
            >
              {label.length > 11 ? label.slice(0, 10) + "\u2026" : label}
            </text>
          ))}
        </svg>
      )}

      {/* Floating tooltip */}
      {tooltip && (
        <div
          className="pointer-events-none absolute z-10 rounded-md border bg-popover px-3 py-2 text-sm shadow-md"
          style={{ left: tooltip.x + 12, top: tooltip.y - 10 }}
        >
          <p className="font-medium whitespace-nowrap">
            {tooltip.dim1} &times; {tooltip.dim2}
          </p>
          <p className="text-muted-foreground">{tooltip.count.toLocaleString()} items</p>
        </div>
      )}
    </div>
  );
}

// ── Pan-enabled range slider ─────────────────────────────────────

function PanSlider({ value, onChange }: { value: [number, number]; onChange: (v: [number, number]) => void }) {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startX: number; startRange: [number, number]; mode: "left" | "right" | "pan" } | null>(null);

  const pctToPos = useCallback((pct: number) => {
    const track = trackRef.current;
    if (!track) return 0;
    return (pct / 100) * track.clientWidth;
  }, []);

  const posToPercent = useCallback((x: number) => {
    const track = trackRef.current;
    if (!track) return 0;
    return Math.max(0, Math.min(100, (x / track.clientWidth) * 100));
  }, []);

  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    const track = trackRef.current;
    if (!track) return;

    const rect = track.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const pct = posToPercent(x);

    const leftPos = pctToPos(value[0]);
    const rightPos = pctToPos(value[1]);
    const thumbHit = 8; // px hit zone for thumbs

    let mode: "left" | "right" | "pan";
    if (Math.abs(x - leftPos) <= thumbHit) {
      mode = "left";
    } else if (Math.abs(x - rightPos) <= thumbHit) {
      mode = "right";
    } else if (pct > value[0] && pct < value[1]) {
      mode = "pan";
    } else {
      // Click outside range — jump nearest thumb
      if (pct < value[0]) {
        onChange([Math.round(pct), value[1]]);
      } else {
        onChange([value[0], Math.round(pct)]);
      }
      return;
    }

    dragRef.current = { startX: e.clientX, startRange: [...value] as [number, number], mode };
    e.currentTarget.setPointerCapture(e.pointerId);
  }, [value, onChange, pctToPos, posToPercent]);

  const handlePointerMove = useCallback((e: React.PointerEvent) => {
    const drag = dragRef.current;
    const track = trackRef.current;
    if (!drag || !track) return;

    const deltaPx = e.clientX - drag.startX;
    const deltaPct = (deltaPx / track.clientWidth) * 100;

    if (drag.mode === "pan") {
      const span = drag.startRange[1] - drag.startRange[0];
      let newStart = drag.startRange[0] + deltaPct;
      let newEnd = drag.startRange[1] + deltaPct;
      // Clamp to bounds
      if (newStart < 0) { newStart = 0; newEnd = span; }
      if (newEnd > 100) { newEnd = 100; newStart = 100 - span; }
      onChange([Math.round(newStart), Math.round(newEnd)]);
    } else if (drag.mode === "left") {
      const newLeft = Math.max(0, Math.min(drag.startRange[1] - 1, drag.startRange[0] + deltaPct));
      onChange([Math.round(newLeft), value[1]]);
    } else {
      const newRight = Math.max(drag.startRange[0] + 1, Math.min(100, drag.startRange[1] + deltaPct));
      onChange([value[0], Math.round(newRight)]);
    }
  }, [onChange, value]);

  const handlePointerUp = useCallback(() => {
    dragRef.current = null;
  }, []);

  const leftPct = value[0];
  const widthPct = value[1] - value[0];

  return (
    <div
      ref={trackRef}
      className="relative h-5 w-full cursor-pointer touch-none select-none"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
    >
      {/* Track background */}
      <div className="absolute top-1/2 -translate-y-1/2 h-1.5 w-full rounded-full bg-muted" />
      {/* Active range */}
      <div
        className="absolute top-1/2 -translate-y-1/2 h-1.5 rounded-full bg-primary cursor-grab active:cursor-grabbing"
        style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
      />
      {/* Left thumb */}
      <div
        className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 size-4 rounded-full border border-primary bg-white shadow-sm cursor-ew-resize"
        style={{ left: `${value[0]}%` }}
      />
      {/* Right thumb */}
      <div
        className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 size-4 rounded-full border border-primary bg-white shadow-sm cursor-ew-resize"
        style={{ left: `${value[1]}%` }}
      />
    </div>
  );
}

// ── Timeline chart ───────────────────────────────────────────────

function TimelineTooltip({ active, payload, label }: { active?: boolean; payload?: { dataKey: string; value: number; color: string }[]; label?: string }) {
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded-md border bg-popover px-3 py-2 text-sm shadow-md">
      <p className="font-medium mb-1">{label}</p>
      {payload.map((entry) => (
        <p key={entry.dataKey} className="text-muted-foreground flex items-center gap-1.5">
          <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: entry.color }} />
          {entry.dataKey}: {entry.value.toLocaleString()}
        </p>
      ))}
    </div>
  );
}

function TimelineChart({
  data,
  hiddenItems,
  onPointClick,
}: {
  data: TimelineData;
  hiddenItems: Set<string>;
  /** Search mode: a click on the chart searches the date bucket under the pointer. */
  onPointClick?: (date: string) => void;
}) {
  const [range, setRange] = useState<[number, number]>([0, 100]);
  const margin = { top: 5, right: 10, bottom: 5, left: 10 };
  const hasSeries = data.series.length > 0;
  const pick = useChartPick(onPointClick);

  // Flatten points into recharts format: { date, total, "4K": 10, "1080P": 20, ... }
  const allChartData = useMemo(() => data.points.map((p) => {
    const entry: Record<string, string | number> = { date: p.date, total: p.total };
    if (p.breakdown) {
      for (const [key, value] of Object.entries(p.breakdown)) {
        entry[key] = value;
      }
    }
    return entry;
  }), [data.points]);

  // Slice data to the visible range
  const chartData = useMemo(() => {
    const len = allChartData.length;
    if (len === 0) return allChartData;
    const startIdx = Math.floor((range[0] / 100) * len);
    const endIdx = Math.ceil((range[1] / 100) * len);
    return allChartData.slice(startIdx, Math.max(startIdx + 1, endIdx));
  }, [allChartData, range]);

  const visibleSeries = data.series.filter((s) => !hiddenItems.has(s));

  // Labels for the range endpoints
  const startLabel = chartData.length > 0 ? chartData[0].date : "";
  const endLabel = chartData.length > 0 ? chartData[chartData.length - 1].date : "";
  const isZoomed = range[0] > 0 || range[1] < 100;

  return (
    <div className="flex flex-col h-full">
      <div className="min-h-48 flex-1">
        <ResponsiveContainer width="100%" height="100%" minHeight={200}>
          <AreaChart data={chartData} margin={margin} {...pick}>
            <defs>
              {hasSeries ? (
                visibleSeries.map((label) => {
                  // Color AND gradient id keyed by the series' ORIGINAL index
                  // (same as the Area strokes below) — keying the id by the
                  // visible index desyncs fill hue from stroke/legend once any
                  // series is hidden.
                  const origIdx = data.series.indexOf(label);
                  const color = label === "Other" ? OTHER_HEX : AUTO_HEX[origIdx % AUTO_HEX.length];
                  return (
                    <linearGradient key={label} id={`tl-grad-${origIdx}`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={color} stopOpacity={0.3} />
                      <stop offset="100%" stopColor={color} stopOpacity={0.02} />
                    </linearGradient>
                  );
                })
              ) : (
                <linearGradient id="tl-grad-total" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="var(--chart-1)" stopOpacity={0.3} />
                  <stop offset="100%" stopColor="var(--chart-1)" stopOpacity={0.02} />
                </linearGradient>
              )}
            </defs>
            <XAxis
              dataKey="date"
              tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
              tickLine={false}
              axisLine={false}
              interval="preserveStartEnd"
              angle={-35}
              textAnchor="end"
              height={60}
            />
            <YAxis
              tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
              tickLine={false}
              axisLine={false}
              width={40}
              allowDecimals={false}
            />
            <RechartsTooltip content={<TimelineTooltip />} />
            {hasSeries ? (
              visibleSeries.map((label) => {
                const origIdx = data.series.indexOf(label);
                const color = label === "Other" ? OTHER_HEX : AUTO_HEX[origIdx % AUTO_HEX.length];
                return (
                  <Area
                    key={label}
                    type="monotone"
                    dataKey={label}
                    stroke={color}
                    strokeWidth={1.5}
                    fill={`url(#tl-grad-${origIdx})`}
                    fillOpacity={0.15}
                  />
                );
              })
            ) : (
              <Area
                type="monotone"
                dataKey="total"
                stroke="var(--chart-1)"
                strokeWidth={2}
                fill="url(#tl-grad-total)"
              />
            )}
          </AreaChart>
        </ResponsiveContainer>
      </div>
      {allChartData.length > 1 && (
        <div className="mt-2 space-y-1 px-1">
          <PanSlider value={range} onChange={setRange} />
          <div className="flex items-center justify-between text-[10px] text-muted-foreground">
            <span>{startLabel}</span>
            {isZoomed && (
              <button
                type="button"
                className="text-primary hover:underline"
                onClick={() => setRange([0, 100])}
              >
                Reset
              </button>
            )}
            <span>{endLabel}</span>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Chart renderer ───────────────────────────────────────────────

/** The category under the pointer of a clicked recharts chart (its `activeLabel`). */
function activeLabelOf(state: unknown): string | null {
  const label = (state as { activeLabel?: unknown } | null)?.activeLabel;
  return typeof label === "string" || typeof label === "number" ? String(label) : null;
}

/**
 * Chart props that hand the category under the pointer to `onPick` on a
 * click or tap; none without `onPick`. The chart settles that category from
 * the pointer's move a frame later, but calls its click handler at once — and
 * a tap sends its move and click together, so the click's own `activeLabel`
 * is still the previous tap's (or none). So the move records the category
 * once settled, and the click picks it two frames on.
 */
const POINTER = { cursor: "pointer" } as const;

function useChartPick(onPick?: (label: string) => void) {
  const last = useRef<string | null>(null);
  const record = useCallback((state: unknown) => {
    last.current = activeLabelOf(state);
  }, []);
  const pickRef = useRef(onPick);
  useEffect(() => {
    pickRef.current = onPick;
  });
  const click = useCallback(() => {
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (last.current !== null) pickRef.current?.(last.current);
      }),
    );
  }, []);
  // A style, not a class: the chart's wrapper sets an inline `cursor: default`, which a class cannot beat.
  return onPick ? { onMouseMove: record, onTouchMove: record, onClick: click, style: POINTER } : {};
}

/** The label of a clicked recharts bar or pie sector (its datum is the `payload`). */
function clickedLabel(item: unknown): string | null {
  const payload = (item as { payload?: { label?: unknown } } | null)?.payload;
  return typeof payload?.label === "string" ? payload.label : null;
}

function CustomPieChart({ data, onPick }: { data: ChartDatum[]; onPick?: (label: string) => void }) {
  const [ref, size] = useElementSize<HTMLDivElement>();
  return (
    <div className="flex h-full justify-center">
      <div ref={ref} className="w-full max-w-xs">
        {size && (
          <PieChart width={size.width} height={size.height}>
            <Pie
              data={data}
              dataKey="count"
              nameKey="label"
              cx="50%"
              cy="50%"
              innerRadius="30%"
              outerRadius="80%"
              className={onPick ? "cursor-pointer" : undefined}
              onClick={
                onPick
                  ? (item) => {
                      const label = clickedLabel(item);
                      if (label !== null) onPick(label);
                    }
                  : undefined
              }
            />
            <RechartsTooltip content={<CustomTooltip />} />
          </PieChart>
        )}
      </div>
    </div>
  );
}

function StandardChart({
  chartType,
  data,
  onPick,
}: {
  chartType: string;
  data: ChartDatum[];
  /** Search mode: a click or tap on a value searches for it. */
  onPick?: (label: string) => void;
}) {
  const margin = { top: 5, right: 10, bottom: 5, left: 10 };
  const pick = useChartPick(onPick);

  switch (chartType) {
    case "bar":
      return (
        <ResponsiveContainer width="100%" height="100%" minHeight={200}>
          <BarChart data={data} margin={margin}>
            <XAxis
              dataKey="label"
              tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
              tickLine={false}
              axisLine={false}
              interval={0}
              angle={-35}
              textAnchor="end"
              height={60}
            />
            <YAxis
              tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
              tickLine={false}
              axisLine={false}
              width={40}
            />
            <RechartsTooltip content={<CustomTooltip />} />
            <Bar
              dataKey="count"
              radius={[4, 4, 0, 0]}
              fill="var(--chart-1)"
              className={onPick ? "cursor-pointer" : undefined}
              onClick={
                onPick
                  ? (item) => {
                      const label = clickedLabel(item);
                      if (label !== null) onPick(label);
                    }
                  : undefined
              }
            />
          </BarChart>
        </ResponsiveContainer>
      );

    case "pie":
      return <CustomPieChart data={data} onPick={onPick} />;

    case "line":
      return (
        <ResponsiveContainer width="100%" height="100%" minHeight={200}>
          <LineChart data={data} margin={margin} {...pick}>
            <XAxis
              dataKey="label"
              tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
              tickLine={false}
              axisLine={false}
              interval={0}
              angle={-35}
              textAnchor="end"
              height={60}
            />
            <YAxis
              tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
              tickLine={false}
              axisLine={false}
              width={40}
            />
            <RechartsTooltip content={<CustomTooltip />} />
            <Line
              type="monotone"
              dataKey="count"
              stroke="var(--chart-1)"
              strokeWidth={2}
              dot={{ fill: "var(--chart-1)", r: 4 }}
              activeDot={{ r: 6 }}
            />
          </LineChart>
        </ResponsiveContainer>
      );

    case "area":
      return (
        <ResponsiveContainer width="100%" height="100%" minHeight={200}>
          <AreaChart data={data} margin={margin} {...pick}>
            <defs>
              <linearGradient id="customAreaGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--chart-1)" stopOpacity={0.3} />
                <stop offset="100%" stopColor="var(--chart-1)" stopOpacity={0.02} />
              </linearGradient>
            </defs>
            <XAxis
              dataKey="label"
              tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
              tickLine={false}
              axisLine={false}
              interval={0}
              angle={-35}
              textAnchor="end"
              height={60}
            />
            <YAxis
              tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
              tickLine={false}
              axisLine={false}
              width={40}
            />
            <RechartsTooltip content={<CustomTooltip />} />
            <Area
              type="monotone"
              dataKey="count"
              stroke="var(--chart-1)"
              strokeWidth={2}
              fill="url(#customAreaGrad)"
            />
          </AreaChart>
        </ResponsiveContainer>
      );

    case "radar":
      return (
        <ResponsiveContainer width="100%" height="100%" minHeight={200}>
          <RadarChart data={data} cx="50%" cy="50%" outerRadius="75%" {...pick}>
            <PolarGrid stroke="var(--border)" />
            <PolarAngleAxis
              dataKey="label"
              tick={{ fontSize: 10, fill: "var(--muted-foreground)" }}
            />
            <RechartsTooltip content={<CustomTooltip />} />
            <Radar
              dataKey="count"
              stroke="var(--chart-1)"
              fill="var(--chart-1)"
              fillOpacity={0.2}
              strokeWidth={2}
            />
          </RadarChart>
        </ResponsiveContainer>
      );

    case "treemap": {
      const treemapData = data.map((d) => ({
        name: d.label,
        size: d.count,
        fill: d.fill,
      }));
      return (
        <ResponsiveContainer width="100%" height="100%" minHeight={200}>
          <Treemap
            data={treemapData}
            dataKey="size"
            aspectRatio={4 / 3}
            isAnimationActive={false}
            content={<TreemapCell />}
            style={onPick ? POINTER : undefined}
            onClick={
              onPick
                ? (node: unknown) => {
                    const name = (node as { name?: unknown } | null)?.name;
                    if (typeof name === "string") onPick(name);
                  }
                : undefined
            }
          >
            <RechartsTooltip content={<CustomTooltip />} />
          </Treemap>
        </ResponsiveContainer>
      );
    }

    default:
      return null;
  }
}
