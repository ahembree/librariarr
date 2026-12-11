"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  SlidersHorizontal,
  RefreshCw,
  Loader2,
  Play,
  Eye,
  ShieldCheck,
  AlertTriangle,
  Plus,
  X,
  CheckCircle2,
  ChevronRight,
  Settings2,
  MoreHorizontal,
  Server,
} from "lucide-react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { ColorChip } from "@/components/color-chip";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { InlineError } from "@/components/inline-error";
import { PageHeader } from "@/components/page-header";
import { LoadingButton } from "@/components/loading-button";
import { useSetState } from "@/hooks/use-set-state";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

// ─── Types (mirror the API responses) ───

type ServiceType = "SONARR" | "RADARR";
type ResourceType = "CUSTOM_FORMAT" | "QUALITY_PROFILE" | "QUALITY_DEFINITION" | "NAMING";
type ItemStatus =
  | "NEW"
  | "UNMANAGED_CONFLICT"
  | "MANAGED"
  | "MANAGED_OUTDATED"
  | "MANAGED_MISSING"
  | "REMOVED_FROM_GUIDE";

interface GuideInstance {
  serviceType: ServiceType;
  id: string;
  name: string;
  enabled: boolean;
}

interface StatusItem {
  resourceType: ResourceType;
  trashId: string;
  name: string;
  description?: string;
  status: ItemStatus;
  existsInArr: boolean;
  managed: boolean;
  arrId?: number | null;
  managedResourceId?: string;
  lastSyncedAt?: string | null;
  selection?: NamingSelection | QualityProfileSelection | null;
}

interface TrashStatus {
  serviceType: ServiceType;
  instanceId: string;
  instanceName: string;
  reachable: boolean;
  error?: string;
  /** Set when the guide catalog couldn't be loaded (Arr itself is reachable). */
  catalogError?: string;
  items: StatusItem[];
  /** Count of PROFILE_CF assignments (not in `items`) — they count as managed. */
  managedProfileCf?: number;
  /** Profile Formats overlays still scoring custom formats the guide removed. */
  staleProfileFormats?: StaleProfileFormats[];
}

interface StaleProfileFormats {
  managedResourceId: string;
  profileName: string;
  formats: { trashId: string; name: string }[];
}

interface TrashNaming {
  folder?: Record<string, string>;
  file?: Record<string, string>;
  season?: Record<string, string>;
  series?: Record<string, string>;
  episodes?: {
    standard?: Record<string, string>;
    daily?: Record<string, string>;
    anime?: Record<string, string>;
  };
}

interface CatalogCf {
  trashId: string;
  name: string;
  defaultScore: number;
}

interface CfCategory {
  name: string;
  trashIds: string[];
}

interface CatalogSummary {
  service: ServiceType;
  ref: string;
  fetchedAt: string;
  counts: { customFormats: number; qualityProfiles: number; qualitySize: number; naming: number };
  naming: TrashNaming | null;
  customFormats?: CatalogCf[];
  categories?: CfCategory[];
  scoreSets?: string[];
}

interface ArrProfile {
  id: number;
  name: string;
  formatScores: Record<string, number>;
}

interface ProfileCfFormat {
  trashId: string;
  name: string;
  score: number;
}

interface ProfileCfAssignment {
  id: string;
  trashId: string; // profile name
  name: string;
  selection: { formats: ProfileCfFormat[] } | null;
}

interface DiffEntry {
  path: string;
  before: unknown;
  after: unknown;
  kind: "added" | "removed" | "changed";
}

interface PlanItem {
  resourceType: ResourceType;
  trashId: string;
  name: string;
  action: "CREATE" | "UPDATE" | "NOOP" | "SKIP" | "ERROR";
  diff: DiffEntry[];
  warnings: string[];
  error?: string;
  applied?: boolean;
}

interface SyncReport {
  serviceType: ServiceType;
  instanceId: string;
  dryRun: boolean;
  items: PlanItem[];
}

interface NamingSelection {
  folder?: string;
  file?: string;
  series?: string;
  season?: string;
  standard?: string;
  daily?: string;
  anime?: string;
}

interface QualityProfileSelection {
  scoreSet?: string;
  resetUnmatchedScores?: boolean;
  resetExcept?: string[];
}

// ─── Status presentation ───

const STATUS_META: Record<ItemStatus, { label: string; className: string; dot: string }> = {
  NEW: { label: "Not added", className: "bg-muted/40 text-muted-foreground", dot: "bg-muted-foreground/50" },
  UNMANAGED_CONFLICT: { label: "Exists — unmanaged", className: "border-amber/25 bg-amber-dim text-amber", dot: "bg-amber" },
  MANAGED: { label: "Managed", className: "border-green/25 bg-green-dim text-green", dot: "bg-green" },
  MANAGED_OUTDATED: { label: "Update available", className: "border-sky/25 bg-sky-dim text-sky", dot: "bg-sky" },
  MANAGED_MISSING: { label: "Missing in app", className: "border-red/25 bg-red-dim text-red", dot: "bg-destructive" },
  REMOVED_FROM_GUIDE: { label: "Removed from guide", className: "border-amber/25 bg-amber-dim text-amber", dot: "bg-amber" },
};

const ACTION_META: Record<PlanItem["action"], { label: string; className: string }> = {
  CREATE: { label: "Create", className: "border-green/25 bg-green-dim text-green" },
  UPDATE: { label: "Update", className: "border-sky/25 bg-sky-dim text-sky" },
  NOOP: { label: "No change", className: "bg-muted/40 text-muted-foreground" },
  SKIP: { label: "Skipped", className: "border-amber/25 bg-amber-dim text-amber" },
  ERROR: { label: "Error", className: "border-red/25 bg-red-dim text-red" },
};

function fmt(value: unknown): string {
  if (value === undefined) return "—";
  if (value === null) return "null";
  if (typeof value === "string") return value;
  const s = JSON.stringify(value);
  return s.length > 160 ? s.slice(0, 157) + "…" : s;
}

/** The first few lines of a toast description, with an "…and N more" tail. */
function capLines(lines: string[], max = 3): string {
  const shown = lines.slice(0, max);
  if (lines.length > max) shown.push(`…and ${lines.length - max} more`);
  return shown.join("\n");
}

/** `name: reason` for the first few SKIP/ERROR items, as a toast description. */
function describePlanItems(items: PlanItem[], max = 3): string {
  return capLines(
    items.map((i) => `${i.name}: ${i.action === "ERROR" ? (i.error ?? "failed") : (i.warnings[0] ?? "skipped")}`),
    max,
  );
}

/** A fetch that rejected never reached the server — say so rather than nothing. */
const NETWORK_ERROR = "Network error — could not reach Librariarr";

/** Instance key used by the picker, and to tag in-flight actions. */
function instanceKeyOf(inst: { serviceType: ServiceType; id: string }): string {
  return `${inst.serviceType}:${inst.id}`;
}

const plural = (n: number) => (n === 1 ? "" : "s");

/**
 * Toast the outcome of a real (non-dry-run) sync. A SKIP item wrote nothing, so
 * it is never folded into the success message — it's reported with its reason
 * (`warnings[0]`), as an error when nothing at all was applied. An applied item
 * that carries warnings (e.g. a profile score dropped because its custom format
 * isn't in the app) didn't fully land either, so it's a warning, not a success.
 * `partial` is the lead-in used when only some items were skipped or warned
 * (defaults to `success`); `where` is appended to every title (" on <app>" when
 * the user has since switched instance). Returns true only when everything
 * applied cleanly.
 */
function toastSyncOutcome(items: PlanItem[], success: string, partial = success, where = ""): boolean {
  // An empty report means the backend found nothing managed to write — the
  // assignment was removed between the click and the sync. Not a success.
  if (items.length === 0) {
    toast.error(`Nothing was synced — it is no longer managed${where}`);
    return false;
  }
  const errored = items.filter((i) => i.action === "ERROR");
  const skipped = items.filter((i) => i.action === "SKIP");
  if (errored.length) {
    toast.error(
      `${errored.length} item${plural(errored.length)} failed` +
        (skipped.length ? `, ${skipped.length} skipped` : "") +
        where,
      { description: describePlanItems([...errored, ...skipped]) },
    );
    return false;
  }
  if (skipped.length) {
    const what = `${skipped.length} item${plural(skipped.length)} skipped`;
    if (skipped.length === items.length) {
      toast.error(`Nothing applied — ${what}${where}`, { description: describePlanItems(skipped) });
    } else {
      toast.warning(`${partial} — ${what}${where}`, { description: describePlanItems(skipped) });
    }
    return false;
  }
  const warnings = items.flatMap((i) => i.warnings.map((w) => `${i.name}: ${w}`));
  if (warnings.length) {
    toast.warning(`${partial} — ${warnings.length} warning${plural(warnings.length)}${where}`, {
      description: capLines(warnings),
    });
    return false;
  }
  toast.success(success + where);
  return true;
}

/**
 * Group items by their TRaSH category (an item may appear under more than one).
 * Items in no category fall into a trailing "Uncategorized" group. Categories
 * with no matching items are omitted.
 */
function groupByCategory<T extends { trashId: string }>(
  items: T[],
  categories: CfCategory[],
): { name: string; items: T[] }[] {
  const byId = new Map(items.map((i) => [i.trashId, i]));
  const used = new Set<string>();
  const groups: { name: string; items: T[] }[] = [];
  for (const cat of categories) {
    const catItems = cat.trashIds
      .map((id) => byId.get(id))
      .filter((x): x is T => !!x);
    if (catItems.length) {
      groups.push({ name: cat.name, items: catItems });
      for (const i of catItems) used.add(i.trashId);
    }
  }
  const uncategorized = items.filter((i) => !used.has(i.trashId));
  if (uncategorized.length) groups.push({ name: "Uncategorized", items: uncategorized });
  return groups;
}

function CategorySection({
  name,
  count,
  expanded,
  onToggle,
  children,
}: {
  name: string;
  count: number;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <div>
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center gap-2 bg-white/[0.02] px-3 py-2 text-left hover:bg-white/5"
      >
        <ChevronRight className={cn("h-4 w-4 shrink-0 transition-transform", expanded && "rotate-90")} />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{name}</span>
        <Badge variant="outline" className="shrink-0 text-[10.5px]">{count}</Badge>
      </button>
      {expanded && <div className="divide-y divide-white/5 border-t border-white/5">{children}</div>}
    </div>
  );
}

// ─── Page ───

/** In-flight id for an instance-wide/bulk sync (vs a row's trashId). */
const SYNC_ID = "__sync__";
/** Busy id of the Stale tab's Fix All. */
const STALE_ALL_ID = "__stale__";

export default function TrashSyncPage() {
  const [instances, setInstances] = useState<GuideInstance[]>([]);
  const [selectedKey, setSelectedKey] = useState<string>("");
  const [status, setStatus] = useState<TrashStatus | null>(null);
  const [catalog, setCatalog] = useState<CatalogSummary | null>(null);
  const [loadingInstances, setLoadingInstances] = useState(true);
  const [loadingStatus, setLoadingStatus] = useState(false);
  // A non-blocking status refresh after an action — keeps the list/tabs mounted
  // (only the first load and instance switches blank the view).
  const [refreshingStatus, setRefreshingStatus] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // Controlled so the active tab survives the status reload after an action
  // (the Tabs subtree unmounts while status is refetching, and an uncontrolled
  // Tabs would snap back to its default tab).
  const [activeTab, setActiveTab] = useState("profilecf");

  // Dialog state
  // The take-over awaiting confirmation; naming carries its chosen variants.
  const [confirmTarget, setConfirmTarget] = useState<{ item: StatusItem; selection?: NamingSelection } | null>(null);
  const confirmItem = confirmTarget?.item ?? null;
  const [optionsItem, setOptionsItem] = useState<StatusItem | null>(null);
  const [diffReport, setDiffReport] = useState<{ title: string; items: PlanItem[]; dryRun: boolean } | null>(null);
  // In-flight actions, each tagged with the instance it runs against: a row
  // action's id is its trashId ("__all__" for the dry run), a bulk/global sync
  // is SYNC_ID. Busy/syncing are derived for the CURRENT instance only, so an
  // action still running on another app neither spins nor locks this one, and
  // each action removes only its own entry when it finishes.
  const [inFlight, setInFlight] = useState<{ instanceKey: string; id: string }[]>([]);

  // Monotonic token so a slow load for a previously-selected instance can't
  // clobber the results of a newer one when the user switches quickly.
  const loadSeqRef = useRef(0);

  const selected = useMemo(
    () => instances.find((i) => instanceKeyOf(i) === selectedKey) ?? null,
    [instances, selectedKey],
  );

  // The instance selected NOW, for post-action reloads. An action captures the
  // instance it started on; if the user switches mid-action, reloading that
  // captured instance would supersede the new instance's load and render the
  // old instance's data under the new one's name.
  const selectedRef = useRef<GuideInstance | null>(selected);
  useEffect(() => {
    selectedRef.current = selected;
  }, [selected]);

  const busyIds = useMemo(
    () => new Set(inFlight.filter((e) => e.instanceKey === selectedKey && e.id !== SYNC_ID).map((e) => e.id)),
    [inFlight, selectedKey],
  );
  const syncing = inFlight.some((e) => e.instanceKey === selectedKey && e.id === SYNC_ID);

  /** Mark an action on `inst` in flight; the returned function clears exactly that entry. */
  const beginAction = (inst: GuideInstance, id: string) => {
    const entry = { instanceKey: instanceKeyOf(inst), id };
    setInFlight((prev) => [...prev, entry]);
    return () => setInFlight((prev) => prev.filter((e) => e !== entry));
  };

  /** True while `inst` is still the selected instance (the user hasn't switched away). */
  const stillSelected = (inst: GuideInstance) =>
    !!selectedRef.current && instanceKeyOf(selectedRef.current) === instanceKeyOf(inst);
  /** Toast suffix naming the app once the user has switched away from it mid-action. */
  const elsewhere = (inst: GuideInstance) => (stillSelected(inst) ? "" : ` on ${inst.name}`);
  /** Open an action's report only over the instance it ran against. */
  const showReport = (inst: GuideInstance, report: { title: string; items: PlanItem[]; dryRun: boolean }) => {
    if (stillSelected(inst)) setDiffReport(report);
  };

  const loadInstances = useCallback(async () => {
    try {
      const res = await fetch("/api/tools/trash/instances");
      const data = await res.json().catch(() => ({}));
      const list: GuideInstance[] = data.instances ?? [];
      setInstances(list);
      // Auto-select the first instance if none is chosen yet.
      setSelectedKey((prev) => prev || (list[0] ? `${list[0].serviceType}:${list[0].id}` : ""));
    } catch {
      toast.error("Failed to load integrations");
    } finally {
      setLoadingInstances(false);
    }
  }, []);

  /**
   * Load the catalog + status for `inst`. Resolves true only when both loaded
   * (and the catalog behind the status did too) and this load is still the
   * current one — callers use it to decide whether to report success.
   */
  const loadStatus = useCallback(
    async (
      inst: GuideInstance,
      opts: { refresh?: boolean; background?: boolean } = {},
    ): Promise<boolean> => {
      const seq = ++loadSeqRef.current;
      const isCurrent = () => loadSeqRef.current === seq;
      // Background refresh (after an action): keep the current view mounted and
      // swap in the new data when it arrives, instead of blanking to a loader.
      if (opts.background) {
        setRefreshingStatus(true);
      } else {
        setLoadingStatus(true);
        setStatus(null);
      }
      try {
        const svc = inst.serviceType.toLowerCase();
        const catalogUrl = `/api/tools/trash/catalog?service=${svc}${opts.refresh ? "&refresh=1" : ""}`;
        const statusUrl = `/api/tools/trash/status?serviceType=${inst.serviceType}&instanceId=${inst.id}`;
        let catRes: Response;
        let statusRes: Response;
        if (opts.refresh) {
          // Force the catalog refresh FIRST: the status route reads the cached
          // catalog, so in parallel it could be built from the old guide while
          // the toolbar shows the new one.
          catRes = await fetch(catalogUrl);
          statusRes = await fetch(statusUrl);
        } else {
          [catRes, statusRes] = await Promise.all([fetch(catalogUrl), fetch(statusUrl)]);
        }
        // Defensive parse: a proxy/gateway can answer a 5xx with a non-JSON body.
        const catData = await catRes.json().catch(() => ({}));
        const statusData = await statusRes.json().catch(() => ({}));
        // A newer load superseded this one — drop its results so we never render
        // stale data for a no-longer-selected instance.
        if (!isCurrent()) return false;
        // Replace the catalog on success, and CLEAR it on failure so the
        // previously-selected instance's catalog can't linger against this one.
        setCatalog(catRes.ok ? catData.catalog : null);
        // An explicit refresh has no other place to report a failed guide fetch.
        if (!catRes.ok && opts.refresh) {
          toast.error(catData.error ?? "Failed to refresh the guide catalog");
        }
        if (statusRes.ok) {
          setStatus(statusData.status);
        } else {
          setStatus(null);
          toast.error(statusData.error ?? "Failed to load status");
        }
        return catRes.ok && statusRes.ok && !statusData.status?.catalogError;
      } catch {
        // Only a rejected fetch lands here (every body parse is guarded).
        if (isCurrent()) toast.error(`${NETWORK_ERROR} to load the guide status`);
        return false;
      } finally {
        // Only the newest load owns the loading flags; a superseded one must not
        // flip them off underneath the load that replaced it. Clear BOTH: a
        // background reload can supersede a foreground load, whose own finally
        // then skips, and the loader would otherwise stay up forever.
        if (isCurrent()) {
          setRefreshingStatus(false);
          setLoadingStatus(false);
        }
      }
    },
    [],
  );

  // Post-action reload: always the instance selected NOW (see selectedRef).
  const reloadCurrent = useCallback(async () => {
    const current = selectedRef.current;
    if (current) await loadStatus(current, { background: true });
  }, [loadStatus]);

  useEffect(() => {
    void (async () => {
      await loadInstances();
    })();
  }, [loadInstances]);

  useEffect(() => {
    if (!selected) return;
    // Fetch-on-select: the loading reset is a legitimate effect side-effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadStatus(selected);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey, loadStatus]);

  const refreshGuides = async () => {
    if (!selected) return;
    setRefreshing(true);
    // In-place: the Refresh button shows its own spinner, so keep the list up.
    const ok = await loadStatus(selected, { refresh: true, background: true });
    setRefreshing(false);
    // Failures were already toasted by loadStatus (or the catalog-error card shows).
    if (ok) toast.success("Guide catalog refreshed");
  };

  // ─── Assign / unassign ───
  //
  // Every action captures the instance it started on (`inst`), tags its busy
  // state with it, and — if the user switches instance before it finishes —
  // names that app in its toasts and skips opening its report over the other one.

  const assign = async (item: StatusItem, selection?: NamingSelection) => {
    const inst = selected;
    if (!inst) return;
    const done = beginAction(inst, item.trashId);
    try {
      const res = await fetch("/api/tools/trash/assignments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          serviceType: inst.serviceType,
          instanceId: inst.id,
          items: [
            {
              resourceType: item.resourceType,
              trashId: item.trashId,
              name: item.name,
              ...(selection ? { selection } : {}),
            },
          ],
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        toast.error((d.error ?? "Failed to assign") + elsewhere(inst));
        return;
      }
      toast.success(`Librariarr now manages “${item.name}”${elsewhere(inst)}`);
      await reloadCurrent();
    } catch {
      toast.error(NETWORK_ERROR + elsewhere(inst));
    } finally {
      done();
    }
  };

  const unassign = async (item: StatusItem) => {
    const inst = selected;
    if (!inst || !item.managedResourceId) return;
    const done = beginAction(inst, item.trashId);
    try {
      const res = await fetch(`/api/tools/trash/assignments/${item.managedResourceId}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        toast.error("Failed to stop managing" + elsewhere(inst));
        return;
      }
      toast.success(`Stopped managing “${item.name}” (unchanged in the app)${elsewhere(inst)}`);
      await reloadCurrent();
    } catch {
      toast.error(NETWORK_ERROR + elsewhere(inst));
    } finally {
      done();
    }
  };

  // ─── Stale items (no longer in the guide) ───

  // Bumped after the Stale tab rewrites a Profile Formats row, so that tab
  // re-reads its saved assignments.
  const [profileFormatsReload, setProfileFormatsReload] = useState(0);

  /**
   * The instance's saved assignments, re-read so formats saved since the status
   * loaded are kept. `null` when the read failed.
   */
  const fetchAssignments = async (inst: GuideInstance): Promise<ProfileCfAssignment[] | null> => {
    const res = await fetch(
      `/api/tools/trash/assignments?serviceType=${inst.serviceType}&instanceId=${inst.id}`,
    );
    const data = await res.json().catch(() => ({}));
    return res.ok ? ((data.assignments ?? []) as ProfileCfAssignment[]) : null;
  };

  /**
   * Drop the guide-removed formats from one Profile Formats row: the ones the
   * status listed, and any other the current catalog no longer has (the PUT
   * refuses the whole list over one unknown format).
   */
  const dropFormatsRequest = async (entry: StaleProfileFormats, rows: ProfileCfAssignment[]) => {
    const row = rows.find((a) => a.id === entry.managedResourceId);
    if (!row) return true; // already gone
    const gone = new Set(entry.formats.map((f) => f.trashId));
    const guideIds = catalog?.customFormats ? new Set(catalog.customFormats.map((c) => c.trashId)) : null;
    const formats = (row.selection?.formats ?? []).filter(
      (f) => !gone.has(f.trashId) && (!guideIds || guideIds.has(f.trashId)),
    );
    const res = await fetch(`/api/tools/trash/assignments/${entry.managedResourceId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ selection: { formats } }),
    });
    return res.ok;
  };

  const dropStaleFormats = async (entry: StaleProfileFormats) => {
    const inst = selected;
    if (!inst) return;
    const done = beginAction(inst, entry.managedResourceId);
    try {
      const rows = await fetchAssignments(inst);
      if (!rows || !(await dropFormatsRequest(entry, rows))) {
        toast.error(`Failed to update “${entry.profileName}”${elsewhere(inst)}`);
        return;
      }
      toast.success(
        `Removed ${entry.formats.length} stale custom format${plural(entry.formats.length)} from “${entry.profileName}”${elsewhere(inst)}`,
      );
      setProfileFormatsReload((n) => n + 1);
      await reloadCurrent();
    } catch {
      toast.error(NETWORK_ERROR + elsewhere(inst));
    } finally {
      done();
    }
  };

  /** Stop managing every stale item and drop every stale profile format. */
  const fixAllStale = async () => {
    const inst = selected;
    if (!inst) return;
    const items = staleItems.filter((i) => i.managedResourceId);
    const profiles = staleProfiles;
    const done = beginAction(inst, STALE_ALL_ID);
    let failed = 0;
    try {
      for (const item of items) {
        try {
          const res = await fetch(`/api/tools/trash/assignments/${item.managedResourceId}`, {
            method: "DELETE",
          });
          if (!res.ok && res.status !== 404) failed++;
        } catch {
          failed++;
        }
      }
      if (profiles.length) {
        let rows: ProfileCfAssignment[] | null = null;
        try {
          rows = await fetchAssignments(inst);
        } catch {
          rows = null;
        }
        if (!rows) {
          failed += profiles.length;
        } else {
          for (const entry of profiles) {
            try {
              if (!(await dropFormatsRequest(entry, rows))) failed++;
            } catch {
              failed++;
            }
          }
        }
      }
      const total = items.length + profiles.length;
      if (failed) {
        toast.error(`${failed} of ${total} stale item${plural(total)} could not be fixed${elsewhere(inst)}`);
      } else {
        toast.success(`Fixed ${total} stale item${plural(total)} (nothing changed in the app)${elsewhere(inst)}`);
      }
      if (profiles.length) setProfileFormatsReload((n) => n + 1);
      await reloadCurrent();
    } finally {
      done();
    }
  };

  // Add a resource that does NOT exist in the app yet: assign it and create it
  // in one step. Safe without confirmation — there is nothing to overwrite.
  const addItem = async (item: StatusItem) => {
    const inst = selected;
    if (!inst) return;
    const done = beginAction(inst, item.trashId);
    try {
      const assignRes = await fetch("/api/tools/trash/assignments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          serviceType: inst.serviceType,
          instanceId: inst.id,
          items: [{ resourceType: item.resourceType, trashId: item.trashId, name: item.name }],
        }),
      });
      if (!assignRes.ok) {
        const d = await assignRes.json().catch(() => ({}));
        toast.error((d.error ?? "Failed to add") + elsewhere(inst));
        return;
      }
      const syncRes = await fetch("/api/tools/trash/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          serviceType: inst.serviceType,
          instanceId: inst.id,
          dryRun: false,
          items: [{ resourceType: item.resourceType, trashId: item.trashId }],
        }),
      });
      const data = await syncRes.json().catch(() => ({}));
      if (!syncRes.ok) {
        toast.error((data.error ?? "Added, but sync failed") + elsewhere(inst));
        await reloadCurrent();
        return;
      }
      const report: SyncReport = data.report;
      const where = elsewhere(inst);
      toastSyncOutcome(report.items, `Added “${item.name}”${where ? "" : ` to ${inst.name}`}`, undefined, where);
      showReport(inst, { title: `Add: ${item.name}`, items: report.items, dryRun: false });
      await reloadCurrent();
    } catch {
      toast.error(NETWORK_ERROR + elsewhere(inst));
    } finally {
      done();
    }
  };

  // Persist a managed quality profile's per-profile options (score set +
  // reset-unmatched-scores). Records the intent only — the profile isn't
  // rewritten until the next Sync.
  const saveProfileOptions = async (item: StatusItem, selection: QualityProfileSelection) => {
    const inst = selected;
    if (!inst || !item.managedResourceId) return;
    const done = beginAction(inst, item.trashId);
    try {
      const res = await fetch(`/api/tools/trash/assignments/${item.managedResourceId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selection }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        toast.error((d.error ?? "Failed to save options") + elsewhere(inst));
        return;
      }
      toast.success(`Saved options for “${item.name}” (applied on next sync)${elsewhere(inst)}`);
      setOptionsItem(null);
      await reloadCurrent();
    } catch {
      toast.error(NETWORK_ERROR + elsewhere(inst));
    } finally {
      done();
    }
  };

  const onManageClick = (item: StatusItem) => {
    if (item.managed) {
      void unassign(item);
      return;
    }
    // Existing resources need explicit confirmation before Librariarr can
    // overwrite them on the next sync; not-yet-existing ones are just added.
    if (item.existsInArr) {
      setConfirmTarget({ item });
    } else {
      void addItem(item);
    }
  };

  // Naming always exists in the app, so taking it over needs the same overwrite
  // confirmation as any other existing item. Re-choosing variants on an
  // already-managed naming item was consented to when it was taken over.
  const onManageNaming = (item: StatusItem, selection: NamingSelection) => {
    if (!item.managed && item.existsInArr) setConfirmTarget({ item, selection });
    else void assign(item, selection);
  };

  // Bulk-add not-yet-existing resources: assign them all, then create them in
  // the app in one step. Only touches items with nothing to overwrite.
  // Resolves true once the items are assigned (they then leave the selectable
  // set), so the list keeps its selection for a retry when nothing happened.
  const bulkAddItems = async (toAdd: StatusItem[]): Promise<boolean> => {
    const inst = selected;
    if (!inst || !toAdd.length) return false;
    const done = beginAction(inst, SYNC_ID);
    let assigned = false;
    try {
      const assignRes = await fetch("/api/tools/trash/assignments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          serviceType: inst.serviceType,
          instanceId: inst.id,
          items: toAdd.map((i) => ({ resourceType: i.resourceType, trashId: i.trashId, name: i.name })),
        }),
      });
      if (!assignRes.ok) {
        const d = await assignRes.json().catch(() => ({}));
        toast.error((d.error ?? "Failed to add") + elsewhere(inst));
        return false;
      }
      assigned = true;
      const syncRes = await fetch("/api/tools/trash/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          serviceType: inst.serviceType,
          instanceId: inst.id,
          dryRun: false,
          items: toAdd.map((i) => ({ resourceType: i.resourceType, trashId: i.trashId })),
        }),
      });
      const data = await syncRes.json().catch(() => ({}));
      if (!syncRes.ok) {
        toast.error((data.error ?? "Added, but sync failed") + elsewhere(inst));
        await reloadCurrent();
        return true;
      }
      const report: SyncReport = data.report;
      const added = report.items.filter((i) => i.action !== "ERROR" && i.action !== "SKIP").length;
      const where = elsewhere(inst);
      toastSyncOutcome(
        report.items,
        `Added ${toAdd.length} item${toAdd.length === 1 ? "" : "s"}${where ? "" : ` to ${inst.name}`}`,
        `Added ${added} item${added === 1 ? "" : "s"}`,
        where,
      );
      showReport(inst, { title: `Add ${toAdd.length} item(s)`, items: report.items, dryRun: false });
      await reloadCurrent();
      return true;
    } catch {
      toast.error(NETWORK_ERROR + elsewhere(inst));
      if (assigned) await reloadCurrent();
      return assigned;
    } finally {
      done();
    }
  };

  // Bulk take-over: assign managed rows for existing resources (the consent
  // gate). Writes nothing to the app — the next sync overwrites them. The
  // caller (bulk bar) confirms the overwrite first. Resolves true on success.
  const bulkManageItems = async (toManage: StatusItem[]): Promise<boolean> => {
    const inst = selected;
    if (!inst || !toManage.length) return false;
    const done = beginAction(inst, SYNC_ID);
    try {
      const res = await fetch("/api/tools/trash/assignments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          serviceType: inst.serviceType,
          instanceId: inst.id,
          items: toManage.map((i) => ({ resourceType: i.resourceType, trashId: i.trashId, name: i.name })),
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        toast.error((d.error ?? "Failed to manage") + elsewhere(inst));
        return false;
      }
      toast.success(
        `Librariarr now manages ${toManage.length} item${toManage.length === 1 ? "" : "s"} — sync to apply${elsewhere(inst)}`,
      );
      await reloadCurrent();
      return true;
    } catch {
      toast.error(NETWORK_ERROR + elsewhere(inst));
      return false;
    } finally {
      done();
    }
  };

  // ─── Preview / sync ───

  const preview = async (
    item?: StatusItem,
    selection?: NamingSelection | QualityProfileSelection,
  ) => {
    const inst = selected;
    if (!inst) return;
    const done = beginAction(inst, item?.trashId ?? "__all__");
    try {
      const res = await fetch("/api/tools/trash/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          serviceType: inst.serviceType,
          instanceId: inst.id,
          dryRun: true,
          ...(item
            ? {
                items: [
                  {
                    resourceType: item.resourceType,
                    trashId: item.trashId,
                    ...(selection ? { selection } : {}),
                  },
                ],
              }
            : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error((data.error ?? "Preview failed") + elsewhere(inst));
        return;
      }
      const report: SyncReport = data.report;
      showReport(inst, {
        title: item ? `Preview: ${item.name}` : "Dry run — all managed resources",
        items: report.items,
        dryRun: true,
      });
    } catch {
      toast.error(NETWORK_ERROR + elsewhere(inst));
    } finally {
      done();
    }
  };

  const applySync = async () => {
    const inst = selected;
    if (!inst) return;
    const done = beginAction(inst, SYNC_ID);
    try {
      const res = await fetch("/api/tools/trash/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          serviceType: inst.serviceType,
          instanceId: inst.id,
          dryRun: false,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error((data.error ?? "Sync failed") + elsewhere(inst));
        return;
      }
      const report: SyncReport = data.report;
      const changed = report.items.filter((i) => i.action === "CREATE" || i.action === "UPDATE").length;
      const synced = `Synced ${changed} change${changed === 1 ? "" : "s"}`;
      // "Everything already up to date" only when nothing was skipped either.
      toastSyncOutcome(
        report.items,
        changed ? synced : "Everything already up to date",
        changed ? synced : "No other changes",
        elsewhere(inst),
      );
      showReport(inst, { title: "Sync results", items: report.items, dryRun: false });
      await reloadCurrent();
    } catch {
      toast.error(NETWORK_ERROR + elsewhere(inst));
    } finally {
      done();
    }
  };

  // Apply just one managed resource. The backend intersects `items` with the
  // managed set, so this only ever writes an already-assigned resource.
  const syncOne = async (item: StatusItem) => {
    const inst = selected;
    if (!inst) return;
    const done = beginAction(inst, item.trashId);
    try {
      const res = await fetch("/api/tools/trash/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          serviceType: inst.serviceType,
          instanceId: inst.id,
          dryRun: false,
          items: [{ resourceType: item.resourceType, trashId: item.trashId }],
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error((data.error ?? "Sync failed") + elsewhere(inst));
        return;
      }
      const report: SyncReport = data.report;
      toastSyncOutcome(report.items, `Synced “${item.name}”`, undefined, elsewhere(inst));
      showReport(inst, { title: `Sync: ${item.name}`, items: report.items, dryRun: false });
      await reloadCurrent();
    } catch {
      toast.error(NETWORK_ERROR + elsewhere(inst));
    } finally {
      done();
    }
  };

  // ─── Derived ───

  const counts = useMemo(() => {
    const c = { managed: 0, conflict: 0, outdated: 0, new: 0, missing: 0 };
    for (const i of status?.items ?? []) {
      if (i.status === "MANAGED") c.managed++;
      else if (i.status === "MANAGED_OUTDATED") { c.managed++; c.outdated++; }
      else if (i.status === "UNMANAGED_CONFLICT") c.conflict++;
      else if (i.status === "NEW") c.new++;
      else if (i.status === "MANAGED_MISSING") { c.managed++; c.missing++; }
    }
    // Profile-format assignments are managed too (a full sync writes them), so
    // they count toward the managed total that gates the global sync buttons.
    c.managed += status?.managedProfileCf ?? 0;
    return c;
  }, [status]);

  // Items the guide has removed live in the Stale tab only.
  const liveItems = status?.items.filter((i) => i.status !== "REMOVED_FROM_GUIDE") ?? [];
  const staleItems = status?.items.filter((i) => i.status === "REMOVED_FROM_GUIDE") ?? [];
  const staleProfiles = status?.staleProfileFormats ?? [];
  const staleCount = staleItems.length + staleProfiles.length;
  const cfItems = liveItems.filter((i) => i.resourceType === "CUSTOM_FORMAT");
  const qpItems = liveItems.filter((i) => i.resourceType === "QUALITY_PROFILE");
  const qdItem = liveItems.find((i) => i.resourceType === "QUALITY_DEFINITION");
  const namingItem = liveItems.find((i) => i.resourceType === "NAMING");
  // trashId → "exists in the app", as the status route resolved it (current
  // guide name, matched case-insensitively). The Profile Formats tab trusts this
  // over the names saved in a PROFILE_CF row, which go stale on a guide rename.
  const cfExistsInApp = useMemo(
    () =>
      new Map(
        (status?.items ?? [])
          // A format the guide removed has no live status; leave it out so the
          // Profile Formats tab never offers to add it.
          .filter((i) => i.resourceType === "CUSTOM_FORMAT" && i.status !== "REMOVED_FROM_GUIDE")
          .map((i) => [i.trashId, i.existsInArr] as const),
      ),
    [status],
  );

  return (
    <TooltipProvider delayDuration={200}>
    <div className="p-4 sm:p-6 lg:p-8 space-y-5">
      <PageHeader
        title="TRaSH Guide Sync"
        icon={SlidersHorizontal}
        description={
          <>
            Import recommended custom formats, quality profiles, sizes and naming into Sonarr /
            Radarr. Nothing is written until you assign it — preview every change first.
          </>
        }
      />

      {/* Toolbar: pick the target app, guide meta, refresh */}
      {loadingInstances ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading integrations…
        </div>
      ) : instances.length === 0 ? (
        <Card>
          <CardContent className="py-4 text-sm text-muted-foreground">
            No Sonarr or Radarr integrations found. Add one under{" "}
            <span className="font-medium text-foreground">Settings → Integrations</span> first.
          </CardContent>
        </Card>
      ) : (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border bg-card/60 px-3 py-2.5">
          <Server className="h-4 w-4 shrink-0 text-muted-foreground" />
          <Select value={selectedKey} onValueChange={setSelectedKey}>
            <SelectTrigger className="h-9 min-w-0 flex-1 sm:w-64 sm:flex-none">
              <SelectValue placeholder="Select an app" />
            </SelectTrigger>
            <SelectContent>
              {instances.map((i) => (
                <SelectItem key={instanceKeyOf(i)} value={instanceKeyOf(i)}>
                  {i.name} · {i.serviceType === "SONARR" ? "Sonarr" : "Radarr"}
                  {!i.enabled ? " (disabled)" : ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {catalog && (
            <span className="hidden text-xs text-muted-foreground md:inline">
              Guide {catalog.ref} · {catalog.counts.customFormats} formats ·{" "}
              {catalog.counts.qualityProfiles} profiles
            </span>
          )}
          {selected && (
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto shrink-0"
              onClick={refreshGuides}
              disabled={refreshing || loadingStatus}
            >
              <RefreshCw className={cn("mr-1.5 h-4 w-4", refreshing && "animate-spin")} />
              Refresh
            </Button>
          )}
        </div>
      )}

      {/* Status */}
      {selected && loadingStatus && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Reading {selected.name}…
        </div>
      )}

      {selected && !loadingStatus && status && !status.reachable && (
        <InlineError multiline>
          Couldn&apos;t reach {status.instanceName}: {status.error}
        </InlineError>
      )}

      {/* The Arr is reachable but the TRaSH guide catalog couldn't be loaded
          (e.g. a GitHub outage). Keep the instance selected and offer a retry
          instead of rendering empty tabs that look like "nothing to manage". */}
      {selected && !loadingStatus && status?.reachable && status.catalogError && (
        <Card className="border-amber/40">
          <CardContent className="flex flex-wrap items-center gap-3 py-4 text-sm">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber" />
            <span className="text-muted-foreground">{status.catalogError}</span>
            <Button
              variant="outline"
              size="sm"
              className="ml-auto"
              onClick={refreshGuides}
              disabled={refreshing}
            >
              <RefreshCw className={cn("mr-1.5 h-4 w-4", refreshing && "animate-spin")} />
              Retry
            </Button>
          </CardContent>
        </Card>
      )}

      {selected && !loadingStatus && status?.reachable && !status.catalogError && (
        <>
          {/* Status strip + global actions */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-sm">
              <CountPill dot="bg-green" label="managed" value={counts.managed} />
              {counts.outdated > 0 && <CountPill dot="bg-sky" label="update" value={counts.outdated} plural />}
              <CountPill dot="bg-amber" label="unmanaged" value={counts.conflict} />
              <CountPill dot="bg-muted-foreground/50" label="not added" value={counts.new} />
              {counts.missing > 0 && <CountPill dot="bg-destructive" label="missing" value={counts.missing} />}
              {staleCount > 0 && (
                <button
                  type="button"
                  className="rounded hover:underline"
                  onClick={() => setActiveTab("stale")}
                  title="Show the Stale tab"
                >
                  <CountPill dot="bg-amber" label="stale" value={staleCount} />
                </button>
              )}
              {refreshingStatus && (
                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Updating…
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <LoadingButton
                variant="outline"
                size="sm"
                onClick={() => preview()}
                loading={busyIds.has("__all__")}
                icon={Eye}
                iconClassName="mr-1.5 h-4 w-4"
                disabled={syncing || counts.managed === 0 || busyIds.size > 0}
              >
                Dry Run
              </LoadingButton>
              <LoadingButton
                size="sm"
                onClick={applySync}
                loading={syncing}
                icon={Play}
                iconClassName="mr-1.5 h-4 w-4"
                disabled={counts.managed === 0 || busyIds.size > 0}
              >
                Sync Managed
              </LoadingButton>
            </div>
          </div>

          <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-4">
            <div className="max-w-full overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              <TabsList className="w-max justify-start">
                <TabsTrigger value="profilecf">Profile Formats</TabsTrigger>
                <TabsTrigger value="cf">Custom Formats ({cfItems.length})</TabsTrigger>
                <TabsTrigger value="qp">Quality Profiles ({qpItems.length})</TabsTrigger>
                <TabsTrigger value="misc">Sizes &amp; Naming</TabsTrigger>
                <TabsTrigger value="stale" className={cn(staleCount > 0 && "text-amber")}>
                  Stale ({staleCount})
                </TabsTrigger>
              </TabsList>
            </div>

            <TabsContent value="stale">
              <StaleTab
                items={staleItems}
                profiles={staleProfiles}
                busyIds={busyIds}
                fixingAll={busyIds.has(STALE_ALL_ID)}
                syncing={syncing}
                onUnmanage={(i) => void unassign(i)}
                onDropFormats={(p) => void dropStaleFormats(p)}
                onFixAll={() => void fixAllStale()}
              />
            </TabsContent>

            <TabsContent value="cf">
              <ResourceList
                items={cfItems}
                busyIds={busyIds}
                syncing={syncing}
                categories={catalog?.categories ?? []}
                onManage={onManageClick}
                onPreview={(i) => preview(i)}
                onSync={(i) => syncOne(i)}
                onBulkAdd={bulkAddItems}
                onBulkManage={bulkManageItems}
              />
            </TabsContent>

            <TabsContent value="qp">
              <ResourceList
                items={qpItems}
                busyIds={busyIds}
                syncing={syncing}
                onManage={onManageClick}
                // Preview a QP with its saved options so the per-row diff matches
                // what a real sync would do (score set / reset unmatched scores).
                onPreview={(i) => preview(i, (i.selection as QualityProfileSelection | null) ?? undefined)}
                onSync={(i) => syncOne(i)}
                onBulkAdd={bulkAddItems}
                onBulkManage={bulkManageItems}
                onOptions={(i) => setOptionsItem(i)}
              />
            </TabsContent>

            {/* Profile Formats and Sizes & Naming hold unsaved local edits, so
                they stay mounted (hidden while inactive) — TabsContent would
                otherwise unmount them and silently drop the edits on a tab switch. */}
            <TabsContent value="profilecf" forceMount className="data-[state=inactive]:hidden">
              <ProfileFormatsTab
                key={instanceKeyOf(selected)}
                serviceType={selected.serviceType}
                instanceId={selected.id}
                instanceName={selected.name}
                catalogCfs={catalog?.customFormats ?? []}
                catalogCategories={catalog?.categories ?? []}
                cfExistsInApp={cfExistsInApp}
                isCurrentInstance={() => stillSelected(selected)}
                onShowReport={(title, items, dryRun) => showReport(selected, { title, items, dryRun })}
                onManagedChange={() => void reloadCurrent()}
                reloadSignal={profileFormatsReload}
              />
            </TabsContent>

            <TabsContent value="misc" forceMount className="space-y-4 data-[state=inactive]:hidden">
              {qdItem && (
                <SingletonCard
                  item={qdItem}
                  busy={busyIds.has(qdItem.trashId)}
                  onManage={() => onManageClick(qdItem)}
                  onPreview={() => preview(qdItem)}
                  onSync={() => syncOne(qdItem)}
                />
              )}
              {namingItem && (
                <NamingCard
                  key={instanceKeyOf(selected)}
                  service={selected.serviceType}
                  item={namingItem}
                  naming={catalog?.naming ?? null}
                  busy={busyIds.has(namingItem.trashId)}
                  onManage={(sel) => onManageNaming(namingItem, sel)}
                  onUnmanage={() => unassign(namingItem)}
                  onPreview={(sel) => preview(namingItem, sel)}
                  onSync={() => syncOne(namingItem)}
                />
              )}
            </TabsContent>
          </Tabs>
        </>
      )}

      {/* Take-over confirmation */}
      <ConfirmDialog
        open={!!confirmItem}
        onOpenChange={(o) => { if (!o) setConfirmTarget(null); }}
        title="Let Librariarr manage this?"
        description={
          <>
            <span className="font-medium text-foreground">{confirmItem?.name}</span> already exists in{" "}
            {selected?.name}. Assigning it to Librariarr means the next sync will{" "}
            <span className="font-medium text-amber">overwrite</span> it with the TRaSH Guides
            version. You can preview the exact changes before syncing.
          </>
        }
        confirmLabel={<>Manage &amp; Allow Overwrite</>}
        onConfirm={() => {
          if (confirmTarget) void assign(confirmTarget.item, confirmTarget.selection);
          setConfirmTarget(null);
        }}
      />

      {/* Per-profile options (score set + reset unmatched scores) */}
      <QualityProfileOptionsDialog
        item={optionsItem}
        scoreSets={catalog?.scoreSets ?? []}
        busy={!!optionsItem && busyIds.has(optionsItem.trashId)}
        onClose={() => setOptionsItem(null)}
        onSave={(sel) => optionsItem && void saveProfileOptions(optionsItem, sel)}
      />

      {/* Diff / report dialog */}
      <Dialog open={!!diffReport} onOpenChange={(o) => !o && setDiffReport(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{diffReport?.title}</DialogTitle>
            <DialogDescription>
              {diffReport?.dryRun
                ? "Preview only — no changes have been made."
                : "The following changes were applied."}
            </DialogDescription>
          </DialogHeader>
          <ReportBody items={diffReport?.items ?? []} dryRun={diffReport?.dryRun ?? false} />
          <DialogFooter>
            <Button variant="outline" onClick={() => setDiffReport(null)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
    </TooltipProvider>
  );
}

// ─── Small count pill for the status strip ───

function CountPill({
  dot,
  label,
  value,
  plural,
}: {
  dot: string;
  label: string;
  value: number;
  plural?: boolean;
}) {
  return (
    <span className="inline-flex items-center gap-1.5 text-muted-foreground">
      <span className={cn("h-2 w-2 rounded-full", dot)} />
      <span className="tabular-nums font-medium text-foreground">{value}</span>
      {label}
      {plural && value !== 1 ? "s" : ""}
    </span>
  );
}

// ─── Resource list (custom formats / quality profiles) ───

function ResourceList({
  items,
  busyIds,
  syncing,
  categories,
  onManage,
  onPreview,
  onSync,
  onBulkAdd,
  onBulkManage,
  onOptions,
}: {
  items: StatusItem[];
  /** Rows whose own action is in flight on this instance. */
  busyIds: Set<string>;
  /** A bulk operation is in flight (disables the selection actions). */
  syncing: boolean;
  /** When provided, items are grouped into an expandable category drilldown. */
  categories?: CfCategory[];
  onManage: (item: StatusItem) => void;
  onPreview: (item: StatusItem) => void;
  onSync: (item: StatusItem) => void;
  /** Assign + create the given not-yet-existing items; resolves true once assigned. */
  onBulkAdd: (items: StatusItem[]) => Promise<boolean>;
  /** Take over (assign) the given existing items — caller confirms first here. Resolves true on success. */
  onBulkManage: (items: StatusItem[]) => Promise<boolean>;
  /** When provided, managed rows get an options (gear) button. */
  onOptions?: (item: StatusItem) => void;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "managed" | "unmanaged" | "new">("all");
  const [expanded, expandedActions] = useSetState<string>();
  const [selected, selectedActions] = useSetState<string>();
  const [confirmManage, setConfirmManage] = useState(false);

  const filtered = items.filter((i) => {
    if (query && !i.name.toLowerCase().includes(query.toLowerCase())) return false;
    if (filter === "managed") return i.managed;
    if (filter === "unmanaged") return i.status === "UNMANAGED_CONFLICT";
    if (filter === "new") return i.status === "NEW";
    return true;
  });

  // Only not-yet-managed rows can be bulk-selected (to Add or take over).
  const selectableFiltered = filtered.filter((i) => !i.managed);
  const allSelected =
    selectableFiltered.length > 0 && selectableFiltered.every((i) => selected.has(i.trashId));
  // Bulk actions operate ONLY on rows that are both selected AND currently
  // visible — never on a selection hidden by the active filter/search. Otherwise
  // "select all" under one filter then switching filters would silently act on
  // items the user can no longer see.
  const selectedItems = filtered.filter((i) => selected.has(i.trashId) && !i.managed);
  const selectedNew = selectedItems.filter((i) => i.status === "NEW");
  const selectedExisting = selectedItems.filter((i) => i.status === "UNMANAGED_CONFLICT");

  const toggleOne = selectedActions.toggle;
  const toggleAll = () => {
    const ids = selectableFiltered.map((i) => i.trashId);
    if (allSelected) selectedActions.remove(...ids);
    else selectedActions.add(...ids);
  };
  const clearSelection = selectedActions.clear;

  // Clear the selection once the action went through; on a failure (already
  // toasted by the caller) keep it so the user can simply retry.
  const doAdd = async () => {
    if (await onBulkAdd(selectedNew).catch(() => false)) clearSelection();
  };
  const doManage = async () => {
    setConfirmManage(false);
    if (await onBulkManage(selectedExisting).catch(() => false)) clearSelection();
  };

  const grouped = categories && categories.length ? groupByCategory(filtered, categories) : null;
  // While searching, auto-expand everything so matches are visible.
  const searching = query.trim().length > 0;
  const isOpen = (name: string) => searching || expanded.has(name);
  const toggle = expandedActions.toggle;

  const renderRow = (item: StatusItem) => (
    <ResourceRow
      key={item.trashId}
      item={item}
      // Disable a row's actions while its own action runs AND during any global
      // or bulk sync, so per-row and instance-wide writes can't overlap.
      busy={busyIds.has(item.trashId) || syncing}
      selectable={!item.managed}
      selected={selected.has(item.trashId)}
      onToggleSelect={() => toggleOne(item.trashId)}
      onManage={() => onManage(item)}
      onPreview={() => onPreview(item)}
      onSync={() => onSync(item)}
      onOptions={onOptions ? () => onOptions(item) : undefined}
    />
  );

  return (
    <Card>
      <CardContent className="space-y-3 py-4">
        <div className="flex flex-wrap items-center gap-2">
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="flex h-9 items-center pl-1 pr-1">
                <Checkbox
                  checked={allSelected}
                  onCheckedChange={toggleAll}
                  disabled={selectableFiltered.length === 0}
                  aria-label="Select all shown"
                />
              </span>
            </TooltipTrigger>
            <TooltipContent>Select all shown ({selectableFiltered.length})</TooltipContent>
          </Tooltip>
          <Input
            placeholder="Search…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="h-9 min-w-[9rem] flex-1 sm:max-w-xs"
          />
          <Select
            value={filter}
            onValueChange={(v) => {
              setFilter(v as typeof filter);
              // Switching category is a deliberate context change — drop any
              // selection from the previous category so it can't linger unseen.
              clearSelection();
            }}
          >
            <SelectTrigger className="h-9 w-36">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All</SelectItem>
              <SelectItem value="managed">Managed</SelectItem>
              <SelectItem value="unmanaged">Unmanaged (exists)</SelectItem>
              <SelectItem value="new">Not added</SelectItem>
            </SelectContent>
          </Select>
          {grouped && grouped.length > 0 && !searching && (
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              onClick={() => {
                if (expanded.size >= grouped.length) expandedActions.clear();
                else expandedActions.replace(grouped.map((g) => g.name));
              }}
            >
              {expanded.size >= grouped.length ? "Collapse All" : "Expand All"}
            </Button>
          )}
        </div>

        {/* Bulk action bar — appears once anything is selected. */}
        {selectedItems.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2">
            <span className="text-sm font-medium">
              {selectedItems.length} selected
            </span>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              {selectedNew.length > 0 && (
                <LoadingButton size="sm" onClick={doAdd} loading={syncing} icon={Plus} iconClassName="mr-1.5 h-4 w-4">
                  Add ({selectedNew.length})
                </LoadingButton>
              )}
              {selectedExisting.length > 0 && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setConfirmManage(true)}
                  disabled={syncing}
                  title="Take over management — the next sync overwrites the app copies"
                >
                  <ShieldCheck className="mr-1.5 h-4 w-4" />
                  Manage ({selectedExisting.length})
                </Button>
              )}
              <Button variant="ghost" size="sm" onClick={clearSelection} disabled={syncing}>
                Clear
              </Button>
            </div>
          </div>
        )}

        {/* Native vertical scroll (not shadcn ScrollArea): its inner
            display:table wrapper lets long rows grow horizontally, which pushed
            the action buttons off-screen. overflow-x-hidden keeps rows bounded
            so the description truncates and the buttons stay visible. */}
        <div className="max-h-[30rem] overflow-y-auto overflow-x-hidden rounded-md border border-white/5">
          {filtered.length === 0 ? (
            <p className="p-6 text-center text-sm text-muted-foreground">No items match.</p>
          ) : grouped ? (
            <div className="divide-y divide-white/5">
              {grouped.map((g) => (
                <CategorySection
                  key={g.name}
                  name={g.name}
                  count={g.items.length}
                  expanded={isOpen(g.name)}
                  onToggle={() => toggle(g.name)}
                >
                  {g.items.map(renderRow)}
                </CategorySection>
              ))}
            </div>
          ) : (
            <div className="divide-y divide-white/5">{filtered.map(renderRow)}</div>
          )}
        </div>
      </CardContent>

      {/* Bulk take-over confirmation */}
      <ConfirmDialog
        open={confirmManage}
        onOpenChange={setConfirmManage}
        title={`Manage ${selectedExisting.length} existing item${selectedExisting.length === 1 ? "" : "s"}?`}
        description={
          <>
            These already exist in the app. Assigning them to Librariarr means the next sync will{" "}
            <span className="font-medium text-amber">overwrite</span> them with the TRaSH Guides
            versions. Nothing changes in the app until you sync.
          </>
        }
        confirmLabel={<>Manage &amp; Allow Overwrite</>}
        onConfirm={() => {
          void doManage();
        }}
      />
    </Card>
  );
}

function ResourceRow({
  item,
  busy,
  selectable,
  selected,
  onToggleSelect,
  onManage,
  onPreview,
  onSync,
  onOptions,
}: {
  item: StatusItem;
  busy: boolean;
  /** Not-yet-managed rows can be checked for a bulk Add / Manage. */
  selectable: boolean;
  selected: boolean;
  onToggleSelect: () => void;
  onManage: () => void;
  onPreview: () => void;
  onSync: () => void;
  /** When provided and the item is managed, shows an options (gear) button. */
  onOptions?: () => void;
}) {
  const meta = STATUS_META[item.status];
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2 transition-colors hover:bg-white/[0.02]",
        selected && "bg-primary/5",
      )}
    >
      {/* Selection checkbox (only for not-yet-managed rows); a fixed-width slot
          keeps the status dot aligned across selectable and managed rows. */}
      <span className="flex w-4 shrink-0 justify-center">
        {selectable && (
          <Checkbox checked={selected} onCheckedChange={onToggleSelect} aria-label={`Select ${item.name}`} />
        )}
      </span>
      {/* Status is a compact colored dot; the legend lives in the status strip. */}
      <Tooltip>
        <TooltipTrigger asChild>
          <span className={cn("h-2 w-2 shrink-0 rounded-full", meta.dot)} />
        </TooltipTrigger>
        <TooltipContent>{meta.label}</TooltipContent>
      </Tooltip>

      {/* A minimum width before the actions wrap below, so a narrow screen
          never squeezes the name down to nothing. */}
      <div className="min-w-[8rem] flex-1">
        <div className="truncate text-sm font-medium">{item.name}</div>
        {item.description && (
          <p className="truncate text-xs text-muted-foreground">{item.description}</p>
        )}
      </div>

      {/* Actions never shrink, so a long description can't push them off-row.
          Preview stays visible (core to the consent flow); the primary action is
          one button; secondary options collapse into an overflow menu. */}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 text-muted-foreground"
              onClick={onPreview}
              disabled={busy}
            >
              <Eye className="h-4 w-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Preview Diff</TooltipContent>
        </Tooltip>

        {item.managed ? (
          <>
            <LoadingButton
              variant="secondary"
              size="sm"
              className="w-20"
              onClick={onSync}
              disabled={busy}
              title="Sync just this item"
              loading={busy}
              icon={Play}
              iconClassName="mr-1 h-3.5 w-3.5"
            >
              Sync
            </LoadingButton>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" className="h-8 w-8" disabled={busy}>
                  <MoreHorizontal className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                {onOptions && (
                  <>
                    <DropdownMenuItem onSelect={() => onOptions()}>
                      <Settings2 className="mr-2 h-4 w-4" /> Options…
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                  </>
                )}
                <DropdownMenuItem onSelect={() => onManage()}>
                  <X className="mr-2 h-4 w-4" /> Stop Managing
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        ) : (
          <LoadingButton
            variant={item.existsInArr ? "outline" : "default"}
            size="sm"
            onClick={onManage}
            disabled={busy}
            className="w-24"
            title={
              item.existsInArr
                ? "Take over management — the next sync overwrites the app copy"
                : "Add this to the app now"
            }
            loading={busy}
            icon={item.existsInArr ? ShieldCheck : Plus}
            iconClassName="mr-1 h-3.5 w-3.5"
          >
            {item.existsInArr ? "Manage" : "Add"}
          </LoadingButton>
        )}
      </div>
    </div>
  );
}

// ─── Stale tab (managed items the guide no longer has) ───

const RESOURCE_TYPE_LABEL: Record<ResourceType, string> = {
  CUSTOM_FORMAT: "Custom Format",
  QUALITY_PROFILE: "Quality Profile",
  QUALITY_DEFINITION: "Quality Sizes",
  NAMING: "Naming",
};

function StaleTab({
  items,
  profiles,
  busyIds,
  fixingAll,
  syncing,
  onUnmanage,
  onDropFormats,
  onFixAll,
}: {
  items: StatusItem[];
  profiles: StaleProfileFormats[];
  busyIds: Set<string>;
  fixingAll: boolean;
  /** An instance-wide sync is running; per-item writes wait for it. */
  syncing: boolean;
  onUnmanage: (item: StatusItem) => void;
  onDropFormats: (entry: StaleProfileFormats) => void;
  onFixAll: () => void;
}) {
  const total = items.length + profiles.length;
  const anyBusy = busyIds.size > 0 || syncing;
  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1.5">
          <CardTitle className="text-base/6">Stale Items</CardTitle>
          <CardDescription>
            Managed items and Profile Formats scores that the TRaSH guide no longer has. Syncs skip
            them. Fixing them only updates Librariarr — nothing is changed or deleted in the app, so
            remove anything you no longer want there yourself.
          </CardDescription>
        </div>
        {total > 0 && (
          <LoadingButton
            size="sm"
            className="shrink-0"
            onClick={onFixAll}
            disabled={anyBusy}
            loading={fixingAll}
            icon={CheckCircle2}
            iconClassName="mr-1.5 h-4 w-4"
          >
            Fix All ({total})
          </LoadingButton>
        )}
      </CardHeader>
      <CardContent className="space-y-6">
        {total === 0 && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <CheckCircle2 className="h-4 w-4 text-green" /> Nothing stale — every managed item is
            still in the guide.
          </p>
        )}

        {items.length > 0 && (
          <div className="space-y-2">
            <div className="eyebrow text-muted-foreground">Managed Items</div>
            <div className="divide-y divide-border rounded-md border">
              {items.map((item) => {
                const busy = busyIds.has(item.trashId);
                return (
                  <div
                    key={`${item.resourceType}:${item.trashId}`}
                    className="flex flex-wrap items-center gap-3 px-3 py-2"
                  >
                    <ColorChip className="bg-muted/40 text-muted-foreground">
                      {RESOURCE_TYPE_LABEL[item.resourceType]}
                    </ColorChip>
                    <div className="min-w-[8rem] flex-1">
                      <div className="truncate text-sm font-medium">{item.name}</div>
                      <p className="truncate font-mono text-xs text-muted-foreground">{item.trashId}</p>
                    </div>
                    <LoadingButton
                      variant="outline"
                      size="sm"
                      onClick={() => onUnmanage(item)}
                      disabled={anyBusy}
                      loading={busy}
                      icon={X}
                      iconClassName="mr-1 h-3.5 w-3.5"
                    >
                      Stop Managing
                    </LoadingButton>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {profiles.length > 0 && (
          <div className="space-y-2">
            <div className="eyebrow text-muted-foreground">Profile Formats</div>
            <div className="divide-y divide-border rounded-md border">
              {profiles.map((entry) => {
                const busy = busyIds.has(entry.managedResourceId);
                return (
                  <div
                    key={entry.managedResourceId}
                    className="flex flex-wrap items-center gap-3 px-3 py-2"
                  >
                    <div className="min-w-[8rem] flex-1 space-y-1">
                      <div className="truncate text-sm font-medium">{entry.profileName}</div>
                      <div className="flex flex-wrap gap-1">
                        {entry.formats.map((f) => (
                          <ColorChip
                            key={f.trashId}
                            className="border-amber/25 bg-amber-dim text-amber"
                            title={f.trashId}
                          >
                            {f.name}
                          </ColorChip>
                        ))}
                      </div>
                    </div>
                    <LoadingButton
                      variant="outline"
                      size="sm"
                      onClick={() => onDropFormats(entry)}
                      disabled={anyBusy}
                      loading={busy}
                      icon={X}
                      iconClassName="mr-1 h-3.5 w-3.5"
                    >
                      Remove From Profile
                    </LoadingButton>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ─── Quality-definition (singleton) card ───

function SingletonCard({
  item,
  busy,
  onManage,
  onPreview,
  onSync,
}: {
  item: StatusItem;
  busy: boolean;
  onManage: () => void;
  onPreview: () => void;
  onSync: () => void;
}) {
  const meta = STATUS_META[item.status];
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base/6">{item.name}</CardTitle>
            <CardDescription>{item.description}</CardDescription>
          </div>
          <ColorChip className={meta.className}>{meta.label}</ColorChip>
        </div>
      </CardHeader>
      <CardContent className="flex flex-wrap items-center gap-2">
        <Button variant="ghost" size="sm" onClick={onPreview} disabled={busy}>
          <Eye className="mr-1 h-3.5 w-3.5" /> Preview Diff
        </Button>
        {item.managed && (
          <LoadingButton variant="secondary" size="sm" onClick={onSync} disabled={busy} loading={busy} icon={Play} iconClassName="mr-1 h-3.5 w-3.5">
            Sync Now
          </LoadingButton>
        )}
        <LoadingButton
          variant={item.managed ? "outline" : "default"}
          size="sm"
          onClick={onManage}
          disabled={busy}
          loading={busy}
          iconClassName="mr-1 h-3.5 w-3.5"
        >
          {item.managed ? "Stop Managing" : "Manage Sizes"}
        </LoadingButton>
      </CardContent>
    </Card>
  );
}

// ─── Naming card (variant selectors) ───

function NamingCard({
  service,
  item,
  naming,
  busy,
  onManage,
  onUnmanage,
  onPreview,
  onSync,
}: {
  service: ServiceType;
  item: StatusItem;
  naming: TrashNaming | null;
  busy: boolean;
  onManage: (selection: NamingSelection) => void;
  onUnmanage: () => void;
  onPreview: (selection: NamingSelection) => void;
  onSync: () => void;
}) {
  // Seed from the currently-managed selection so a managed naming item shows
  // its variants (the card is keyed per instance, so this re-seeds on switch).
  const [sel, setSel] = useState<NamingSelection>((item.selection as NamingSelection | null) ?? {});
  const meta = STATUS_META[item.status];

  const groups: { key: keyof NamingSelection; label: string; options: Record<string, string> }[] = [];
  if (naming) {
    if (service === "RADARR") {
      if (naming.file) groups.push({ key: "file", label: "Movie file", options: naming.file });
      if (naming.folder) groups.push({ key: "folder", label: "Movie folder", options: naming.folder });
    } else {
      if (naming.series) groups.push({ key: "series", label: "Series folder", options: naming.series });
      if (naming.season) groups.push({ key: "season", label: "Season folder", options: naming.season });
      if (naming.episodes?.standard) groups.push({ key: "standard", label: "Standard episode", options: naming.episodes.standard });
      if (naming.episodes?.daily) groups.push({ key: "daily", label: "Daily episode", options: naming.episodes.daily });
      if (naming.episodes?.anime) groups.push({ key: "anime", label: "Anime episode", options: naming.episodes.anime });
    }
  }

  const hasSelection = Object.values(sel).some(Boolean);

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base/6">{item.name}</CardTitle>
            <CardDescription>
              Choose the naming variants to apply, then let Librariarr manage them.
            </CardDescription>
          </div>
          <ColorChip className={meta.className}>{meta.label}</ColorChip>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {groups.length === 0 ? (
          <p className="text-sm text-muted-foreground">Guide naming data unavailable.</p>
        ) : (
          groups.map((g) => (
            <div key={g.key} className="space-y-1.5">
              <Label className="text-xs">{g.label}</Label>
              <Select
                value={sel[g.key] ?? ""}
                onValueChange={(v) => setSel((s) => ({ ...s, [g.key]: v }))}
              >
                <SelectTrigger className="h-9">
                  <SelectValue placeholder="Keep current" />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(g.options).map(([k, v]) => (
                    <SelectItem key={k} value={k}>
                      <span className="font-medium">{k}</span>
                      <span className="ml-2 text-xs text-muted-foreground">{v}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {sel[g.key] && (
                <p className="truncate font-mono text-[11px] text-muted-foreground">
                  {g.options[sel[g.key]!]}
                </p>
              )}
            </div>
          ))
        )}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button variant="ghost" size="sm" onClick={() => onPreview(sel)} disabled={busy || !hasSelection}>
            <Eye className="mr-1 h-3.5 w-3.5" /> Preview Diff
          </Button>
          <LoadingButton size="sm" onClick={() => onManage(sel)} disabled={busy || !hasSelection} loading={busy} icon={ShieldCheck} iconClassName="mr-1 h-3.5 w-3.5">
            {item.managed ? "Update Selection" : "Manage Naming"}
          </LoadingButton>
          {item.managed && (
            <LoadingButton variant="secondary" size="sm" onClick={onSync} disabled={busy} loading={busy} icon={Play} iconClassName="mr-1 h-3.5 w-3.5">
              Sync Now
            </LoadingButton>
          )}
          {item.managed && (
            <Button variant="outline" size="sm" onClick={onUnmanage} disabled={busy}>
              Stop Managing
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

// ─── Profile custom-format assignment ───

/** Custom-format name key, matching the backend's trimmed, case-insensitive lookup. */
function normalizeCfName(name: string): string {
  return name.trim().toLowerCase();
}

/** Assigned formats are shown highest-score-first (ties broken by name). */
function sortFormatsByScore(list: ProfileCfFormat[]): ProfileCfFormat[] {
  return [...list].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

/**
 * Integer score field with a local text buffer. A bare `type="number"` bound to
 * the numeric state can't hold the intermediate states of typing a negative
 * value — `parseInt("-") || 0` snaps the field to 0 the instant you type "-",
 * so a negative score is impossible to enter. This keeps the raw text while
 * editing (allowing "" and "-"), commits the parsed integer to state, and
 * normalizes on blur. Re-syncs from the prop only while unfocused so an external
 * change (profile switch, reload) doesn't clobber active typing.
 */
function ScoreInput({
  value,
  onChange,
  disabled,
}: {
  value: number;
  onChange: (n: number) => void;
  disabled?: boolean;
}) {
  const [text, setText] = useState(String(Number.isFinite(value) ? value : 0));
  const focusedRef = useRef(false);
  useEffect(() => {
    if (!focusedRef.current) setText(String(Number.isFinite(value) ? value : 0));
  }, [value]);
  return (
    <Input
      type="text"
      inputMode="numeric"
      value={text}
      disabled={disabled}
      onFocus={() => {
        focusedRef.current = true;
      }}
      onChange={(e) => {
        const raw = e.target.value;
        // Empty or a lone "-" are valid *intermediate* states while typing.
        if (raw === "" || raw === "-") {
          setText(raw);
          onChange(0);
          return;
        }
        if (!/^-?\d+$/.test(raw)) return; // ignore non-integer keystrokes
        setText(raw);
        onChange(parseInt(raw, 10));
      }}
      onBlur={() => {
        focusedRef.current = false;
        const n = parseInt(text, 10);
        const val = Number.isFinite(n) ? n : 0;
        setText(String(val));
        onChange(val);
      }}
      className="h-8 w-20 text-right tabular-nums sm:w-24"
      title="Score"
    />
  );
}

function ProfileFormatsTab({
  serviceType,
  instanceId,
  instanceName,
  catalogCfs,
  catalogCategories,
  cfExistsInApp,
  isCurrentInstance,
  onShowReport,
  onManagedChange,
  reloadSignal,
}: {
  serviceType: ServiceType;
  instanceId: string;
  instanceName: string;
  catalogCfs: CatalogCf[];
  catalogCategories: CfCategory[];
  /** trashId → exists in the app, from the page's CUSTOM_FORMAT status items. */
  cfExistsInApp: Map<string, boolean>;
  /** False once the user has switched to another instance (this tab is keyed per instance). */
  isCurrentInstance: () => boolean;
  /** Only opens the report while this tab's instance is still selected. */
  onShowReport: (title: string, items: PlanItem[], dryRun: boolean) => void;
  /** Refresh the page-level status after a change here (managed totals, buttons). */
  onManagedChange?: () => void;
  /** Changes when another tab rewrote a saved assignment; re-read them. */
  reloadSignal?: number;
}) {
  const [profiles, setProfiles] = useState<ArrProfile[]>([]);
  const [assignments, setAssignments] = useState<ProfileCfAssignment[]>([]);
  const [selectedProfile, setSelectedProfile] = useState<string>("");
  const [formats, setFormats] = useState<ProfileCfFormat[]>([]);
  // The list the profile was opened with (a managed profile's saved formats, an
  // unmanaged one's seeded list), replaced by the saved list after a Save.
  // Unsaved edits are measured against it, and Discard restores it.
  const [baseline, setBaseline] = useState<ProfileCfFormat[]>([]);
  // A profile picked while there are unsaved edits, awaiting confirmation.
  const [pendingProfile, setPendingProfile] = useState<string | null>(null);
  // Custom-format names that actually exist in the app — a score only applies to
  // one of these, so an assigned format outside this set is flagged inline.
  // `null` means "not loaded yet" (distinct from a genuinely empty instance, so
  // a fresh instance with zero custom formats still shows the Add affordance).
  const [instanceFormats, setInstanceFormats] = useState<Set<string> | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [cfQuery, setCfQuery] = useState("");
  const [pickerExpanded, setPickerExpanded] = useState<Set<string>>(new Set());
  const [attachedQuery, setAttachedQuery] = useState("");
  const [error, setError] = useState<string | null>(null);

  // The instance whose profiles are on screen. Re-reading them after an
  // action keeps the list mounted while the request runs: the spinner
  // unmounts it and sends the scroll back to the top. Only the first load
  // (and a different instance) shows it.
  const shownInstanceRef = useRef<string | null>(null);
  const load = useCallback(async (): Promise<ProfileCfAssignment[] | null> => {
    let loaded: ProfileCfAssignment[] | null = null;
    const instanceKey = `${serviceType}:${instanceId}`;
    if (shownInstanceRef.current !== instanceKey) setLoading(true);
    try {
      const [pRes, aRes] = await Promise.all([
        fetch(`/api/tools/trash/profiles?serviceType=${serviceType}&instanceId=${instanceId}`),
        fetch(`/api/tools/trash/assignments?serviceType=${serviceType}&instanceId=${instanceId}`),
      ]);
      // Defensive parse: a proxy/gateway can answer a 5xx with a non-JSON body.
      const pData = await pRes.json().catch(() => ({}));
      const aData = await aRes.json().catch(() => ({}));
      if (pRes.ok) {
        setProfiles(pData.profiles ?? []);
        setInstanceFormats(
          new Set<string>((pData.instanceFormatNames ?? []).map((n: string) => normalizeCfName(n))),
        );
        setError(null);
        shownInstanceRef.current = instanceKey;
      } else {
        setError(pData.error ?? "Failed to load quality profiles");
      }
      if (aRes.ok) {
        loaded = (aData.assignments ?? []).filter(
          (x: { resourceType: string }) => x.resourceType === "PROFILE_CF",
        );
        setAssignments(loaded ?? []);
      }
    } catch {
      // Only a rejected fetch lands here (both body parses are guarded).
      setError(`${NETWORK_ERROR} to load quality profiles`);
      toast.error(`${NETWORK_ERROR} to load quality profiles`);
    } finally {
      setLoading(false);
    }
    return loaded;
  }, [serviceType, instanceId]);

  // Toast suffix naming the app once the user has switched away mid-action.
  const elsewhere = () => (isCurrentInstance() ? "" : ` on ${instanceName}`);

  useEffect(() => {
    void (async () => {
      await load();
    })();
  }, [load]);


  const assignmentFor = (name: string) => assignments.find((a) => a.trashId === name);
  const currentAssignment = selectedProfile ? assignmentFor(selectedProfile) : undefined;
  const currentProfile = profiles.find((p) => p.name === selectedProfile);

  // Managed profiles (those with a saved PROFILE_CF assignment), always listed
  // so they can be jumped to without opening the dropdown.
  const managedProfileNames = useMemo(
    () => [...assignments.map((a) => a.trashId)].sort((a, b) => a.localeCompare(b)),
    [assignments],
  );

  // Guide custom formats keyed by lowercased name (to map a profile's current
  // scores — which are keyed by name — back to guide trash_ids).
  const cfByName = useMemo(() => {
    const m = new Map<string, CatalogCf>();
    for (const cf of catalogCfs) m.set(cf.name.toLowerCase(), cf);
    return m;
  }, [catalogCfs]);

  // Guide trash_ids, to spot a saved format the guide has since removed: the
  // assignments route refuses an unknown trash_id, so such a row would make the
  // profile unsavable. Until the catalog has loaded (empty), nothing is flagged.
  const catalogIds = useMemo(() => new Set(catalogCfs.map((cf) => cf.trashId)), [catalogCfs]);
  const isRemovedFromGuide = (f: ProfileCfFormat) => catalogCfs.length > 0 && !catalogIds.has(f.trashId);

  // A score only applies to a custom format that already exists in the app. The
  // page's status (resolved by trash_id against the CURRENT guide name, matched
  // trimmed and case-insensitively like the backend's findManagedArrResource) is the
  // authority: a saved row's name is from save time and goes stale on a guide
  // rename. Only a format the status doesn't know falls back to a name check
  // against the instance's format list — an exact match there would call "hdr"
  // not-in-app while the sync treats it as the user's existing "HDR". Until that
  // list has loaded (`null`), assume present so nothing is falsely flagged — but
  // once loaded, an empty set correctly reports every format as not-yet-in-app.
  const isInApp = (f: ProfileCfFormat) => {
    const known = cfExistsInApp.get(f.trashId);
    if (known !== undefined) return known;
    return instanceFormats === null || instanceFormats.has(normalizeCfName(f.name));
  };
  // "Add & apply" creates the format, so it's offered only where the status
  // positively says it isn't in the app — never on a name guess, which could
  // overwrite an unmanaged format with no take-over confirmation.
  const canAddToApp = (f: ProfileCfFormat) => cfExistsInApp.get(f.trashId) === false;

  // Unsaved-edit guard: a real (non-dry-run) Sync applies the STORED selection,
  // so syncing with unsaved edits would silently apply stale scores while
  // Preview shows the live ones, and "Add & apply" would save and apply edits
  // nobody previewed. Both are refused until the edits are saved — for a managed
  // profile and an unmanaged one alike, measured against the opened list.
  const formatsKey = (fmts?: ProfileCfFormat[] | null) =>
    JSON.stringify(
      (fmts ?? []).map((f) => [f.trashId, f.score]).sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    );
  const isDirty = !!selectedProfile && formatsKey(formats) !== formatsKey(baseline);

  // Assigned formats that don't yet exist in the app (their score can't apply),
  // and the subset that can be added in one click.
  const missingFormats = formats.filter((f) => !isRemovedFromGuide(f) && !isInApp(f));
  const addableMissing = missingFormats.filter(canAddToApp);

  const selectProfile = (name: string, saved: ProfileCfAssignment[] = assignments) => {
    setSelectedProfile(name);
    setCfQuery("");
    setAttachedQuery("");
    const existing = saved.find((a) => a.trashId === name);
    // A managed profile opens on exactly its saved list. Merging the app's
    // current scores in would make it open dirty (Sync disabled) and bring back
    // any format the user removed, so a removal could never be saved. Names are
    // refreshed from the guide by trash_id (the saved one is from save time);
    // that doesn't make it dirty, which compares trash_ids and scores only.
    if (existing) {
      const nameById = new Map(catalogCfs.map((cf) => [cf.trashId, cf.name]));
      const list = sortFormatsByScore(
        (existing.selection?.formats ?? []).map((f) => ({ ...f, name: nameById.get(f.trashId) ?? f.name })),
      );
      setFormats(list);
      setBaseline(list.map((f) => ({ ...f })));
      return;
    }
    // An unmanaged profile is seeded with every guide custom format currently
    // scored on it, so its assigned formats are listed and can be overridden.
    const profile = profiles.find((p) => p.name === name);
    const byTrashId = new Map<string, ProfileCfFormat>();
    for (const [cfName, score] of Object.entries(profile?.formatScores ?? {})) {
      const guideCf = cfByName.get(cfName.toLowerCase());
      if (guideCf) byTrashId.set(guideCf.trashId, { trashId: guideCf.trashId, name: guideCf.name, score });
    }
    const list = sortFormatsByScore([...byTrashId.values()]);
    setFormats(list);
    setBaseline(list.map((f) => ({ ...f })));
  };

  // Another tab rewrote saved assignments (the Stale tab dropping removed
  // formats): re-read them, and re-open the profile on screen from its new saved
  // list unless it has unsaved edits here.
  const seenReloadRef = useRef(reloadSignal);
  useEffect(() => {
    if (seenReloadRef.current === reloadSignal) return;
    seenReloadRef.current = reloadSignal;
    const profile = selectedProfile;
    const dirty = isDirty;
    void (async () => {
      const list = await load();
      if (list && profile && !dirty && list.some((a) => a.trashId === profile)) {
        selectProfile(profile, list);
      }
    })();
    // Runs on the signal only; the other values are read as of that render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadSignal]);

  // Picking another profile replaces the local list, so ask first when that
  // would throw away unsaved edits.
  const requestProfile = (name: string) => {
    if (name !== selectedProfile && isDirty) setPendingProfile(name);
    else selectProfile(name);
  };

  const discardEdits = () => setFormats(baseline.map((f) => ({ ...f })));

  /**
   * The list to persist: `formats` minus any format the guide has since removed
   * (the assignments route would refuse the whole save over one). Drops them
   * from the local list too, and says how many went.
   */
  const savableFormats = (): ProfileCfFormat[] => {
    const kept = formats.filter((f) => !isRemovedFromGuide(f));
    const dropped = formats.length - kept.length;
    if (dropped) {
      setFormats(kept);
      toast.info(
        `Dropped ${dropped} custom format${dropped === 1 ? "" : "s"} no longer in the TRaSH guide`,
      );
    }
    return kept;
  };

  const addFormat = (cf: CatalogCf) => {
    if (formats.some((f) => f.trashId === cf.trashId)) return;
    // Re-sort on add so the new format lands in its score position. Inline score
    // edits intentionally don't re-sort (that would make the row jump while typing).
    setFormats((prev) => sortFormatsByScore([...prev, { trashId: cf.trashId, name: cf.name, score: cf.defaultScore }]));
    setCfQuery("");
  };
  const removeFormat = (trashId: string) =>
    setFormats((prev) => prev.filter((f) => f.trashId !== trashId));
  const setScore = (trashId: string, score: number) =>
    setFormats((prev) => prev.map((f) => (f.trashId === trashId ? { ...f, score } : f)));

  const save = async () => {
    if (!selectedProfile) return;
    const profileName = selectedProfile;
    const toSave = savableFormats();
    setBusy(true);
    try {
      const res = await fetch("/api/tools/trash/assignments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          serviceType,
          instanceId,
          items: [
            {
              resourceType: "PROFILE_CF",
              trashId: profileName,
              name: profileName,
              selection: { formats: toSave },
            },
          ],
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error((d.error ?? "Failed to save") + elsewhere());
        return;
      }
      setBaseline(toSave.map((f) => ({ ...f })));
      toast.success(`Saved custom formats for “${profileName}” (not applied until you Sync)${elsewhere()}`);
      await load();
      onManagedChange?.();
    } catch {
      toast.error(NETWORK_ERROR + elsewhere());
    } finally {
      setBusy(false);
    }
  };

  const runSync = async (dryRun: boolean) => {
    if (!selectedProfile) return;
    const profileName = selectedProfile;
    setBusy(true);
    try {
      const res = await fetch("/api/tools/trash/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          serviceType,
          instanceId,
          dryRun,
          items: [
            {
              resourceType: "PROFILE_CF",
              trashId: profileName,
              // dry-run previews the current (possibly unsaved) edits.
              ...(dryRun ? { selection: { formats } } : {}),
            },
          ],
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error((d.error ?? "Sync failed") + elsewhere());
        return;
      }
      const items: PlanItem[] = d.report?.items ?? [];
      let applied = false;
      if (!dryRun) {
        // A SKIPped or warned PROFILE_CF item didn't fully apply — never report
        // it as applied (a dropped score comes back as an UPDATE with a warning).
        applied = toastSyncOutcome(
          items,
          `Applied custom-format scores to “${profileName}”`,
          undefined,
          elsewhere(),
        );
        await load();
        onManagedChange?.();
      }
      if (isCurrentInstance()) {
        onShowReport(
          dryRun ? `Preview: ${profileName}` : applied ? `Applied: ${profileName}` : `Sync: ${profileName}`,
          items,
          dryRun,
        );
      }
    } catch {
      toast.error(NETWORK_ERROR + elsewhere());
    } finally {
      setBusy(false);
    }
  };

  const unmanage = async () => {
    if (!currentAssignment) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/tools/trash/assignments/${currentAssignment.id}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        toast.error("Failed to stop managing" + elsewhere());
        return;
      }
      toast.success(`Stopped managing (existing scores left unchanged in the app)${elsewhere()}`);
      await load();
      onManagedChange?.();
    } catch {
      toast.error(NETWORK_ERROR + elsewhere());
    } finally {
      setBusy(false);
    }
  };

  // One-click "add & score": create the missing custom format(s) in the app
  // (the consent-gated write), then persist and sync this profile's selection so
  // the scores actually apply — without leaving the tab.
  // It saves and applies the WHOLE local list, so it's refused while there are
  // unsaved edits — otherwise it would persist and apply changes the user never
  // previewed, around the save-before-sync guard (the buttons are disabled too).
  const addToAppAndApply = async (toAdd: ProfileCfFormat[]) => {
    if (!selectedProfile || toAdd.length === 0 || isDirty) return;
    const profileName = selectedProfile;
    const postJson = (url: string, body: unknown) =>
      fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const report = (title: string, items: PlanItem[]) => {
      if (isCurrentInstance()) onShowReport(title, items, false);
    };
    setBusy(true);
    try {
      const cfItems = toAdd.map((f) => ({ resourceType: "CUSTOM_FORMAT", trashId: f.trashId, name: f.name }));
      // 1) Assign + create the custom format(s) in the app.
      const assignRes = await postJson("/api/tools/trash/assignments", { serviceType, instanceId, items: cfItems });
      if (!assignRes.ok) {
        const d = await assignRes.json().catch(() => ({}));
        toast.error((d.error ?? "Failed to add to app") + elsewhere());
        return;
      }
      const cfSync = await postJson("/api/tools/trash/sync", {
        serviceType,
        instanceId,
        dryRun: false,
        items: cfItems.map((i) => ({ resourceType: i.resourceType, trashId: i.trashId })),
      });
      const cfData = await cfSync.json().catch(() => ({}));
      if (!cfSync.ok) {
        toast.error((cfData.error ?? "Failed to create in app") + elsewhere());
        // The custom format(s) were already assigned (managed rows exist), so
        // refresh the page-level status too — not just this tab.
        await load();
        onManagedChange?.();
        return;
      }
      // A format the app refused to create comes back as a 200 with an ERROR
      // item — don't go on to save and apply scores as if it had been added.
      const cfErrors = ((cfData.report?.items ?? []) as PlanItem[]).filter((i) => i.action === "ERROR");
      if (cfErrors.length) {
        toast.error(
          `Couldn't add ${cfErrors.length} custom format${cfErrors.length === 1 ? "" : "s"} to ${instanceName}`,
          { description: describePlanItems(cfErrors) },
        );
        report(`Add to app: ${profileName}`, cfData.report.items);
        await load();
        onManagedChange?.();
        return;
      }
      // 2) Persist this profile's custom-format selection (minus any format the
      //    guide has since removed, which the save would refuse).
      const toSave = savableFormats();
      const saveRes = await postJson("/api/tools/trash/assignments", {
        serviceType,
        instanceId,
        items: [{ resourceType: "PROFILE_CF", trashId: profileName, name: profileName, selection: { formats: toSave } }],
      });
      if (!saveRes.ok) {
        const d = await saveRes.json().catch(() => ({}));
        toast.error((d.error ?? "Added to app, but failed to save the profile") + elsewhere());
        await load();
        onManagedChange?.();
        return;
      }
      setBaseline(toSave.map((f) => ({ ...f })));
      // 3) Apply the profile scores now that the format(s) exist.
      const pfSync = await postJson("/api/tools/trash/sync", {
        serviceType,
        instanceId,
        dryRun: false,
        items: [{ resourceType: "PROFILE_CF", trashId: profileName }],
      });
      const d = await pfSync.json().catch(() => ({}));
      if (!pfSync.ok) {
        toast.error((d.error ?? "Added to app, but the profile sync failed") + elsewhere());
        await load();
        onManagedChange?.();
        return;
      }
      toastSyncOutcome(
        d.report?.items ?? [],
        `Added ${toAdd.length} custom format${toAdd.length === 1 ? "" : "s"} to ${instanceName} and applied the scores`,
      );
      report(`Add & apply: ${profileName}`, d.report?.items ?? []);
      await load();
      onManagedChange?.();
    } catch {
      toast.error(NETWORK_ERROR + elsewhere());
      // Any step may already have written (assigned/created) before the failure.
      onManagedChange?.();
    } finally {
      setBusy(false);
    }
  };

  // Addable custom formats (not already attached), grouped into the guide's
  // categories for the drilldown picker.
  const attachedIds = new Set(formats.map((f) => f.trashId));
  const addableCfs = catalogCfs
    .filter((cf) => !attachedIds.has(cf.trashId))
    .filter((cf) => !cfQuery || cf.name.toLowerCase().includes(cfQuery.toLowerCase()));
  const addableGroups = catalogCategories.length
    ? groupByCategory(addableCfs, catalogCategories)
    : [{ name: "All custom formats", items: addableCfs }];
  const pickerSearching = cfQuery.trim().length > 0;
  const isPickerOpen = (name: string) => pickerSearching || pickerExpanded.has(name);
  const togglePicker = (name: string) =>
    setPickerExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base/6">Attach custom formats to a quality profile</CardTitle>
        <CardDescription>
          Pick any quality profile on {instanceName} — including ones you created yourself. Its
          guide custom formats and current scores are listed so you can override any of them, and
          you can add more. Only the scores you set are changed; the rest of the profile is left
          alone.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading quality profiles…
          </div>
        ) : error ? (
          <InlineError multiline>{error}</InlineError>
        ) : profiles.length === 0 ? (
          <p className="text-sm text-muted-foreground">No quality profiles found on this instance.</p>
        ) : (
          <>
            {/* Profile picker + always-visible managed profiles */}
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <Select value={selectedProfile} onValueChange={requestProfile} disabled={busy}>
                  <SelectTrigger className="w-72">
                    <SelectValue placeholder="Select a quality profile" />
                  </SelectTrigger>
                  <SelectContent>
                    {profiles.map((p) => (
                      <SelectItem key={p.id} value={p.name} textValue={p.name}>
                        <span className="flex items-center gap-1.5">
                          {p.name}
                          {assignmentFor(p.name) && (
                            <ShieldCheck
                              className="h-3.5 w-3.5 shrink-0 text-green"
                              aria-label="managed"
                            />
                          )}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {currentProfile && (
                  <span className="text-xs text-muted-foreground">
                    {Object.keys(currentProfile.formatScores).length} custom format(s) currently scored
                  </span>
                )}
              </div>

              {managedProfileNames.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="mr-1 text-xs text-muted-foreground">Managed:</span>
                  {managedProfileNames.map((name) => (
                    <Button
                      key={name}
                      variant={name === selectedProfile ? "secondary" : "outline"}
                      size="sm"
                      className="h-7"
                      onClick={() => requestProfile(name)}
                      disabled={busy}
                    >
                      <ShieldCheck className="mr-1 h-3.5 w-3.5 text-green" />
                      {name}
                    </Button>
                  ))}
                </div>
              )}
            </div>

            {selectedProfile ? (
              <>
                {/* Two columns: assigned formats (left) · add formats (right). */}
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  {/* LEFT — assigned formats, highest score first, each editable. */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <Label className="text-xs text-muted-foreground">
                        Assigned custom formats ({formats.length})
                      </Label>
                      {formats.length > 8 && (
                        <Input
                          placeholder="Filter…"
                          value={attachedQuery}
                          onChange={(e) => setAttachedQuery(e.target.value)}
                          className="h-8 w-40"
                        />
                      )}
                    </div>
                    {missingFormats.length > 0 && (
                      <div className="flex items-start gap-2 rounded-md border border-amber/30 bg-amber/5 px-2.5 py-2 text-[11px] text-amber">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span className="flex-1">
                          {missingFormats.length} format{missingFormats.length === 1 ? "" : "s"} below{" "}
                          {missingFormats.length === 1 ? "isn't" : "aren't"} in this app yet — the score
                          won&apos;t apply until the custom format exists.
                          {isDirty && addableMissing.length > 0 && " Save or discard your changes first to add them."}
                        </span>
                        {addableMissing.length > 0 && (
                          <LoadingButton
                            size="sm"
                            variant="outline"
                            className="h-7 shrink-0 border-amber/40 text-amber hover:text-amber"
                            onClick={() => addToAppAndApply(addableMissing)}
                            disabled={busy || isDirty}
                            title={
                              isDirty
                                ? "Save or discard your changes first"
                                : "Add the missing custom formats to the app and apply their scores"
                            }
                            loading={busy}
                            icon={Plus}
                            iconClassName="mr-1 h-3.5 w-3.5"
                          >
                            Add All &amp; Apply ({addableMissing.length})
                          </LoadingButton>
                        )}
                      </div>
                    )}
                    <div className="h-[24rem] overflow-y-auto overflow-x-hidden rounded-md border border-white/5">
                      {formats.length === 0 ? (
                        <p className="p-4 text-center text-sm text-muted-foreground">
                          No custom formats assigned yet — add some from the right.
                        </p>
                      ) : (
                        <div className="divide-y divide-white/5">
                          {formats
                            .filter((f) => !attachedQuery || f.name.toLowerCase().includes(attachedQuery.toLowerCase()))
                            .map((f) => (
                              <div key={f.trashId} className="flex items-center gap-2 px-3 py-2">
                                <span className="min-w-0 flex-1 truncate text-sm">
                                  {f.name}
                                  {isRemovedFromGuide(f) ? (
                                    <ColorChip
                                      className="ml-2 border-red/25 bg-red-dim text-red"
                                      title="No longer in the TRaSH guide — it's dropped on the next save; remove it to clear this"
                                    >
                                      removed from guide
                                    </ColorChip>
                                  ) : !isInApp(f) ? (
                                    <ColorChip
                                      className="ml-2 border-amber/25 bg-amber-dim text-amber"
                                      title="Not in this app yet — add & sync it from the Custom Formats tab"
                                    >
                                      not in app
                                    </ColorChip>
                                  ) : (
                                    f.score === 0 && (
                                      <span
                                        className="ml-2 text-[10px] text-muted-foreground"
                                        title="A score of 0 has no effect — set a score for this format to matter"
                                      >
                                        0 · no effect
                                      </span>
                                    )
                                  )}
                                </span>
                                <div className="flex shrink-0 items-center gap-1.5">
                                  {canAddToApp(f) && (
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      className="h-8 border-amber/40 text-amber hover:text-amber"
                                      onClick={() => addToAppAndApply([f])}
                                      disabled={busy || isDirty}
                                      title={
                                        isDirty
                                          ? "Save or discard your changes first"
                                          : "Add this custom format to the app and apply its score"
                                      }
                                    >
                                      <Plus className="mr-1 h-3.5 w-3.5" /> Add
                                    </Button>
                                  )}
                                  <ScoreInput
                                    value={f.score}
                                    onChange={(n) => setScore(f.trashId, n)}
                                    disabled={busy}
                                  />
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    className="h-8 w-8"
                                    onClick={() => removeFormat(f.trashId)}
                                    disabled={busy}
                                    title="Remove"
                                  >
                                    <X className="h-4 w-4" />
                                  </Button>
                                </div>
                              </div>
                            ))}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* RIGHT — add formats, drill down by TRaSH category. */}
                  <div className="space-y-2">
                    <Label className="text-xs">Add a custom format — drill down by category</Label>
                    <Input
                      placeholder="Search all custom formats…"
                      value={cfQuery}
                      onChange={(e) => setCfQuery(e.target.value)}
                      className="h-8"
                    />
                    <div className="h-[24rem] overflow-y-auto overflow-x-hidden rounded-md border border-white/5">
                      {addableGroups.length === 0 || addableGroups.every((g) => g.items.length === 0) ? (
                        <p className="p-3 text-center text-xs text-muted-foreground">
                          No custom formats to add.
                        </p>
                      ) : (
                        <div className="divide-y divide-white/5">
                          {addableGroups.map((g) => (
                            <CategorySection
                              key={g.name}
                              name={g.name}
                              count={g.items.length}
                              expanded={isPickerOpen(g.name)}
                              onToggle={() => togglePicker(g.name)}
                            >
                              {g.items.map((cf) => (
                                <button
                                  key={cf.trashId}
                                  type="button"
                                  onClick={() => addFormat(cf)}
                                  disabled={busy}
                                  className="flex w-full items-center justify-between gap-2 px-3 py-1.5 pl-8 text-left text-sm hover:bg-white/5 disabled:pointer-events-none disabled:opacity-50"
                                >
                                  <span className="flex min-w-0 items-center gap-1.5">
                                    <Plus className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                    <span className="truncate">{cf.name}</span>
                                  </span>
                                  <span className="ml-2 shrink-0 text-xs text-muted-foreground">
                                    default {cf.defaultScore}
                                  </span>
                                </button>
                              ))}
                            </CategorySection>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                {/* Actions */}
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="ghost" size="sm" onClick={() => runSync(true)} disabled={busy || formats.length === 0}>
                    <Eye className="mr-1 h-3.5 w-3.5" /> Preview Diff
                  </Button>
                  <LoadingButton size="sm" onClick={save} disabled={busy} loading={busy} icon={ShieldCheck} iconClassName="mr-1 h-3.5 w-3.5">
                    Save
                  </LoadingButton>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => runSync(false)}
                    disabled={busy || !currentAssignment || isDirty}
                    title={
                      !currentAssignment
                        ? "Save first"
                        : isDirty
                          ? "Save your changes before syncing"
                          : "Apply scores to the profile"
                    }
                  >
                    <Play className="mr-1 h-3.5 w-3.5" /> Sync
                  </Button>
                  {isDirty && (
                    <>
                      <span className="text-xs text-amber">
                        {currentAssignment ? "Unsaved changes — Save to sync" : "Unsaved changes"}
                      </span>
                      {/* Restores the list the profile was opened with (or last saved). */}
                      <Button variant="ghost" size="sm" onClick={discardEdits} disabled={busy}>
                        Discard
                      </Button>
                    </>
                  )}
                  {currentAssignment && (
                    <Button variant="outline" size="sm" onClick={unmanage} disabled={busy}>
                      Stop Managing
                    </Button>
                  )}
                </div>
              </>
            ) : (
              <p className="rounded-md border border-dashed border-white/10 p-6 text-center text-sm text-muted-foreground">
                Select a quality profile above to view and edit its custom-format scores.
              </p>
            )}
          </>
        )}
      </CardContent>

      {/* Switching profile with unsaved edits */}
      <ConfirmDialog
        open={pendingProfile !== null}
        onOpenChange={(o) => { if (!o) setPendingProfile(null); }}
        title="Discard unsaved changes?"
        description={
          <>
            Your edits to <span className="font-medium text-foreground">{selectedProfile}</span> haven&apos;t
            been saved. Switching to{" "}
            <span className="font-medium text-foreground">{pendingProfile}</span> discards them.
          </>
        }
        cancelLabel="Keep Editing"
        confirmLabel={<>Discard &amp; Switch</>}
        onConfirm={() => {
          if (pendingProfile !== null) selectProfile(pendingProfile);
          setPendingProfile(null);
        }}
      />
    </Card>
  );
}

// ─── Quality-profile options (score set + reset unmatched scores) ───

const GUIDE_DEFAULT_SCORE_SET = "__default__";

function QualityProfileOptionsDialog({
  item,
  scoreSets,
  busy,
  onClose,
  onSave,
}: {
  item: StatusItem | null;
  scoreSets: string[];
  busy: boolean;
  onClose: () => void;
  onSave: (selection: QualityProfileSelection) => void;
}) {
  return (
    <Dialog open={!!item} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        {item && (
          <OptionsForm
            key={item.trashId}
            item={item}
            scoreSets={scoreSets}
            busy={busy}
            onCancel={onClose}
            onSave={onSave}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function OptionsForm({
  item,
  scoreSets,
  busy,
  onCancel,
  onSave,
}: {
  item: StatusItem;
  scoreSets: string[];
  busy: boolean;
  onCancel: () => void;
  onSave: (selection: QualityProfileSelection) => void;
}) {
  const initial = (item.selection ?? null) as QualityProfileSelection | null;
  const [scoreSet, setScoreSet] = useState<string>(initial?.scoreSet ?? GUIDE_DEFAULT_SCORE_SET);
  const [reset, setReset] = useState<boolean>(initial?.resetUnmatchedScores ?? false);
  const [exceptNames, setExceptNames] = useState<string>((initial?.resetExcept ?? []).join("\n"));

  const parseLines = (text: string) =>
    text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);

  const submit = () => {
    const selection: QualityProfileSelection = {};
    if (scoreSet && scoreSet !== GUIDE_DEFAULT_SCORE_SET) selection.scoreSet = scoreSet;
    if (reset) {
      selection.resetUnmatchedScores = true;
      const names = parseLines(exceptNames);
      if (names.length) selection.resetExcept = names;
    }
    onSave(selection);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Profile options — {item.name}</DialogTitle>
        <DialogDescription>
          Fine-tune how this quality profile is synced. Changes are recorded now and applied on the
          next sync.
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-5 py-1">
        <div className="space-y-1.5">
          <Label className="text-xs">Score set</Label>
          <Select value={scoreSet} onValueChange={setScoreSet}>
            <SelectTrigger className="h-9">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={GUIDE_DEFAULT_SCORE_SET}>Guide default</SelectItem>
              {scoreSets.map((s) => (
                <SelectItem key={s} value={s}>
                  {s}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-[11px] text-muted-foreground">
            Which named custom-format score set to use (e.g. an SQP set). Leave on{" "}
            <span className="font-medium">Guide default</span> to use the profile&apos;s own score
            set.
          </p>
        </div>

        <div className="flex items-start justify-between gap-3 rounded-md border border-white/5 p-3">
          <div className="min-w-0">
            <Label className="text-sm">Reset unmatched scores</Label>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              Reset every custom-format score this profile doesn&apos;t manage back to 0. Off by
              default, so scores you set elsewhere are preserved.
            </p>
          </div>
          <Switch checked={reset} onCheckedChange={setReset} className="mt-0.5 shrink-0" />
        </div>

        {reset && (
          <div className="space-y-1.5">
            <Label className="text-xs">Keep these formats (exact names)</Label>
            <textarea
              value={exceptNames}
              onChange={(e) => setExceptNames(e.target.value)}
              placeholder="One custom-format name per line"
              rows={3}
              className="w-full rounded-md border border-input bg-transparent px-3 py-2 font-mono text-xs shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
            <p className="text-[11px] text-muted-foreground">
              A custom format whose name (case-insensitive) is listed here is left untouched by the
              reset.
            </p>
          </div>
        )}
      </div>

      <DialogFooter>
        <Button variant="outline" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
        <LoadingButton onClick={submit} disabled={busy} loading={busy} icon={ShieldCheck} iconClassName="mr-1.5 h-4 w-4">
          Save Options
        </LoadingButton>
      </DialogFooter>
    </>
  );
}

// ─── Report / diff body ───

function ReportBody({ items, dryRun }: { items: PlanItem[]; dryRun: boolean }) {
  // A dry run hides items that are truly in sync (NOOP), but KEEPS a NOOP item
  // that carries a warning — e.g. "custom format not present — add & sync it
  // first". Otherwise the user sees "no diff" with no explanation of why.
  const visible = dryRun
    ? items.filter((i) => i.action !== "NOOP" || i.warnings.length > 0)
    : items;
  const hiddenInSync = items.length - visible.length;

  if (visible.length === 0) {
    return (
      <p className="py-4 text-sm text-muted-foreground">
        {items.length === 0 ? "Nothing to sync." : "No changes — everything is already in sync."}
      </p>
    );
  }
  return (
    // Radix's viewport wraps its children in a `display: table` box that grows
    // to the widest line, so a long unbroken diff value (a regex, a JSON spec)
    // would widen the whole dialog past a phone's screen. Force it to a block
    // and let the values break anywhere.
    <ScrollArea className="max-h-[24rem] min-w-0 [&_[data-slot=scroll-area-viewport]>div]:!block">
      <div className="min-w-0 space-y-4 pr-2">
        {visible.map((item) => {
          const meta = ACTION_META[item.action];
          return (
            <div key={`${item.resourceType}:${item.trashId}`} className="rounded-md border border-white/5 p-3">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                {item.action === "ERROR" ? (
                  <AlertTriangle className="h-4 w-4 text-destructive" />
                ) : item.applied ? (
                  <CheckCircle2 className="h-4 w-4 text-green" />
                ) : null}
                <span className="min-w-0 break-words text-sm font-medium">{item.name}</span>
                <ColorChip className={meta.className}>{meta.label}</ColorChip>
              </div>
              {item.error && <p className="text-xs text-destructive [overflow-wrap:anywhere]">{item.error}</p>}
              {item.warnings.map((w, idx) => (
                <p key={idx} className="flex items-start gap-1 text-xs text-amber">
                  <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{w}</span>
                </p>
              ))}
              {item.diff.length > 0 && (
                <div className="mt-2 space-y-1">
                  {item.diff.slice(0, 40).map((d, idx) => (
                    <div key={idx} className="font-mono text-[11px] leading-relaxed [overflow-wrap:anywhere]">
                      <span className="text-muted-foreground">{d.path}: </span>
                      {d.kind !== "added" && <span className="text-destructive line-through">{fmt(d.before)}</span>}
                      {d.kind === "changed" && <span className="text-muted-foreground"> → </span>}
                      {d.kind !== "removed" && <span className="text-green">{fmt(d.after)}</span>}
                    </div>
                  ))}
                  {item.diff.length > 40 && (
                    <p className="text-[11px] text-muted-foreground">
                      …and {item.diff.length - 40} more change(s)
                    </p>
                  )}
                </div>
              )}
              {item.diff.length === 0 && item.action === "NOOP" && item.warnings.length === 0 && (
                <p className="text-xs text-muted-foreground">Already up to date.</p>
              )}
            </div>
          );
        })}
        {dryRun && hiddenInSync > 0 && (
          <p className="text-xs text-muted-foreground">
            {hiddenInSync} item{hiddenInSync === 1 ? "" : "s"} already in sync (hidden).
          </p>
        )}
      </div>
    </ScrollArea>
  );
}
