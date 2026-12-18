/**
 * Which Tracearr history imports are running right now, and how far each has
 * got this run.
 *
 * The stored rows answer "how much history is here" (the status route's
 * counts and coverage bar); they cannot answer "is an import running now".
 * Syncs queue behind the backfill, so without this the Settings page shows a
 * sync as Queued while the job ahead of it — a five-minute archive slice — is
 * invisible, and a completed backfill reads "History fully imported" even
 * while a catch-up import is running.
 *
 * In-process on purpose. The worker runs inside the app process, so the
 * importer (writer) and the status route (reader) share it; nothing here needs
 * to outlive a restart, because an import that dies with the process is no
 * longer running. Pinned to `globalThis` unconditionally — the writer is
 * reached through the job worker started from `instrumentation.ts` and the
 * reader through a route bundle, and the two must see one map.
 */

export type TracearrImportPass = "forward" | "backfill";

export interface TracearrImportActivity {
  /** The pass currently walking; `null` until its first page commits. */
  pass: TracearrImportPass | null;
  startedAt: string;
  /** Pages committed this run, across both passes. */
  pages: number;
  /** Rows inserted or updated this run. */
  imported: number;
  /** Oldest play the current pass has committed, when it has one. */
  oldestReached: string | null;
}

interface Entry extends TracearrImportActivity {
  userId: string;
  /** Runs only the backfill pass: one slice of a walk that spans many runs. */
  continuesBackfill: boolean;
  /** Figures carried over from the walk's earlier slices, added to this run's. */
  base: { pages: number; imported: number; oldestReached: string | null };
  /** The server's walk generation when this run began (see `restartTracearrImportReadout`). */
  generation: number;
}

/**
 * What the earlier slices of a backfill walk reported, kept between one slice
 * ending and the next beginning.
 *
 * A large archive is walked in five-minute slices, each its own run. Counted
 * per run, the readout climbs to thousands of plays, drops back to "Preparing…"
 * when the next slice starts and counts up from zero again — which reads as
 * the import losing its progress. The next backfill-only run picks this up so
 * the readout covers the whole walk.
 */
interface BackfillCarry {
  startedAt: string;
  pages: number;
  imported: number;
  oldestReached: string | null;
  endedAt: number;
}

/**
 * How long a finished slice's figures wait for the next one. Slices queue on
 * MAIN_QUEUE behind other jobs, so the gap can run to a few minutes; past this
 * the walk is taken to have stopped and the next run counts from zero.
 */
export const BACKFILL_CARRY_TTL_MS = 30 * 60_000;

/**
 * One run's registration. Opaque to callers: every update and the final
 * removal go through the handle of the run that began, never the server id.
 *
 * Two imports of the same server can overlap — the History page's Refresh runs
 * in a request, outside the serial MAIN_QUEUE a backfill slice runs on. Keyed
 * by server alone, the second run would overwrite the first's entry, each
 * would write its pages into the other's counters, and whichever finished
 * first would remove the readout while the other was still importing.
 */
export interface TracearrImportHandle {
  readonly serverId: string;
  readonly entry: Entry;
}

const globalForActivity = globalThis as unknown as {
  tracearrImportRuns: Map<string, Entry[]> | undefined;
};
/** Per server, the live runs in the order they began. */
const registry: Map<string, Entry[]> =
  globalForActivity.tracearrImportRuns ?? new Map<string, Entry[]>();
globalForActivity.tracearrImportRuns = registry;

const globalForCarry = globalThis as unknown as {
  tracearrBackfillCarries: Map<string, BackfillCarry> | undefined;
};
/** Per server, the figures of the backfill walk's slices so far. */
const carries: Map<string, BackfillCarry> =
  globalForCarry.tracearrBackfillCarries ?? new Map<string, BackfillCarry>();
globalForCarry.tracearrBackfillCarries = carries;

const globalForGeneration = globalThis as unknown as {
  tracearrWalkGenerations: Map<string, number> | undefined;
};
/**
 * Per server, how many times its walk has been restarted. A slice that began
 * under an earlier generation belongs to the walk that was replaced, so its
 * figures are never carried into the new one.
 */
const generations: Map<string, number> =
  globalForGeneration.tracearrWalkGenerations ?? new Map<string, number>();
globalForGeneration.tracearrWalkGenerations = generations;

const ZERO_BASE = { pages: 0, imported: 0, oldestReached: null } as const;

/**
 * The server's archive walk was restarted (purge, disable with delete, the
 * Data Fix re-read, a restore, a Tracearr mapping change, the importer's
 * stale-state reset): forget the figures the old walk's slices carried.
 *
 * Drops the carry, and takes the carried part off any backfill run of the
 * server that is live now, whose own pages already count toward the old walk
 * only. Bumps the generation so such a run, ending later, carries nothing.
 */
export function restartTracearrImportReadout(serverId: string): void {
  carries.delete(serverId);
  generations.set(serverId, (generations.get(serverId) ?? 0) + 1);
  for (const entry of registry.get(serverId) ?? []) {
    if (!entry.continuesBackfill) continue;
    entry.pages -= entry.base.pages;
    entry.imported -= entry.base.imported;
    if (entry.oldestReached === entry.base.oldestReached) entry.oldestReached = null;
    entry.base = { ...ZERO_BASE };
  }
}

export function beginTracearrImport(
  serverId: string,
  userId: string,
  options: { continuesBackfill?: boolean } = {},
): TracearrImportHandle {
  const continuesBackfill = options.continuesBackfill === true;
  const carry = continuesBackfill ? carries.get(serverId) : undefined;
  const live = carry !== undefined && Date.now() - carry.endedAt <= BACKFILL_CARRY_TTL_MS;
  if (carry) carries.delete(serverId);
  const base = live
    ? { pages: carry.pages, imported: carry.imported, oldestReached: carry.oldestReached }
    : { ...ZERO_BASE };
  const entry: Entry = {
    userId,
    continuesBackfill,
    base,
    generation: generations.get(serverId) ?? 0,
    // A continuing walk is already known to be the backfill pass, so its
    // readout keeps its label and figures instead of going back to "Preparing…".
    pass: live ? "backfill" : null,
    startedAt: live ? carry.startedAt : new Date().toISOString(),
    pages: base.pages,
    imported: base.imported,
    oldestReached: base.oldestReached,
  };
  registry.set(serverId, [...(registry.get(serverId) ?? []), entry]);
  return { serverId, entry };
}

/** Called after each page COMMITS, before the progress event goes out. */
export function recordTracearrImportPage(
  handle: TracearrImportHandle,
  update: { pass: TracearrImportPass; pages: number; imported: number; oldestReached: Date | null },
): void {
  const { entry } = handle;
  entry.pass = update.pass;
  entry.pages = entry.base.pages + update.pages;
  entry.imported = entry.base.imported + update.imported;
  entry.oldestReached = update.oldestReached?.toISOString() ?? entry.base.oldestReached;
}

/**
 * Remove this run's entry. Returns the owner when it was still registered, so a
 * caller cleaning up after a failure knows whom to tell — and ending twice is a
 * no-op.
 *
 * `backfillContinues`: a backfill-only run whose walk is not finished keeps its
 * figures for the next slice. Any other end of a backfill-only run (finished,
 * or a throw) drops them, so the next walk counts from zero.
 */
export function endTracearrImport(
  handle: TracearrImportHandle,
  options: { backfillContinues?: boolean } = {},
): { userId: string } | undefined {
  const runs = registry.get(handle.serverId);
  if (!runs?.includes(handle.entry)) return undefined;
  if (handle.entry.continuesBackfill) {
    const sameWalk = handle.entry.generation === (generations.get(handle.serverId) ?? 0);
    if (options.backfillContinues && sameWalk) {
      const { startedAt, pages, imported, oldestReached } = handle.entry;
      carries.set(handle.serverId, { startedAt, pages, imported, oldestReached, endedAt: Date.now() });
    } else {
      carries.delete(handle.serverId);
    }
  }
  const rest = runs.filter((run) => run !== handle.entry);
  if (rest.length > 0) registry.set(handle.serverId, rest);
  else registry.delete(handle.serverId);
  return { userId: handle.entry.userId };
}

/**
 * The live run to show for the server, or null when none is running: the
 * backfill walk when one is running and has figures to show, else the newest
 * run.
 *
 * A Refresh's forward pass can overlap a backfill slice (it runs in a request,
 * outside MAIN_QUEUE). Shown instead, its few plays replaced the walk's
 * running total — the readout fell back to "Preparing…" and a small number —
 * and the walk's total came back when the Refresh ended.
 */
export function getTracearrImportActivity(serverId: string): TracearrImportActivity | null {
  const runs = registry.get(serverId);
  // A backfill-only run with no pass yet has shown nothing: once the walk is
  // complete the backfill task still runs one (for the re-added-item
  // recovery), which never walks a page, and it must not hide a Refresh.
  const entry =
    runs?.findLast((run) => run.continuesBackfill && run.pass !== null) ??
    runs?.findLast((run) => !run.continuesBackfill) ??
    runs?.[runs.length - 1];
  if (!entry) return null;
  const { pass, startedAt, pages, imported, oldestReached } = entry;
  return { pass, startedAt, pages, imported, oldestReached };
}
