"use client";

import { cn } from "@/lib/utils";
import { CountUp, countUpParts } from "@/components/count-up";
import { formatDate, formatDuration, formatDurationLarge, formatFileSize, formatRelativeDate } from "@/lib/format";

/** One figure in the at-a-glance grid. */
export function StatTile({ label, value, tone, title }: { label: string; value: React.ReactNode; tone?: string; title?: string }) {
  return (
    <div className="bg-card px-4 py-3.5" title={title}>
      <div className="eyebrow">{label}</div>
      <div className={cn("mt-1 truncate font-display text-xl font-semibold tabular-nums", tone)}>{value}</div>
    </div>
  );
}

/** A formatted figure that counts up within its own unit, or the text as it is. */
function countUpText(text: string): React.ReactNode {
  const parts = countUpParts(text);
  return parts ? <CountUp value={parts.value} format={parts.format} /> : text;
}

/**
 * The four figures people look for first on a detail page — plays, last
 * played, size and runtime — as one grid of tiles whose numbers count up as
 * the page opens.
 *
 * For one item (a movie, episode or track) they are its own; for a group (a
 * show or a season) the caller passes its episodes' totals — plays and size
 * summed, the latest play, the runtime summed — with `aggregate`, which
 * labels the runtime as a total and shows it in days and months past a day.
 */
/** The bordered grid `StatTile`s sit in: two across on a phone, four from `sm`. */
export const STAT_TILE_GRID_CLASS =
  "grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-white/6 bg-white/6 shadow-[var(--shadow-card)] sm:grid-cols-4";

export function MediaStatTiles({
  plays,
  lastPlayedAt,
  fileSize,
  duration,
  aggregate = false,
  className,
}: {
  plays: number;
  lastPlayedAt: string | Date | null;
  /** Bytes: a `BigInt` serialized as a string, or a number. */
  fileSize: string | number | null;
  /** Milliseconds. */
  duration: number | null;
  aggregate?: boolean;
  className?: string;
}) {
  const size = fileSize != null && Number(fileSize) > 0 ? formatFileSize(String(fileSize)) : "-";
  const formatRuntime = aggregate ? formatDurationLarge : formatDuration;
  const lastPlayed = lastPlayedAt ? new Date(lastPlayedAt) : null;
  return (
    <div
      className={cn(STAT_TILE_GRID_CLASS, className)}
    >
      <StatTile
        label="Plays"
        value={<CountUp value={plays} format={(n) => String(Math.round(n))} />}
        tone={plays > 0 ? "text-green" : undefined}
      />
      <StatTile
        label="Last Played"
        value={
          <span key={lastPlayed?.toISOString() ?? "never"} className="animate-fade-in">
            {lastPlayed ? formatRelativeDate(lastPlayed) : "Never"}
          </span>
        }
        title={lastPlayed ? formatDate(lastPlayed.toISOString()) : undefined}
      />
      <StatTile label={aggregate ? "Total Size" : "Size"} value={countUpText(size)} />
      <StatTile
        label={aggregate ? "Total Runtime" : "Runtime"}
        value={
          duration ? (
            // Whole minutes, so the count reads 0m … 1h 59m … 2h 22m.
            <CountUp value={duration} format={(n) => (n < 60_000 ? "0m" : formatRuntime(n))} />
          ) : (
            "-"
          )
        }
      />
    </div>
  );
}
