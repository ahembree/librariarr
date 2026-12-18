/**
 * How far a data fix's background work has got, for the Run Fix button.
 *
 * Client-safe (no database). The Tracearr re-read returns once it has queued
 * each server's archive walk; the walk itself runs on the job queue for as
 * long as the archive takes, and the button stays busy until it finishes.
 */

/** The fields of a `/api/integrations/tracearr/status` server entry this reads. */
export interface TracearrWalkStatus {
  backfillComplete: boolean;
  /** 0..1 time covered, or null when the span is not measured yet. */
  backfillFraction: number | null;
  /**
   * False when the walk is unfinished and nothing will move it: a disabled
   * server, no enabled Tracearr instance, or a parked backfill job.
   */
  walkCanProgress: boolean;
}

export interface FixBackgroundProgress {
  /** Whether background work the fix started (or would restart) is still running. */
  active: boolean;
  /**
   * 0..1 across every mapped server, or null when any running walk has no
   * measured span — render indeterminate, never as 0.
   */
  fraction: number | null;
}

/**
 * The Tracearr walks' combined progress: the mean of each counted server's
 * time-coverage fraction (a finished walk counts as 1). A walk that cannot
 * progress is left out entirely — waiting on it would keep the caller busy
 * for good. Not active when every walk that can move has finished.
 */
export function tracearrWalkProgress(servers: readonly TracearrWalkStatus[]): FixBackgroundProgress {
  const counted = servers.filter((s) => s.backfillComplete || s.walkCanProgress);
  const running = counted.filter((s) => !s.backfillComplete);
  if (running.length === 0) return { active: false, fraction: null };
  if (running.some((s) => s.backfillFraction === null)) return { active: true, fraction: null };
  const sum = counted.reduce(
    (total, s) => total + (s.backfillComplete ? 1 : Math.min(1, Math.max(0, s.backfillFraction ?? 0))),
    0,
  );
  return { active: true, fraction: sum / counted.length };
}
