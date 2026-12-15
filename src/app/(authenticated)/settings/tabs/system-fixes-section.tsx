"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Play, Wrench } from "lucide-react";
import { LoadingButton } from "@/components/loading-button";
import { Separator } from "@/components/ui/separator";
import { SYSTEM_FIXES, type SystemFixDefinition, type SystemFixId } from "@/lib/system-fixes/catalog";
import { SettingsSection } from "../components";

/**
 * Settings → System → Data Fixes: one button per `SYSTEM_FIXES` entry. Every
 * fix is safe to run again, so a click runs it without a confirmation.
 */
export function SystemFixesSection() {
  const [running, setRunning] = useState<SystemFixId | null>(null);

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
        {SYSTEM_FIXES.map((fix, i) => (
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
                loading={running === fix.id}
                disabled={running !== null && running !== fix.id}
                icon={Play}
              >
                Run Fix
              </LoadingButton>
            </div>
          </div>
        ))}
      </div>
    </SettingsSection>
  );
}
