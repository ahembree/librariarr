"use client";

import { useEffect, useId, useState } from "react";
import { FolderTree, Plus, Save, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ColorChip } from "@/components/color-chip";
import { LoadingButton } from "@/components/loading-button";

/**
 * Where a Radarr instance's root folders are on the media servers: what the
 * library teaches (`GET /api/integrations/radarr/[id]/path-mappings`) and the
 * mappings set by hand, which win. A movie with several versions is judged
 * on the version in the instance's movie folder, placed through these
 * (src/lib/lifecycle/path-mapping.ts).
 */

interface Mapping {
  radarrRoot: string;
  serverRoot: string;
}

interface Learned {
  serverId: string;
  serverName: string;
  radarrRoot: string;
  serverRoot: string | null;
  votes: number;
  agreeing: number;
  status: "learned" | "ambiguous";
}

interface PathMappingsResponse {
  overrides: Mapping[];
  rootFolders: string[];
  rootFoldersError: string | null;
  learned: Learned[];
  learnError: string | null;
}

export function RadarrPathMappings({ instanceId }: { instanceId: string }) {
  const listId = useId();
  const [data, setData] = useState<PathMappingsResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rows, setRows] = useState<Mapping[]>([]);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/integrations/radarr/${instanceId}/path-mappings`)
      .then(async (res) => {
        const body = await res.json();
        if (!res.ok) throw new Error(body.error ?? "Could not read the path mappings");
        if (cancelled) return;
        setData(body as PathMappingsResponse);
        setRows((body as PathMappingsResponse).overrides);
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
  }, [instanceId]);

  const save = async () => {
    const trimmed = rows.map((row) => ({ radarrRoot: row.radarrRoot.trim(), serverRoot: row.serverRoot.trim() }));
    // A row with one path and not the other would be dropped unsaved.
    if (trimmed.some((row) => !row.radarrRoot !== !row.serverRoot)) {
      setMessage({ ok: false, text: "Fill in both folders of every mapping, or remove the row." });
      return;
    }
    setSaving(true);
    setMessage(null);
    try {
      const mappings = trimmed.filter((row) => row.radarrRoot && row.serverRoot);
      const res = await fetch(`/api/integrations/radarr/${instanceId}/path-mappings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mappings }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.details?.[0]?.message ?? body.error ?? "Could not save the path mappings");
      setRows(body.overrides);
      setData((current) => (current ? { ...current, overrides: body.overrides } : current));
      setMessage({
        ok: true,
        text:
          body.heldRuleSets > 0
            ? `Saved. The actions of ${body.heldRuleSets} rule set${body.heldRuleSets === 1 ? "" : "s"} are held until detection re-checks their matches.`
            : "Saved.",
      });
    } catch (error) {
      setMessage({ ok: false, text: error instanceof Error ? error.message : String(error) });
    } finally {
      setSaving(false);
    }
  };

  const setRow = (index: number, patch: Partial<Mapping>) =>
    setRows((current) => current.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  return (
    <div className="space-y-3 rounded-lg border border-border/60 bg-muted/20 p-3">
      <div className="flex items-start gap-2">
        <FolderTree className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 space-y-1">
          <p className="eyebrow">Path Mappings</p>
          <p className="text-xs text-muted-foreground">
            Where this instance&apos;s root folders are on your media servers. A movie with several versions is judged
            on the version in this instance&apos;s movie folder. Mappings are learned from your library; one set here
            applies on every server and takes precedence.
          </p>
        </div>
      </div>

      {loadError && <p className="text-xs text-destructive">{loadError}</p>}
      {!data && !loadError && <p className="text-xs text-muted-foreground">Reading the library…</p>}

      {data && (
        <>
          <div className="space-y-1.5">
            <p className="eyebrow text-muted-foreground">Learned</p>
            {data.learnError && <p className="text-xs text-destructive">{data.learnError}</p>}
            {!data.learnError && data.learned.length === 0 && (
              <p className="text-xs text-muted-foreground">No movie of this instance was found on a media server yet.</p>
            )}
            {data.learned.map((mapping) => (
              <div
                key={`${mapping.serverId}:${mapping.radarrRoot}`}
                className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
              >
                <span className="font-medium">{mapping.serverName}</span>
                <span className="break-all font-mono">{mapping.radarrRoot}</span>
                <span className="text-muted-foreground">→</span>
                <span className="break-all font-mono">{mapping.serverRoot ?? "—"}</span>
                {mapping.status === "learned" ? (
                  <ColorChip className="border-green/25 bg-green-dim text-[10px] text-green">Learned</ColorChip>
                ) : (
                  <ColorChip className="border-amber/25 bg-amber-dim text-[10px] text-amber">Ambiguous</ColorChip>
                )}
                <span className="text-muted-foreground">
                  {mapping.agreeing} of {mapping.votes} movie{mapping.votes === 1 ? "" : "s"}
                </span>
              </div>
            ))}
          </div>

          <div className="space-y-1.5">
            <p className="eyebrow text-muted-foreground">Set By Hand</p>
            {data.rootFoldersError && (
              <p className="text-xs text-muted-foreground">Radarr&apos;s root folders could not be read: {data.rootFoldersError}</p>
            )}
            <datalist id={listId}>
              {data.rootFolders.map((folder) => (
                <option key={folder} value={folder} />
              ))}
            </datalist>
            {rows.map((row, index) => (
              <div key={index} className="flex flex-col gap-1.5 sm:flex-row sm:items-center">
                <Input
                  aria-label="Radarr root folder"
                  placeholder="Radarr root folder (/movies)"
                  list={listId}
                  value={row.radarrRoot}
                  onChange={(e) => setRow(index, { radarrRoot: e.target.value })}
                  className="font-mono text-xs"
                />
                <span className="hidden text-muted-foreground sm:inline">→</span>
                <Input
                  aria-label="Folder on the media server"
                  placeholder="On the media server (/data/media/movies)"
                  value={row.serverRoot}
                  onChange={(e) => setRow(index, { serverRoot: e.target.value })}
                  className="font-mono text-xs"
                />
                <Button
                  variant="ghost"
                  size="icon-sm"
                  title="Remove mapping"
                  onClick={() => setRows((current) => current.filter((_, i) => i !== index))}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            ))}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setRows((current) => [...current, { radarrRoot: "", serverRoot: "" }])}
              >
                <Plus className="h-3.5 w-3.5" />
                Add Mapping
              </Button>
              <LoadingButton size="sm" icon={Save} loading={saving} onClick={() => void save()}>
                Save Mappings
              </LoadingButton>
              {message && (
                <span className={message.ok ? "text-xs text-green" : "text-xs text-destructive"}>{message.text}</span>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
