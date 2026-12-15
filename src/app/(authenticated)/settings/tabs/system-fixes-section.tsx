"use client";

import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Play, Wrench } from "lucide-react";
import { LoadingButton } from "@/components/loading-button";
import { Separator } from "@/components/ui/separator";
import { SYSTEM_FIXES, type SystemFixDefinition, type SystemFixId } from "@/lib/system-fixes/catalog";
import { tracearrWalkProgress, type FixBackgroundProgress, type TracearrWalkStatus } from "@/lib/system-fixes/progress";
import { SettingsSection } from "../components";

const IDLE: FixBackgroundProgress = { active: false, fraction: null };

/**
 * What a fix's background work is, named for what it is rather than for the
 * fix: the Tracearr walk also runs for a server's first import and for any
 * other restart, which nobody ran this fix for.
 */
const BACKGROUND_LABELS: Record<NonNullable<SystemFixDefinition["background"]>, string> = {
  "tracearr-walk": "Tracearr history import in progress",
};

function backgroundLabelOf(fix: SystemFixDefinition): string {
  return fix.background ? BACKGROUND_LABELS[fix.background] : "Running…";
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
 *
 * The Tracearr walks' state is the Settings page's own import status — read
 * once there, refetched on every pushed `tracearr:import-progress` and by its
 * fallback poll — never a second fetch of the same aggregate from here.
 */
export function SystemFixesSection({
  tracearrImportStatus,
  onRefreshTracearrImportStatus,
}: {
  tracearrImportStatus: readonly TracearrWalkStatus[];
  onRefreshTracearrImportStatus: () => Promise<void>;
}) {
  const [running, setRunning] = useState<SystemFixId | null>(null);
  const walk = useMemo(() => tracearrWalkProgress(tracearrImportStatus), [tracearrImportStatus]);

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
      if (fix.background === "tracearr-walk") await onRefreshTracearrImportStatus();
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
                  label={requesting ? "Running…" : backgroundLabelOf(fix)}
                />
              )}
            </div>
          );
        })}
      </div>
    </SettingsSection>
  );
}
