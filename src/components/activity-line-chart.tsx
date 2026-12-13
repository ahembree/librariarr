"use client";

import { useEffect, useRef, useState } from "react";
import { formatDayKey, formatMonth } from "@/lib/format";

export type ActivityUnit = "day" | "week" | "month";
export type ActivityMediaType = "MOVIE" | "SERIES" | "MUSIC";
export const ACTIVITY_MEDIA_TYPES: readonly ActivityMediaType[] = ["MOVIE", "SERIES", "MUSIC"];

export interface ActivityPoint {
  /** The bucket's first day, `YYYY-MM-DD` (UTC). */
  start: string;
  plays: number;
  /** `plays` split per media type. */
  byType: Record<ActivityMediaType, number>;
}

/**
 * One line per media type. Chart tokens, in a fixed order, validated together
 * against the dark card surface (dataviz `validate_palette.js --pairs all`:
 * lightness band, chroma, CVD ΔE 9.2 at worst, normal-vision ΔE 25.8,
 * contrast). The media types' identity tokens (sky, purple, green) were tried
 * first and fail CVD separation (sky against purple, ΔE 4.0 deutan); these
 * keep sky for Movie and purple for Series, and give Music a red the others
 * can be told from. The legend's labels carry identity, never colour alone.
 */
export const ACTIVITY_TYPE_SERIES: Record<ActivityMediaType, { label: string; color: string }> = {
  MOVIE: { label: "Movie", color: "var(--chart-14)" },
  SERIES: { label: "Series", color: "var(--chart-4)" },
  MUSIC: { label: "Music", color: "var(--chart-5)" },
};

/** The single line's colour when the plays are combined. */
const COMBINED_COLOR = "var(--chart-1)";

/** A bucket's name: its day, the week it starts, or its month. */
export function activityBucketLabel(unit: ActivityUnit, start: string, long: boolean): string {
  if (unit === "month") return formatMonth(start.slice(0, 7), { withYear: long });
  const day = formatDayKey(start, { withYear: long });
  return unit === "week" && long ? `Week of ${day}` : day;
}

/**
 * The y-axis top: twice a 1-2-5 step at or above half the busiest bucket, so
 * the three gridlines (0, the step, the top) land on whole numbers.
 */
export function niceAxisMax(max: number): number {
  const half = Math.max(1, Math.ceil(max / 2));
  const magnitude = 10 ** Math.floor(Math.log10(half));
  const step = [1, 2, 5, 10].map((m) => m * magnitude).find((s) => s >= half) ?? half;
  return step * 2;
}

/**
 * Where each end label sits: at its line's last value, pushed apart (keeping
 * their order) so no two are closer than `gap` pixels, and kept inside
 * [`top`, `bottom`].
 */
export function spreadLabels(ys: number[], gap: number, top: number, bottom: number): number[] {
  const order = ys.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y);
  const placed = order.map((o) => o.y);
  for (let k = 1; k < placed.length; k++) placed[k] = Math.max(placed[k], placed[k - 1] + gap);
  // Pushed past the bottom: walk back up.
  const overflow = placed.length > 0 ? placed[placed.length - 1] - bottom : 0;
  if (overflow > 0) for (let k = 0; k < placed.length; k++) placed[k] -= overflow;
  for (let k = placed.length - 2; k >= 0; k--) placed[k] = Math.min(placed[k], placed[k + 1] - gap);
  const out = new Array<number>(ys.length);
  order.forEach((o, k) => { out[o.i] = Math.max(top, placed[k]); });
  return out;
}

interface Series {
  key: string;
  label: string;
  color: string;
  values: number[];
}

const HEIGHT = 200;
const PAD = { top: 12, right: 12, bottom: 24, left: 40 };
/** Room on the right for the lines' end labels when there are several. */
const END_LABEL_PX = 56;
const END_LABEL_GAP = 14;
/** The room one x-axis label needs, so labels never collide. */
const LABEL_SPACING_PX = 72;
/** Past this many points the markers would crowd the line: only the hovered one is drawn. */
const MAX_MARKERS = 40;

const fmt = (n: number) => n.toLocaleString();
const plural = (n: number) => `${fmt(n)} ${n === 1 ? "play" : "plays"}`;

/**
 * Plays over time: one line for every play (`mode` "combined"), or one per
 * media type that is not in `hidden` ("type"), with a point per day, week or
 * month and the y-axis scaled to the busiest point drawn. Hover, a tap, or
 * focus and the arrow keys show a crosshair and the point's plays; a screen
 * reader reads the list of points.
 */
export function ActivityLineChart({
  points,
  unit,
  mode = "combined",
  hidden,
}: {
  points: ActivityPoint[];
  unit: ActivityUnit;
  mode?: "combined" | "type";
  /** Media types left out of the per-type view. */
  hidden?: ReadonlySet<ActivityMediaType>;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [active, setActive] = useState<number | null>(null);

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)));
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  const series: Series[] = mode === "combined"
    ? [{ key: "all", label: "All plays", color: COMBINED_COLOR, values: points.map((p) => p.plays) }]
    : ACTIVITY_MEDIA_TYPES.filter((t) => !hidden?.has(t)).map((t) => ({
      key: t,
      label: ACTIVITY_TYPE_SERIES[t].label,
      color: ACTIVITY_TYPE_SERIES[t].color,
      values: points.map((p) => p.byType[t]),
    }));
  const labelled = series.length > 1;

  const n = points.length;
  const axisMax = niceAxisMax(Math.max(0, ...series.flatMap((s) => s.values)));
  const right = PAD.right + (labelled ? END_LABEL_PX : 0);
  const plotW = Math.max(0, width - PAD.left - right);
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const x = (i: number) => PAD.left + (n <= 1 ? plotW / 2 : (i * plotW) / (n - 1));
  const y = (v: number) => PAD.top + plotH - (v / axisMax) * plotH;
  const pathOf = (values: number[]) =>
    values.map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const ticks = [0, axisMax / 2, axisMax];
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / LABEL_SPACING_PX))));
  const markers = n <= MAX_MARKERS;
  const endYs = labelled ? spreadLabels(series.map((s) => y(s.values[n - 1] ?? 0)), END_LABEL_GAP, PAD.top, y(0)) : [];

  const indexAt = (clientX: number, rect: DOMRect) => {
    if (n <= 1) return 0;
    const i = Math.round(((clientX - rect.left - PAD.left) / plotW) * (n - 1));
    return Math.min(n - 1, Math.max(0, i));
  };

  const total = points.reduce((sum, p) => sum + p.plays, 0);
  const describe = (p: ActivityPoint) => {
    const parts = ACTIVITY_MEDIA_TYPES.filter((t) => p.byType[t] > 0).map((t) => `${ACTIVITY_TYPE_SERIES[t].label} ${fmt(p.byType[t])}`);
    return `${activityBucketLabel(unit, p.start, true)}: ${plural(p.plays)}${parts.length > 0 ? ` (${parts.join(", ")})` : ""}`;
  };

  return (
    <div ref={boxRef} className="relative" style={{ height: HEIGHT }}>
      {width > 0 && (
        <svg
          width={width}
          height={HEIGHT}
          role="img"
          aria-label={`Plays per ${unit}: ${plural(total)} over ${n} ${unit}s`}
          tabIndex={0}
          className="block touch-pan-y rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onPointerMove={(e) => setActive(indexAt(e.clientX, e.currentTarget.getBoundingClientRect()))}
          // A tap fires no move: the press shows the point, and it stays until
          // the next tap or the chart loses focus.
          onPointerDown={(e) => setActive(indexAt(e.clientX, e.currentTarget.getBoundingClientRect()))}
          onPointerLeave={(e) => {
            if (e.pointerType === "mouse") setActive(null);
          }}
          onBlur={() => setActive(null)}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault();
              const delta = e.key === "ArrowLeft" ? -1 : 1;
              setActive((i) => Math.min(n - 1, Math.max(0, (i ?? (delta > 0 ? -1 : n)) + delta)));
            } else if (e.key === "Escape") {
              setActive(null);
            }
          }}
        >
          {ticks.map((t) => (
            <g key={t}>
              <line x1={PAD.left} x2={PAD.left + plotW} y1={y(t)} y2={y(t)} stroke="var(--border)" strokeWidth={1} />
              <text
                x={PAD.left - 8}
                y={y(t)}
                textAnchor="end"
                dominantBaseline="middle"
                className="fill-muted-foreground font-mono text-[10px] tabular-nums"
              >
                {fmt(t)}
              </text>
            </g>
          ))}
          {points.map((p, i) =>
            i % labelEvery === 0 ? (
              <text
                key={p.start}
                x={x(i)}
                y={HEIGHT - 6}
                // The first and last labels stay inside the chart.
                textAnchor={n > 1 && i === 0 ? "start" : n > 1 && i === n - 1 ? "end" : "middle"}
                className="fill-muted-foreground font-mono text-[10px]"
              >
                {activityBucketLabel(unit, p.start, false)}
              </text>
            ) : null,
          )}
          {mode === "combined" && n > 1 && (
            <path
              d={`${pathOf(series[0].values)} L${x(n - 1).toFixed(1)},${y(0)} L${x(0).toFixed(1)},${y(0)} Z`}
              fill={COMBINED_COLOR}
              fillOpacity={0.1}
            />
          )}
          {series.map((s) => (
            <path key={s.key} d={pathOf(s.values)} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          ))}
          {active != null && (
            <line x1={x(active)} x2={x(active)} y1={PAD.top} y2={y(0)} stroke="var(--muted-foreground)" strokeWidth={1} strokeDasharray="3 3" />
          )}
          {series.map((s) =>
            s.values.map((v, i) =>
              markers || i === active ? (
                <circle
                  key={`${s.key}:${points[i].start}`}
                  cx={x(i)}
                  cy={y(v)}
                  r={i === active ? 5 : 4}
                  fill={s.color}
                  stroke="var(--card)"
                  strokeWidth={2}
                />
              ) : null,
            ),
          )}
          {labelled &&
            series.map((s, k) => (
              <text
                key={s.key}
                x={PAD.left + plotW + 8}
                y={endYs[k]}
                dominantBaseline="middle"
                className="fill-foreground text-[11px] font-medium"
              >
                {s.label}
              </text>
            ))}
        </svg>
      )}
      {active != null && points[active] && (
        <div
          className="pointer-events-none absolute top-0 z-10 rounded-md border bg-popover px-2.5 py-1.5 text-xs shadow-md"
          style={{
            left: Math.min(Math.max(x(active), 80), Math.max(80, width - 80)),
            transform: "translateX(-50%)",
          }}
          aria-hidden
        >
          <div className="whitespace-nowrap text-muted-foreground">{activityBucketLabel(unit, points[active].start, true)}</div>
          {mode === "combined" ? (
            <div className="whitespace-nowrap font-mono font-semibold tabular-nums">{plural(points[active].plays)}</div>
          ) : (
            series.map((s) => (
              <div key={s.key} className="flex items-center gap-1.5 whitespace-nowrap">
                <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: s.color }} />
                <span>{s.label}</span>
                <span className="ml-auto pl-3 font-mono font-semibold tabular-nums">{fmt(s.values[active])}</span>
              </div>
            ))
          )}
        </div>
      )}
      <ul className="sr-only">
        {points.map((p) => (
          <li key={p.start}>{describe(p)}</li>
        ))}
      </ul>
    </div>
  );
}
