"use client";

import { useEffect, useRef, useState } from "react";
import { formatDayKey, formatMonth } from "@/lib/format";

export type ActivityUnit = "day" | "week" | "month";

export interface ActivityPoint {
  /** The bucket's first day, `YYYY-MM-DD` (UTC). */
  start: string;
  plays: number;
}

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

const HEIGHT = 180;
const PAD = { top: 12, right: 12, bottom: 24, left: 40 };
/** The room one x-axis label needs, so labels never collide. */
const LABEL_SPACING_PX = 72;
/** Past this many points the markers would crowd the line: only the hovered one is drawn. */
const MAX_MARKERS = 40;

const fmt = (n: number) => n.toLocaleString();
const plural = (n: number) => `${fmt(n)} ${n === 1 ? "play" : "plays"}`;

/**
 * Plays over time as one line: a point per day, week or month, its y-axis
 * scaled to the busiest one. Hover (or focus and the arrow keys) shows a
 * crosshair and the point's plays; a screen reader reads the list of points.
 */
export function ActivityLineChart({ points, unit }: { points: ActivityPoint[]; unit: ActivityUnit }) {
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

  const n = points.length;
  const axisMax = niceAxisMax(Math.max(0, ...points.map((p) => p.plays)));
  const plotW = Math.max(0, width - PAD.left - PAD.right);
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const x = (i: number) => PAD.left + (n <= 1 ? plotW / 2 : (i * plotW) / (n - 1));
  const y = (v: number) => PAD.top + plotH - (v / axisMax) * plotH;
  const line = points.map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(p.plays).toFixed(1)}`).join(" ");
  const area = n > 1 ? `${line} L${x(n - 1).toFixed(1)},${y(0)} L${x(0).toFixed(1)},${y(0)} Z` : "";
  const ticks = [0, axisMax / 2, axisMax];
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / LABEL_SPACING_PX))));
  const markers = n <= MAX_MARKERS;

  const indexAt = (clientX: number, rect: DOMRect) => {
    if (n <= 1) return 0;
    const i = Math.round(((clientX - rect.left - PAD.left) / plotW) * (n - 1));
    return Math.min(n - 1, Math.max(0, i));
  };

  const shown = active != null ? points[active] : null;
  const total = points.reduce((sum, p) => sum + p.plays, 0);

  return (
    <div ref={boxRef} className="relative" style={{ height: HEIGHT }}>
      {width > 0 && (
        <svg
          width={width}
          height={HEIGHT}
          role="img"
          aria-label={`Plays per ${unit}: ${plural(total)} over ${n} ${unit}s`}
          tabIndex={0}
          className="block rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onPointerMove={(e) => setActive(indexAt(e.clientX, e.currentTarget.getBoundingClientRect()))}
          onPointerLeave={() => setActive(null)}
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
              <line x1={PAD.left} x2={width - PAD.right} y1={y(t)} y2={y(t)} stroke="var(--border)" strokeWidth={1} />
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
          {area && <path d={area} fill="var(--chart-1)" fillOpacity={0.1} />}
          <path d={line} fill="none" stroke="var(--chart-1)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          {active != null && (
            <line x1={x(active)} x2={x(active)} y1={PAD.top} y2={y(0)} stroke="var(--muted-foreground)" strokeWidth={1} strokeDasharray="3 3" />
          )}
          {points.map((p, i) =>
            markers || i === active ? (
              <circle
                key={p.start}
                cx={x(i)}
                cy={y(p.plays)}
                r={i === active ? 5 : 4}
                fill="var(--chart-1)"
                stroke="var(--card)"
                strokeWidth={2}
              />
            ) : null,
          )}
        </svg>
      )}
      {shown && active != null && (
        <div
          className="pointer-events-none absolute top-0 z-10 rounded-md border bg-popover px-2.5 py-1.5 text-xs shadow-md"
          style={{
            left: Math.min(Math.max(x(active), 70), Math.max(70, width - 70)),
            transform: "translateX(-50%)",
          }}
          aria-hidden
        >
          <div className="whitespace-nowrap text-muted-foreground">{activityBucketLabel(unit, shown.start, true)}</div>
          <div className="whitespace-nowrap font-mono font-semibold tabular-nums">{plural(shown.plays)}</div>
        </div>
      )}
      <ul className="sr-only">
        {points.map((p) => (
          <li key={p.start}>
            {activityBucketLabel(unit, p.start, true)}: {plural(p.plays)}
          </li>
        ))}
      </ul>
    </div>
  );
}
