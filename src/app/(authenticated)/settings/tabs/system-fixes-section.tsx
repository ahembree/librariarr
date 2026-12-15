"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Play, Wrench } from "lucide-react";
import { LoadingButton } from "@/components/loading-button";
import { Separator } from "@/components/ui/separator";
import { useRealtime } from "@/hooks/use-realtime";
import { useFallbackPoll } from "@/hooks/use-fallback-poll";
import { SYSTEM_FIXES, type SystemFixDefinition, type SystemFixId } from "@/lib/system-fixes/catalog";
import {
  tracearrWalkProgress,
  type FixBackgroundProgress,
  type TracearrWalkStatus,
} from "@/lib/system-fixes/progress";
import { SettingsSection } from "../components";

/** Fallback poll of the Tracearr walk while one runs and the stream is down. */
const WALK_POLL_MS = 30_000;

const IDLE: FixBackgroundProgress = { active: false, fraction: null };

/**
 * The Tracearr archive walks' combined progress, refetched on every pushed
 * `tracearr:import-progress` (and by a slow poll while one runs, in case the
 * stream drops).
 */
function useTracearrWalkProgress(): FixBackgroundProgress & { refresh: () => Promise<void> } {
  const [progress, setProgress] = useState<FixBackgroundProgress>(IDLE);

  const refresh = useCallback(async () => {
    const next = await readTracearrWalk();
    if (next) setProgress(next);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void readTracearrWalk().then((next) => {
      if (next && !cancelled) setProgress(next);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  useRealtime("tracearr:import-progress", () => {
    void refresh();
  });
  useFallbackPoll(() => void refresh(), WALK_POLL_MS, progress.active);

  return { ...progress, refresh };
}

/** The walks' progress, or null when the status could not be read (keep the last reading). */
async function readTracearrWalk(): Promise<FixBackgroundProgress | null> {
  try {
    const res = await fetch("/api/integrations/tracearr/status");
    if (!res.ok) return null;
    const data = (await res.json()) as { servers?: TracearrWalkStatus[] };
    return tracearrWalkProgress(data.servers ?? []);
  } catch {
    return null;
  }
}

/**
 * The bar under a running fix. Determinate only with a measured fraction —
 * the request itself reports no progress, so it slides.
 */
function FixProgressBar({ title, fraction, label }: { title: string; fraction: number | null; label: string }) {
  const percent = fraction === null ? null : Math.round(fraction * 100);
  return (
    <div className="mt-3 space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{label}</span>
        {percent !== null && <span className="tabular-nums text-foreground">{percent}%</span>}
      </div>
      <div
        className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        aria-label={`${title} progress`}
      >
        {percent !== null ? (
          <div
            className="h-full rounded-full bg-primary transition-all duration-500"
            style={{ width: `${percent}%` }}
          />
        ) : (
          <div className="absolute inset-y-0 w-2/5 animate-progress-indeterminate rounded-full bg-primary/80" />
        )}
      </div>
    </div>
  );
}

/**
 * Settings → System → Data Fixes: one button per `SYSTEM_FIXES` entry. Every
 * fix is safe to run again, so a click runs it without a confirmation.
 *
 * While a fix runs its button spins, cannot be pressed, and a bar shows its
 * progress. A fix with background work (`background`) stays running until
 * that work finishes, not only for its request.
 */
export function SystemFixesSection() {
  const [running, setRunning] = useState<SystemFixId | null>(null);
  const walk = useTracearrWalkProgress();

  const backgroundOf = (fix: SystemFixDefinition): FixBackgroundProgress =>
    fix.background === "tracearr-walk" ? walk : IDLE;

  const runFix = async (fix: SystemFixDefinition & { id: SystemFixId }) => {
    const { id, title } = fix;
    setRunning(id);
    try {
      const res = await fetch(`/api/system/fixes/${encodeURIComponent(id)}`, { method: "POST" });
      const data = (await res.json().catch(() => null)) as { changed?: number; error?: string } | null;
      if (!res.ok || typeof data?.changed !== "number") {
        toast.error(`Couldn't run "${title}"`, { description: data?.error });
        return;
      }
      toast.success(
        data.changed === 0
          ? `"${title}" found nothing to fix`
          : `"${title}" ${fix.changedVerb ?? "fixed"} ${data.changed.toLocaleString()} ${fix.changedNoun ?? "item"}${data.changed === 1 ? "" : "s"}`,
      );
      // Read the walk's state now rather than waiting for its first push, so
      // the button stays busy from the request straight into the walk.
      if (fix.background === "tracearr-walk") await walk.refresh();
    } catch {
      toast.error(`Couldn't run "${title}"`);
    } finally {
      setRunning(null);
    }
  };

  return (
    <SettingsSection
      icon={Wrench}
      title="Data Fixes"
      description="Repair data stored by earlier versions. Each fix only changes what still needs it, so running one again is harmless."
    >
      <div>
        {SYSTEM_FIXES.map((fix, i) => {
          const requesting = running === fix.id;
          const background = backgroundOf(fix);
          const busy = requesting || background.active;
          return (
            <div key={fix.id}>
              {i > 0 && <Separator className="my-4" />}
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="font-medium">{fix.title}</p>
                  <p className="text-sm text-muted-foreground">{fix.description}</p>
                </div>
                <LoadingButton
                  variant="outline"
                  size="sm"
                  className="shrink-0 self-start sm:self-center"
                  onClick={() => void runFix(fix)}
                  loading={busy}
                  disabled={running !== null}
                  icon={Play}
                >
                  {busy ? "Running…" : "Run Fix"}
                </LoadingButton>
              </div>
              {busy && (
                <FixProgressBar
                  title={fix.title}
                  fraction={requesting ? null : background.fraction}
                  label={requesting ? "Running…" : "Running in the background"}
                />
              )}
            </div>
          );
        })}
      </div>
    </SettingsSection>
  );
}
