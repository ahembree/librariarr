"use client";

import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { InlineError } from "@/components/inline-error";
import { LoadingButton } from "@/components/loading-button";
import { QueryProgress, useStreamProgress } from "@/components/query-progress";
import { consumeProgressStream } from "@/lib/progress/client";
import { formatDate } from "@/lib/format";
import type { DriftApplyResult, DriftLibrarySummary, DriftPreview } from "@/lib/sync/added-at-drift";

const DRIFT_URL = "/api/settings/added-at/drift";

function plural(n: number, word: string): string {
  return `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
}

function LibraryErrors({ libraries }: { libraries: DriftLibrarySummary[] }) {
  const failed = libraries.filter((l) => l.error);
  if (failed.length === 0) return null;
  return (
    <InlineError multiline>
      Could not read {failed.map((l) => `${l.libraryTitle} on ${l.serverName}`).join(", ")}: these libraries are left out.
    </InlineError>
  );
}

/**
 * Settings → General: the Plex items whose date added is later than the
 * preserved original date, previewed first, then set back in Plex on
 * confirmation (`POST /api/settings/added-at/drift`, `mode` preview / apply).
 */
export function AddedAtDriftDialog({ className }: { className?: string }) {
  const [open, setOpen] = useState(false);
  const { state: progress, handleUpdate, reset } = useStreamProgress();
  const [phase, setPhase] = useState<"idle" | "previewing" | "applying">("idle");
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<DriftPreview | null>(null);
  const [applied, setApplied] = useState<DriftApplyResult | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const run = useCallback(
    async <T,>(mode: "preview" | "apply"): Promise<T | null> => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      reset();
      setError(null);
      setPhase(mode === "preview" ? "previewing" : "applying");
      try {
        const response = await fetch(DRIFT_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode }),
          signal: controller.signal,
        });
        return await consumeProgressStream<T>(response, handleUpdate);
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "Request failed");
        return null;
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          setPhase("idle");
        }
      }
    },
    [handleUpdate, reset],
  );

  const runPreview = useCallback(async () => {
    setApplied(null);
    setPreview(null);
    const result = await run<DriftPreview>("preview");
    if (result) setPreview(result);
  }, [run]);

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) {
      void runPreview();
    } else {
      abortRef.current?.abort();
      setPreview(null);
      setApplied(null);
      setError(null);
    }
  };

  const apply = async () => {
    const result = await run<DriftApplyResult>("apply");
    if (!result) return;
    setApplied(result);
    setPreview(null);
    if (result.failed === 0) toast.success(`Updated the date added of ${plural(result.restored, "item")} in Plex`);
    else toast.error(`Updated ${plural(result.restored, "item")} in Plex; ${result.failed.toLocaleString("en-US")} failed`);
  };

  const busy = phase !== "idle";
  const shown = preview?.items.length ?? 0;

  return (
    <>
    <Button variant="outline" className={className} onClick={() => onOpenChange(true)}>
      Preview Out-of-Sync Dates
    </Button>
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Out-of-Sync Dates in Plex</DialogTitle>
          <DialogDescription>
            Plex items whose date added is later than the original date Librariarr preserved. Updating sets each
            one back to the original date in Plex and locks it, whether or not &quot;Restore the date in Plex&quot; is on.
            The lock stays in Plex if you later turn these settings off.
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[60dvh] space-y-4 overflow-y-auto pr-1">
          {busy &&
            (progress.phases.length > 0 ? (
              <QueryProgress state={progress} />
            ) : (
              <p className="text-sm text-muted-foreground">
                {phase === "applying" ? "Updating Plex…" : "Comparing dates…"}
              </p>
            ))}
          {!busy && error && <InlineError multiline>{error}</InlineError>}

          {!busy && preview && (
            <>
              <LibraryErrors libraries={preview.libraries} />
              {preview.cancelled && (
                <p className="rounded-md bg-amber-dim p-3 text-sm text-amber">The comparison stopped before every library was read.</p>
              )}
              {preview.total === 0 ? (
                <p className="text-sm text-muted-foreground">Every Plex item already has its original date added.</p>
              ) : (
                <>
                  <p className="text-sm">
                    {plural(preview.total, "item")} out of sync
                    {preview.libraries.filter((l) => l.count > 0).length > 1 &&
                      ` (${preview.libraries
                        .filter((l) => l.count > 0)
                        .map((l) => `${l.libraryTitle}: ${l.count.toLocaleString("en-US")}`)
                        .join(", ")})`}
                    {shown < preview.total && `; the ${shown.toLocaleString("en-US")} furthest out are listed`}.
                  </p>
                  <ul className="divide-y divide-border rounded-md border border-border">
                    {preview.items.map((item) => (
                      <li key={`${item.serverId}:${item.ratingKey}`} className="flex flex-col gap-0.5 px-2 py-1.5 text-sm sm:flex-row sm:items-center sm:gap-3">
                        <span className="min-w-0 flex-1">
                          <span className="block truncate" title={item.title}>{item.title}</span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {item.libraryTitle} · {item.serverName}
                          </span>
                        </span>
                        <span className="shrink-0 font-mono text-xs text-muted-foreground">
                          {formatDate(item.plexAddedAt)} → <span className="text-foreground">{formatDate(item.originalAddedAt)}</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </>
          )}

          {!busy && applied && (
            <>
              <LibraryErrors libraries={applied.libraries} />
              <p className="text-sm">
                Updated {plural(applied.restored, "item")} in Plex
                {applied.failed > 0 && `; ${applied.failed.toLocaleString("en-US")} could not be updated`}
                {applied.skipped > 0 && `; ${applied.skipped.toLocaleString("en-US")} not attempted`}
                {applied.cancelled && " before the run was stopped"}.
              </p>
              {applied.refusedServers.length > 0 && (
                <InlineError multiline>
                  {applied.refusedServers.join(", ")} refused the change: the token in use may not edit its libraries.
                </InlineError>
              )}
            </>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {applied ? "Close" : "Cancel"}
          </Button>
          {applied || error ? (
            <Button variant="outline" onClick={() => void runPreview()} disabled={busy}>
              Preview Again
            </Button>
          ) : (
            <LoadingButton
              onClick={() => void apply()}
              loading={phase === "applying"}
              disabled={busy || !preview || preview.total === 0}
            >
              {preview && preview.total > 0 ? `Update ${plural(preview.total, "Item")} in Plex` : "Update in Plex"}
            </LoadingButton>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </>
  );
}
