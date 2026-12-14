"use client";

import { useState, useEffect } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import {
  BarChart3,
  PieChart as PieChartIcon,
  TrendingUp,
  Activity,
  Hexagon,
  LayoutGrid,
  Grid3x3,
  Hash,
  CalendarRange,
} from "lucide-react";
import {
  getDimensionsByGroup,
  getDimensionMeta,
  breakdownValueLabel,
  canColorTimeline,
  canCrossTabulate,
  customCardCountsPlays,
  isSubmittableCustomCard,
} from "@/lib/dashboard/custom-dimensions";
import {
  CUSTOM_CARD_ICONS,
  HEATMAP_GRADIENTS,
  type CustomCardConfig,
  type CustomCardIconName,
  type CustomChartType,
  type CustomDimension,
  type TimelineBin,
} from "@/lib/dashboard/card-registry";
import { CustomCardSlot } from "@/components/dashboard/custom-card-slot";
import type { CustomCardUserScope } from "@/lib/dashboard/custom-card-data";

const CHART_TYPES: { type: CustomChartType; label: string; icon: typeof BarChart3 }[] = [
  { type: "bar", label: "Bar", icon: BarChart3 },
  { type: "pie", label: "Pie", icon: PieChartIcon },
  { type: "line", label: "Line", icon: TrendingUp },
  { type: "area", label: "Area", icon: Activity },
  { type: "radar", label: "Radar", icon: Hexagon },
  { type: "treemap", label: "Treemap", icon: LayoutGrid },
  { type: "heatmap", label: "Heatmap", icon: Grid3x3 },
  { type: "count", label: "Count", icon: Hash },
  { type: "timeline", label: "Timeline", icon: CalendarRange },
];

const dimensionGroups = getDimensionsByGroup();

interface CustomCardDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (config: CustomCardConfig) => void;
  initialConfig?: CustomCardConfig;
  /** The dashboard's server and type selection, which the preview is drawn for. */
  serverId?: string;
  filterType?: "MOVIE" | "SERIES" | "MUSIC";
  availableTypes?: string[];
  /** On a media-server user's page: the preview counts only what that account played. */
  userScope?: CustomCardUserScope;
}

export function CustomCardDialog({
  open,
  onOpenChange,
  onConfirm,
  initialConfig,
  serverId,
  filterType,
  availableTypes,
  userScope,
}: CustomCardDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <CustomCardDialogContent
          initialConfig={initialConfig}
          onConfirm={onConfirm}
          onCancel={() => onOpenChange(false)}
          serverId={serverId}
          filterType={filterType}
          availableTypes={availableTypes}
          userScope={userScope}
        />
      )}
    </Dialog>
  );
}

/** Inner form that resets state each time the dialog opens (remounted via conditional render) */
function CustomCardDialogContent({
  initialConfig,
  onConfirm,
  onCancel,
  serverId,
  filterType,
  availableTypes,
  userScope,
}: {
  initialConfig?: CustomCardConfig;
  onConfirm: (config: CustomCardConfig) => void;
  onCancel: () => void;
  serverId?: string;
  filterType?: "MOVIE" | "SERIES" | "MUSIC";
  availableTypes?: string[];
  userScope?: CustomCardUserScope;
}) {
  const [chartType, setChartType] = useState<CustomChartType>(
    initialConfig?.chartType ?? "bar"
  );
  const [dimension, setDimension] = useState<CustomDimension | "">(
    initialConfig?.dimension ?? ""
  );
  const [title, setTitle] = useState(initialConfig?.title ?? "");
  const [topN, setTopN] = useState<number | null>(
    initialConfig?.topN !== undefined ? initialConfig.topN : 10
  );
  const [dimension2, setDimension2] = useState<CustomDimension | "">(
    initialConfig?.dimension2 ?? ""
  );
  const [heatmapGradient, setHeatmapGradient] = useState(
    initialConfig?.heatmapGradient ?? "red-green"
  );
  const [countValues, setCountValues] = useState<Set<string>>(
    new Set(initialConfig?.countValues ?? [])
  );
  const [timelineBin, setTimelineBin] = useState<TimelineBin>(
    initialConfig?.timelineBin ?? "month"
  );
  const [excludeNative, setExcludeNative] = useState(initialConfig?.excludeNative ?? false);
  const [icon, setIcon] = useState<CustomCardIconName | undefined>(
    initialConfig?.icon
  );
  const [fetchedValues, setFetchedValues] = useState<{ key: string; values: string[] } | null>(null);

  // The count's values come from the card's own scope: the user page's
  // account and range, the server, and (over plays) Tracearr's plays only.
  const valuesParams = new URLSearchParams(dimension ? { dimension } : {});
  if (serverId) valuesParams.set("serverId", serverId);
  if (userScope) {
    valuesParams.set("user", userScope.username);
    if (userScope.since) valuesParams.set("since", userScope.since);
  }
  if (excludeNative && dimension && customCardCountsPlays({ dimension })) valuesParams.set("source", "tracearr");
  const valuesKey = chartType === "count" && dimension ? valuesParams.toString() : "";
  const availableValues = fetchedValues?.key === valuesKey ? fetchedValues.values : [];
  const loadingValues = !!valuesKey && fetchedValues?.key !== valuesKey;

  // Fetch available values when dimension changes for count cards
  useEffect(() => {
    if (!valuesKey) return;
    let cancelled = false;
    fetch(`/api/media/stats/custom?${valuesKey}`)
      .then((res) => res.json())
      .then((data) => {
        if (cancelled) return;
        const labels = (data.breakdown ?? [])
          // Same label the card compares the saved selection against.
          .map((r: { value: string | null }) => breakdownValueLabel(r.value, getDimensionMeta(dimension)))
          .filter((v: string, i: number, a: string[]) => a.indexOf(v) === i)
          .sort();
        setFetchedValues({ key: valuesKey, values: labels });
      })
      .catch(() => { if (!cancelled) setFetchedValues({ key: valuesKey, values: [] }); });
    return () => { cancelled = true; };
  }, [valuesKey, dimension]);

  const isEditing = !!initialConfig;
  const isTimeline = chartType === "timeline";
  const dimensionMeta = dimension ? getDimensionMeta(dimension) : undefined;
  // A second dimension picked for another chart type, or before the first
  // dimension changed, may be one this chart cannot use: its select does not
  // offer it. Read it as unset, so the select shows its placeholder (not a
  // blank) and the card can be added.
  const dimension2Meta = dimension2 ? getDimensionMeta(dimension2) : undefined;
  const usableDimension2: CustomDimension | "" = !dimension2Meta
    ? ""
    : isTimeline
      ? (canColorTimeline(dimension, dimension2Meta) ? dimension2 : "")
      : chartType === "heatmap" && dimensionMeta && !canCrossTabulate(dimensionMeta, dimension2Meta)
        ? ""
        : dimension2;
  const canSubmit = isSubmittableCustomCard(chartType, dimension, usableDimension2);
  // A card over plays (a play dimension picked) offers to leave the native ones out.
  const countsPlays = !!dimension && customCardCountsPlays({
    dimension: dimension as CustomDimension,
    dimension2: (chartType === "heatmap" || isTimeline) && usableDimension2 ? usableDimension2 : undefined,
  });

  // The config the form describes, or null until it can be submitted. The
  // preview draws this same object, so what it shows is what Add saves.
  const draftConfig: CustomCardConfig | null = canSubmit
    ? {
        chartType,
        dimension: dimension as CustomDimension,
        ...((chartType === "heatmap" || isTimeline) && usableDimension2 ? { dimension2: usableDimension2 } : {}),
        ...(chartType === "heatmap" ? { heatmapGradient } : {}),
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(chartType !== "count" ? { topN } : {}),
        ...(chartType === "count" && countValues.size > 0 ? { countValues: Array.from(countValues) } : {}),
        ...(isTimeline ? { timelineBin } : {}),
        ...(excludeNative && countsPlays ? { excludeNative: true } : {}),
        ...(icon ? { icon } : {}),
      }
    : null;

  function handleSubmit() {
    if (draftConfig) onConfirm(draftConfig);
  }

  return (
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-4xl">
      <DialogHeader>
        <DialogTitle>{isEditing ? "Edit Custom Card" : "Add Custom Card"}</DialogTitle>
        <DialogDescription>
          Choose a chart type and data dimension to visualize.
        </DialogDescription>
      </DialogHeader>

      <div className="grid gap-6 py-2 md:grid-cols-2">
      <div className="min-w-0 space-y-5">
        {/* Chart type selector */}
        <div className="space-y-2">
          <Label>Chart Type</Label>
          <div className="flex flex-wrap gap-1.5">
            {CHART_TYPES.map(({ type, label, icon: Icon }) => (
              <button
                key={type}
                type="button"
                onClick={() => setChartType(type)}
                className={`flex min-w-14 flex-1 flex-col items-center gap-1.5 rounded-md border px-2 py-2.5 text-xs font-medium transition-colors ${
                  chartType === type
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-border bg-card text-muted-foreground hover:border-muted-foreground/40 hover:text-foreground"
                }`}
              >
                <Icon className="h-4 w-4" />
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* Dimension selector */}
        <div className="space-y-2">
          <Label>{isTimeline ? "Date Field" : "Dimension"}</Label>
          <Select
            value={dimension}
            onValueChange={(val) => {
              // A count card's selected values belong to the dimension they
              // were picked from; kept, the card would count values the new
              // dimension never has and show 0.
              if (val !== dimension) setCountValues(new Set());
              setDimension(val as CustomDimension);
            }}
          >
            <SelectTrigger className="w-full">
              <SelectValue placeholder={isTimeline ? "Select a date field..." : "Select a data dimension..."} />
            </SelectTrigger>
            <SelectContent>
              {Array.from(dimensionGroups.entries())
                .filter(([group]) => !isTimeline || group === "Dates")
                .map(([group, dims]) => (
                <SelectGroup key={group}>
                  <SelectLabel>{group}</SelectLabel>
                  {dims.map((dim) => (
                    <SelectItem key={dim.id} value={dim.id}>
                      {dim.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              ))}
            </SelectContent>
          </Select>
        </div>

        {/* Time bin selector (timeline only) */}
        {isTimeline && (
          <div className="space-y-2">
            <Label>Time Interval</Label>
            <Select value={timelineBin} onValueChange={(val) => setTimelineBin(val as TimelineBin)}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="day">Day</SelectItem>
                <SelectItem value="week">Week</SelectItem>
                <SelectItem value="month">Month</SelectItem>
                <SelectItem value="quarter">Quarter</SelectItem>
                <SelectItem value="year">Year</SelectItem>
              </SelectContent>
            </Select>
          </div>
        )}

        {/* Breakdown dimension (timeline) */}
        {isTimeline && (
          <div className="space-y-2">
            <Label>Color By <span className="text-muted-foreground font-normal">(optional)</span></Label>
            <Select
              value={usableDimension2 || "__none__"}
              onValueChange={(val) => setDimension2(val === "__none__" ? "" : val as CustomDimension)}
            >
              <SelectTrigger className="w-full">
                <SelectValue placeholder="None — show total count" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__none__">None</SelectItem>
                {Array.from(dimensionGroups.entries())
                  .map(([group, dims]) => [group, dims.filter((dim) => canColorTimeline(dimension, dim))] as const)
                  .filter(([, dims]) => dims.length > 0)
                  .map(([group, dims]) => (
                  <SelectGroup key={group}>
                    <SelectLabel>{group}</SelectLabel>
                    {dims.map((dim) => (
                      <SelectItem key={dim.id} value={dim.id}>
                        {dim.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}

        {/* Second dimension (heatmap only) */}
        {chartType === "heatmap" && (
          <div className="space-y-2">
            <Label>Second Dimension (Y-Axis)</Label>
            <Select
              value={usableDimension2}
              onValueChange={(val) => setDimension2(val as CustomDimension)}
            >
              <SelectTrigger className="w-full">
                <SelectValue placeholder="Select second dimension..." />
              </SelectTrigger>
              <SelectContent>
                {Array.from(dimensionGroups.entries())
                  .map(([group, dims]) => [
                    group,
                    dims.filter((dim) => !dimensionMeta || canCrossTabulate(dimensionMeta, dim)),
                  ] as const)
                  .filter(([, dims]) => dims.length > 0)
                  .map(([group, dims]) => (
                  <SelectGroup key={group}>
                    <SelectLabel>{group}</SelectLabel>
                    {dims
                      .map((dim) => (
                        <SelectItem key={dim.id} value={dim.id}>
                          {dim.label}
                        </SelectItem>
                      ))}
                  </SelectGroup>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}

        {/* Heatmap gradient (heatmap only) */}
        {chartType === "heatmap" && (
          <div className="space-y-2">
            <Label>Color Gradient</Label>
            <div className="flex flex-wrap gap-1.5">
              {HEATMAP_GRADIENTS.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  onClick={() => setHeatmapGradient(g.id)}
                  className={`flex items-center gap-2 rounded-md border px-3 py-2 text-xs font-medium transition-colors ${
                    heatmapGradient === g.id
                      ? "border-primary bg-primary/10 text-primary"
                      : "border-border bg-card text-muted-foreground hover:border-muted-foreground/40 hover:text-foreground"
                  }`}
                >
                  <div
                    className="h-3 w-8 rounded-sm"
                    style={{ background: `linear-gradient(to right, ${g.low}, ${g.high})` }}
                  />
                  {g.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Top N (not applicable to count cards; timeline only when breakdown is set) */}
        {chartType !== "count" && (!isTimeline || usableDimension2) && <div className="space-y-2">
          <Label>Show Items</Label>
          <Select
            value={topN === null ? "all" : String(topN)}
            onValueChange={(val) => setTopN(val === "all" ? null : Number(val))}
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {[5, 10, 15, 20].map((n) => (
                <SelectItem key={n} value={String(n)}>
                  Top {n}
                </SelectItem>
              ))}
              <SelectItem value="all">All</SelectItem>
            </SelectContent>
          </Select>
        </div>}

        {/* Value filter (count cards only) */}
        {chartType === "count" && dimension && (
          <div className="space-y-2">
            <Label>
              Count Values <span className="text-muted-foreground font-normal">(optional — all if none selected)</span>
            </Label>
            {loadingValues ? (
              <div className="text-sm text-muted-foreground">Loading...</div>
            ) : availableValues.length === 0 ? (
              <div className="text-sm text-muted-foreground">No values found</div>
            ) : (
              <div className="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto">
                {availableValues.map((val) => {
                  const selected = countValues.has(val);
                  return (
                    <button
                      key={val}
                      type="button"
                      onClick={() => {
                        setCountValues((prev) => {
                          const next = new Set(prev);
                          if (next.has(val)) next.delete(val);
                          else next.add(val);
                          return next;
                        });
                      }}
                      className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                        selected
                          ? "border-primary bg-primary/10 text-primary"
                          : "border-border bg-card text-muted-foreground hover:border-muted-foreground/40 hover:text-foreground"
                      }`}
                    >
                      {val}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Over plays: leave out the media server's own history, which records no stream detail */}
        {countsPlays && (
          <div className="flex items-start justify-between gap-4 rounded-md border p-3">
            <div className="space-y-0.5">
              <Label htmlFor="custom-card-exclude-native">Exclude Native Plays</Label>
              <p className="text-xs text-muted-foreground">
                Count only Tracearr&apos;s plays. A media server&apos;s own history records no stream decision, player or bitrate, so its plays show as Unknown.
              </p>
            </div>
            <Switch id="custom-card-exclude-native" checked={excludeNative} onCheckedChange={setExcludeNative} />
          </div>
        )}

        {/* Optional title */}
        <div className="space-y-2">
          <Label>
            Title <span className="text-muted-foreground font-normal">(optional)</span>
          </Label>
          <Input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Auto-generated from dimension"
            maxLength={100}
          />
        </div>

        {/* Optional icon */}
        <div className="space-y-2">
          <Label>
            Icon <span className="text-muted-foreground font-normal">(optional)</span>
          </Label>
          <div className="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto rounded-md border bg-muted/20 p-2">
            <button
              type="button"
              onClick={() => setIcon(undefined)}
              aria-label="No icon"
              title="No icon"
              className={`flex h-8 w-8 items-center justify-center rounded-md border text-xs transition-colors ${
                icon === undefined
                  ? "border-primary bg-primary/10 text-primary"
                  : "border-transparent text-muted-foreground hover:border-muted-foreground/40 hover:text-foreground"
              }`}
            >
              —
            </button>
            {(Object.entries(CUSTOM_CARD_ICONS) as [CustomCardIconName, typeof CUSTOM_CARD_ICONS[CustomCardIconName]][]).map(([name, Icon]) => (
              <button
                key={name}
                type="button"
                onClick={() => setIcon(name)}
                aria-label={name}
                title={name}
                className={`flex h-8 w-8 items-center justify-center rounded-md border transition-colors ${
                  icon === name
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-transparent text-muted-foreground hover:border-muted-foreground/40 hover:text-foreground"
                }`}
              >
                <Icon className="h-4 w-4" />
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Live preview of the card being configured */}
      <div className="min-w-0 space-y-2 md:sticky md:top-0 md:self-start">
        <Label>Preview</Label>
        <div className="h-96">
          {draftConfig ? (
            <CustomCardSlot
              // Legend items hidden by a click name one dimension's values;
              // a new dimension starts with every value shown.
              key={`${draftConfig.dimension}:${draftConfig.dimension2 ?? ""}`}
              config={draftConfig}
              filterType={filterType}
              serverId={serverId}
              availableTypes={availableTypes}
              userScope={userScope}
            />
          ) : (
            <div className="flex h-full items-center justify-center rounded-xl border border-dashed px-6 text-center text-sm text-muted-foreground">
              {chartType === "heatmap" && dimension
                ? "Choose a second dimension to see a preview."
                : isTimeline
                  ? "Choose a date field to see a preview."
                  : "Choose a dimension to see a preview."}
            </div>
          )}
        </div>
      </div>
      </div>

      <DialogFooter>
        <Button variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button onClick={handleSubmit} disabled={!canSubmit}>
          {isEditing ? "Save" : "Add Card"}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
