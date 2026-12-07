"use client";

import { useState, useEffect, useCallback, useRef, useMemo, memo, type ReactNode } from "react";
import { useMediaDetailPanel } from "@/hooks/use-media-detail-panel";
import { groupOfRow, toDetailPanelMediaType } from "@/lib/media/detail-panel-item";
import { MediaDetailSidePanel } from "@/components/media-detail-side-panel";
import { Button } from "@/components/ui/button";
import { ColorChip } from "@/components/color-chip";
import { ServerChips } from "@/components/server-chips";
import { ServerTypeChip } from "@/components/server-type-chip";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { Separator } from "@/components/ui/separator";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Play,
  Save,
  Plus,
  Trash2,
  ChevronDown,
  Search,
  Copy,
  LayoutGrid,
  TableProperties,
  Columns3,
  Calendar,
  Clock,
  HardDrive,
  Layers,
  AlertTriangle,
  ArrowRightLeft,
  Check,
  History,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { QueryBuilder, queryBuilderConfig } from "@/components/query-builder";
import { countAllRules } from "@/components/builder/tree-utils";
import { validateConditionGroups } from "@/components/builder/condition-rules";
import { BuilderWithPseudocode } from "@/components/builder/builder-with-pseudocode";
import { IntegrationUnreachableBanner } from "@/components/integration-unreachable-banner";
import { useIntegrationsHealth, deriveIntegrationsStatus, arrTypeForMediaType, type ArrType } from "@/hooks/use-integrations-health";
import { hasArrRules, hasSeerrRules, type QueryGroup, type QueryDefinition } from "@/lib/query/types";
import type { MediaItemWithRelations } from "@/lib/types";
import { DataTable, type DataTableColumn } from "@/components/data-table";
import { MediaCard } from "@/components/media-card";
import { MediaHoverPopover, hoverDataFromListItem } from "@/components/media-hover-popover";
import { MetadataLine, MetadataItem } from "@/components/metadata-line";
import { CardSizeControl } from "@/components/card-size-control";
import { useCardSize } from "@/hooks/use-card-size";
import { useLocalStorage } from "@/hooks/use-local-storage";
import { useStoredSet } from "@/hooks/use-stored-set";
import { useLibraryTypes } from "@/hooks/use-library-types";
import { useVirtualPosterGrid, POSTER_ASPECT } from "@/hooks/use-virtual-poster-grid";
import { LIBRARY_CARD_CONTENT_HEIGHT } from "@/hooks/use-library-grid";
import { VirtualCardGrid, type GridCardContext } from "@/components/virtual-card-grid";
import { PageHeader } from "@/components/page-header";
import { LoadingButton } from "@/components/loading-button";
import {
  audioProfileChipLabel,
  dynamicRangeChipLabel,
  qualityChips,
  qualitySegments,
  resolutionChipLabel,
} from "@/lib/media/quality-chips";
import { QualityChip } from "@/components/quality-chips";
import { useChipColors } from "@/components/chip-color-provider";
import { useServers } from "@/hooks/use-servers";
import { formatFileSize, formatDuration, formatBytesNum } from "@/lib/format";
import { formatEpisodeTitle, formatMediaItemTitle } from "@/lib/media/display-title";
import { generateId } from "@/lib/utils";
import { takeQueryHandoff } from "@/lib/dashboard/breakdown-query";
import { MEDIA_TYPE_BADGE_COLORS, mediaTypeLabel } from "@/lib/theme/media-type-colors";
import { EmptyState } from "@/components/empty-state";
import { ConvertQueryToRuleDialog } from "@/components/convert-query-to-rule-dialog";
import { QueryProgress, useStreamProgress } from "@/components/query-progress";
import {
  addActionResult,
  emptyActionResult,
  hasActionResultDetails,
  summarizeActionResult,
  toastActionResult,
  useActionResultDialog,
  type ActionResultReport,
} from "@/components/action-result-dialog";
import type { ActionRunDetails } from "@/lib/lifecycle/action-report";
import { consumeProgressStream } from "@/lib/progress/client";
import type { ProgressUpdate } from "@/lib/progress/types";
import { buildActionBatches, actionMediaType, countActionUnits, oversizedActionGroup } from "@/lib/query/batch";
import { MAX_QUERY_ACTION_ITEMS } from "@/lib/query/constants";
import { readResponseError } from "@/lib/api/error-message";
import { actionCanScopeToEpisodes, actionHonorsMemberIds } from "@/lib/lifecycle/action-types";
import { QueryActionBar, type ArrFamily, type ArrFamilyMeta, type QueryActionConfig } from "@/components/query-action-bar";
import { toast } from "sonner";
import {
  QUERY_COLUMN_FIELD_DEFS,
  columnHeader,
  columnSectionLabel,
  columnSortValue,
  criterionColumnId,
  formatColumnValue,
} from "@/lib/query/column-fields";
import { useQueryColumnValues, type ColumnValueScope } from "@/hooks/use-query-column-values";

interface SavedQuery {
  id: string;
  name: string;
  query: QueryDefinition;
  createdAt: string;
  updatedAt: string;
}

interface QueryResultItem {
  id: string;
  title: string;
  parentTitle: string | null;
  seriesKey: string | null;
  year: number | null;
  type: string;
  seasonNumber: number | null;
  episodeNumber: number | null;
  summary: string | null;
  contentRating: string | null;
  rating: number | null;
  ratingImage: string | null;
  audienceRating: number | null;
  audienceRatingImage: string | null;
  imdbRating?: number | null;
  tmdbRating?: number | null;
  rtCriticRating?: number | null;
  rtAudienceRating?: number | null;
  resolution: string | null;
  dynamicRange: string | null;
  videoCodec: string | null;
  audioCodec: string | null;
  audioChannels?: number | null;
  audioProfile: string | null;
  container: string | null;
  fileSize: string | null;
  duration: number | null;
  genres: string[] | null;
  studio: string | null;
  playCount: number;
  lastPlayedAt: string | null;
  addedAt: string | null;
  matchedEpisodes?: number;
  seasonCount?: number;
  library: {
    title: string;
    mediaServer: { id: string; name: string; type: string };
  } | null;
  servers?: Array<{ serverId: string; serverName: string; serverType: string }>;
}

interface IntegrationInstanceRow {
  id: string;
  name: string;
  enabled?: boolean;
}

/** `GET /api/integrations/instances`: each type's instances, as its own route lists them. */
interface IntegrationInstances {
  radarr?: IntegrationInstanceRow[];
  sonarr?: IntegrationInstanceRow[];
  lidarr?: IntegrationInstanceRow[];
  seerr?: IntegrationInstanceRow[];
  /** With `?withMetadata=1`: every requester name across the enabled Seerr instances. */
  seerrUsers?: string[];
}

function listedInstances(rows: IntegrationInstanceRow[] | undefined) {
  return (rows ?? []).map((i) => ({ id: i.id, name: i.name, enabled: i.enabled !== false }));
}

function enabledSeerr(data: IntegrationInstances) {
  return (data.seerr ?? []).filter((i) => i.enabled !== false);
}

const FALLBACK_ICONS: Record<string, "movie" | "series" | "music"> = {
  MOVIE: "movie",
  SERIES: "series",
  MUSIC: "music",
};

/**
 * How a result is named. A grouped series row already carries its show as its
 * title; a single episode ("Include individual episodes") is its show and
 * SxxExx, never its own title, which names no show.
 */
function resultTitle(item: QueryResultItem): string {
  return item.matchedEpisodes != null ? item.title : formatMediaItemTitle(item);
}

function makeDefaultGroup(): QueryGroup {
  return {
    id: generateId(),
    condition: "AND",
    rules: [
      {
        id: generateId(),
        field: "title",
        operator: "contains",
        value: "",
        condition: "OR",
      },
    ],
    groups: [],
  };
}

// ── In-progress query draft ─────────────────────────────────────
// Auto-persisted to sessionStorage so an unsaved query survives accidentally
// navigating away and coming back (tab-scoped, cleared when the tab closes).
// Distinct from "Saved queries", which are persisted to the database.
const QUERY_DRAFT_KEY = "query-builder-draft";

/**
 * Auto-saved, in-progress query. Wraps the same `QueryDefinition` the engine
 * runs (so there is no parallel field list to keep in sync) plus the id of the
 * saved query being edited, if any.
 */
interface QueryDraft {
  definition: QueryDefinition;
  activeQueryId: string | null;
  /**
   * The draft is a dashboard search as it was opened, untouched: replacing it
   * with the next dashboard search loses nothing, so nothing is offered back.
   */
  fromDashboard?: boolean;
}

/** What makes two definitions the same query, for comparing a draft with the search it was opened as. */
function definitionKey(def: QueryDefinition): string {
  return JSON.stringify([
    def.mediaTypes ?? [],
    def.serverIds ?? [],
    def.groups,
    def.sortBy,
    def.sortOrder,
    Boolean(def.includeEpisodes),
    def.arrServerIds ?? {},
  ]);
}

/** A pristine query definition — the empty/default builder state. */
function makeEmptyDefinition(): QueryDefinition {
  return {
    mediaTypes: [],
    serverIds: [],
    groups: [makeDefaultGroup()],
    sortBy: "title",
    sortOrder: "asc",
    includeEpisodes: false,
  };
}

/** True if any rule anywhere in the tree has a non-empty value. */
function anyRuleConfigured(groups: QueryGroup[]): boolean {
  return groups.some(
    (g) =>
      g.rules.some((r) => String(r.value ?? "").trim() !== "") ||
      anyRuleConfigured(g.groups ?? []),
  );
}

/**
 * Whether a draft holds anything worth restoring. A pristine builder (no media
 * types, default scope, and the single empty starter rule) is treated as empty
 * so we neither persist nor advertise a restore for it. The sort is left out:
 * clicking a column header is not building a query.
 */
function queryHasContent(def: QueryDefinition, activeQueryId: string | null): boolean {
  return (
    (def.mediaTypes?.length ?? 0) > 0 ||
    (def.serverIds?.length ?? 0) > 0 ||
    Boolean(def.includeEpisodes) ||
    Object.values(def.arrServerIds ?? {}).some(Boolean) ||
    Boolean(activeQueryId) ||
    anyRuleConfigured(def.groups)
  );
}

/** Aligned label + control row used inside the Query Scope card. */
function ScopeRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5 sm:flex-row sm:items-start sm:gap-4">
      <span className="pt-1.5 text-sm font-medium text-muted-foreground sm:w-24 sm:shrink-0">
        {label}
      </span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

// Plural labels for the media-type scope pills — distinct from the shared
// singular MEDIA_TYPE_LABELS used by the type chips (which read "Movie").
const MEDIA_TYPE_PLURAL_LABELS: Record<"MOVIE" | "SERIES" | "MUSIC", string> = {
  MOVIE: "Movies",
  SERIES: "Series",
  MUSIC: "Music",
};

// ── Column definitions ──────────────────────────────────────────

interface QueryColumn extends DataTableColumn<QueryResultItem> {
  group: string;
  defaultVisible: boolean;
}

const COLUMN_GROUPS: Record<string, string> = {
  core: "Core",
  video: "Video",
  audio: "Audio",
  file: "File",
  playback: "Playback",
};

/**
 * The visible columns, stored as a list; none stored (or an empty list) means
 * the defaults. Read through `useStoredSet`: the page wrote it with a bare
 * `localStorage.setItem`, which throws in a private window.
 */
const VISIBLE_KEY = "query-visible-columns";

/** Columns pinned to the table's left edge until the user changes them. */
const QUERY_TABLE_PINNING = {
  storageKey: "query-pinned-columns",
  defaultPinned: ["type", "title", "year"],
};

/** The artwork a result shows: a show's or an episode's series poster, else its own. */
function resultImageUrl(item: QueryResultItem): string {
  return `/api/media/${item.id}/image${item.type === "SERIES" || item.parentTitle ? "?type=parent" : ""}`;
}

/**
 * A result's popover: a grouped row (a show, an artist) passes its counts —
 * tracks for an artist, never "episodes" — and an individual one its file.
 */
function resultHoverData(item: QueryResultItem) {
  return hoverDataFromListItem(item, { title: resultTitle(item) });
}

function queryResultTableHover(item: QueryResultItem) {
  return <MediaHoverPopover imageUrl={resultImageUrl(item)} data={resultHoverData(item)} />;
}

const resultKey = (item: QueryResultItem) => item.id;

interface QueryResultCardProps {
  item: QueryResultItem;
  selected: boolean;
  priority: boolean;
  showServers: boolean;
  getHex: ReturnType<typeof useChipColors>["getHex"];
  onToggle: (id: string) => void;
  onOpen: (item: QueryResultItem) => void;
}

/**
 * One result in the card grid, with its selection checkbox. Memoised on the
 * row and its selected state: the grid's `renderItem` changes with every
 * selection, and only the card whose checkbox moved re-renders for it.
 */
const QueryResultCard = memo(function QueryResultCard({
  item,
  selected,
  priority,
  showServers,
  getHex,
  onToggle,
  onOpen,
}: QueryResultCardProps) {
  return (
    <div
      className={cn(
        "relative rounded-lg",
        selected && "ring-2 ring-primary ring-offset-2 ring-offset-background",
      )}
    >
      <div
        className="absolute left-2 top-2 z-10 flex rounded bg-background/80 p-0.5 backdrop-blur"
        onClick={(e) => { e.stopPropagation(); onToggle(item.id); }}
      >
        <Checkbox
          checked={selected}
          onClick={(e) => e.stopPropagation()}
          onCheckedChange={() => onToggle(item.id)}
          aria-label={`Select ${resultTitle(item)}`}
        />
      </div>
      <MediaCard
        priority={priority}
        imageUrl={resultImageUrl(item)}
        title={resultTitle(item)}
        fallbackIcon={FALLBACK_ICONS[item.type] ?? "movie"}
        onClick={() => onOpen(item)}
        servers={showServers ? item.servers : undefined}
        metadata={
          <MetadataLine stacked>
            {item.type !== "SERIES" && item.year && <MetadataItem icon={<Calendar />}>{item.year}</MetadataItem>}
            {item.matchedEpisodes != null && (
              <MetadataItem icon={<Layers />}>
                {item.seasonCount}S / {item.matchedEpisodes}E
              </MetadataItem>
            )}
            {item.matchedEpisodes == null && formatDuration(item.duration) && (
              <MetadataItem icon={<Clock />}>{formatDuration(item.duration)}</MetadataItem>
            )}
            {formatFileSize(item.fileSize) && <MetadataItem icon={<HardDrive />}>{formatFileSize(item.fileSize)}</MetadataItem>}
          </MetadataLine>
        }
        badges={
          <ColorChip className={MEDIA_TYPE_BADGE_COLORS[item.type] ?? ""}>
            {mediaTypeLabel(item.type)}
          </ColorChip>
        }
        qualityBar={qualitySegments(qualityChips(item, item.type === "MUSIC" ? "music" : "video"), getHex)}
        hoverContent={<MediaHoverPopover data={resultHoverData(item)} />}
      />
    </div>
  );
});

// ── Component ───────────────────────────────────────────────────

export default function QueryPage() {
  const { servers } = useServers();
  // Disabled servers are never queried (the engine scopes to enabled ones), so
  // offering them in the picker would only ever return nothing.
  const queryServers = useMemo(() => servers.filter((s) => s.enabled), [servers]);
  const { getHex } = useChipColors();
  const detailPanel = useMediaDetailPanel();

  // Result selection (for triggering ad-hoc lifecycle actions)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [executingAction, setExecutingAction] = useState(false);
  // Live progress for the in-flight action (mirrors the query progress bar).
  const { state: actionProgress, handleUpdate: onActionProgress, reset: resetActionProgress } = useStreamProgress();
  // Each failed item and each episode or track left alone, opened from the
  // completion toast.
  const { showDetails: showActionResult, dialog: actionResultDialog } = useActionResultDialog();
  const [arrMeta, setArrMeta] = useState<Record<ArrFamily, ArrFamilyMeta>>({
    radarr: { qualityProfiles: [], tags: [] },
    sonarr: { qualityProfiles: [], tags: [] },
    lidarr: { qualityProfiles: [], tags: [] },
  });

  // Query state
  const [mediaTypes, setMediaTypes] = useState<string[]>([]);
  const [selectedServerIds, setSelectedServerIds] = useState<string[]>([]);
  const serverSelectionLabel = useMemo(() => {
    if (selectedServerIds.length === 0) return "All servers";
    const names = selectedServerIds
      .map((id) => servers.find((s) => s.id === id)?.name)
      .filter((n): n is string => !!n);
    if (names.length === 0) return "Unavailable server";
    if (selectedServerIds.length === 1) return names[0];
    return `${selectedServerIds.length} servers`;
  }, [selectedServerIds, servers]);
  const [groups, setGroups] = useState<QueryGroup[]>([makeDefaultGroup()]);
  const [sortBy, setSortBy] = useState("title");
  const [sortOrder, setSortOrder] = useState<"asc" | "desc">("asc");
  const [includeEpisodes, setIncludeEpisodes] = useState(false);
  const [arrServerIds, setArrServerIds] = useState<{ radarr?: string; sonarr?: string; lidarr?: string }>({});
  // Media types with an enabled library, from the tab's store (the shell's
  // copy first, kept current by events) rather than a request of this page's
  // own; null until known (then every type counts).
  const libraryTypesData = useLibraryTypes();
  const libraryTypes = useMemo(
    () => (libraryTypesData ? new Set<string>(libraryTypesData.types) : null),
    [libraryTypesData],
  );

  // Arr instances
  const [arrInstances, setArrInstances] = useState<{
    radarr: Array<{ id: string; name: string; enabled: boolean }>;
    sonarr: Array<{ id: string; name: string; enabled: boolean }>;
    lidarr: Array<{ id: string; name: string; enabled: boolean }>;
  }>({ radarr: [], sonarr: [], lidarr: [] });

  // Seerr integration status
  const [seerrConnected, setSeerrConnected] = useState(false);
  // Every enabled instance — the query engine merges them all, like lifecycle rules.
  const [seerrInstanceIds, setSeerrInstanceIds] = useState<readonly string[]>([]);

  // Integration reachability (configured but currently online?)
  const { health: integrationsHealth } = useIntegrationsHealth();
  const relevantArrTypes = useMemo<readonly ArrType[]>(() => {
    if (mediaTypes.length === 0) return ["sonarr", "radarr", "lidarr"];
    return mediaTypes.map((t) => arrTypeForMediaType(t as "MOVIE" | "SERIES" | "MUSIC"));
  }, [mediaTypes]);
  // Only check the specific Arr server IDs the query references.
  const arrInstanceIds = useMemo<readonly string[]>(
    () => [arrServerIds.radarr, arrServerIds.sonarr, arrServerIds.lidarr].filter(
      (id): id is string => Boolean(id),
    ),
    [arrServerIds.radarr, arrServerIds.sonarr, arrServerIds.lidarr],
  );
  const integrationsStatus = useMemo(
    () => deriveIntegrationsStatus(integrationsHealth, {
      relevantArrTypes,
      arrInstanceIds,
      seerrInstanceIds,
    }),
    [integrationsHealth, relevantArrTypes, arrInstanceIds, seerrInstanceIds],
  );

  // Results state
  const [results, setResults] = useState<QueryResultItem[]>([]);
  // Server and Arr scope of the run that produced `results` — what the
  // criterion columns are computed against.
  const [runScope, setRunScope] = useState<ColumnValueScope | null>(null);
  const [columnSearch, setColumnSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [hasRun, setHasRun] = useState(false);
  const { state: queryProgress, handleUpdate: onQueryProgress, reset: resetQueryProgress } = useStreamProgress();

  // View state, read from this browser's storage without an effect (the cards
  // painted first, then switched) and without throwing in a private window.
  const [storedViewMode, setViewMode] = useLocalStorage<"table" | "cards">("query-view-mode", "table");
  const viewMode: "table" | "cards" = storedViewMode === "cards" ? "cards" : "table";
  const { size, setSize, columns: cardColumns } = useCardSize();

  // Column visibility
  const [visibleCols, visibleColActions] = useStoredSet(VISIBLE_KEY);

  // Saved queries
  const [savedQueries, setSavedQueries] = useState<SavedQuery[]>([]);
  const [activeQueryId, setActiveQueryId] = useState<string | null>(null);
  const [saveName, setSaveName] = useState("");
  const [savePopoverOpen, setSavePopoverOpen] = useState(false);

  // In-progress query draft restored from a previous visit (see QUERY_DRAFT_KEY).
  const [draftRestored, setDraftRestored] = useState(false);
  const draftReadyRef = useRef(false);
  const runHandoffRef = useRef(false);
  // The dashboard search last opened here, to tell it, unedited, from a query the user built.
  const handoffKeyRef = useRef<string | null>(null);

  // Convert-to-lifecycle-rule dialog
  const [convertDialogOpen, setConvertDialogOpen] = useState(false);

  // Distinct values for dropdowns
  const [distinctValues, setDistinctValues] = useState<Record<string, string[]>>({});

  // Load saved queries, distinct values, and Arr instances on mount
  const loadedRef = useRef(false);
  useEffect(() => {
    if (loadedRef.current) return;
    loadedRef.current = true;

    fetch("/api/saved-queries")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.queries) setSavedQueries(data.queries);
      })
      .catch(() => {});

    fetch("/api/query/distinct-values")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        // Merge rather than replace: Seerr requester names and Arr metadata are
        // fetched and merged separately. A bare setDistinctValues(data) would
        // clobber seerrRequestedBy when this fetch resolves after the Seerr
        // metadata fetch, dropping the enumerated dropdown back to a text input.
        if (data) setDistinctValues((prev) => ({ ...prev, ...data }));
      })
      .catch(() => {});

    // Every integration's instances in one request (it was one per type), and
    // the Seerr requester names beside them (`withMetadata`, which replaced
    // the per-instance metadata chain that waited for the Seerr list). Two
    // requests, side by side, so a slow or unreachable Seerr instance never
    // holds back the Arr pickers or the connection warnings.
    fetch("/api/integrations/instances")
      .then((r) => (r.ok ? r.json() : null))
      .then((data: IntegrationInstances | null) => {
        if (!data) return;
        // A disabled instance answers no criteria (the engine leaves its media
        // type out), so it is listed but marked and never counted as selected.
        setArrInstances({
          radarr: listedInstances(data.radarr),
          sonarr: listedInstances(data.sonarr),
          lidarr: listedInstances(data.lidarr),
        });
        // Only enabled instances answer Seerr criteria (the engine merges every
        // enabled one); treating a disabled one as connected hid the
        // "can't be evaluated" warning.
        const seerr = enabledSeerr(data);
        setSeerrConnected(seerr.length > 0);
        setSeerrInstanceIds(seerr.map((i) => i.id));
      })
      .catch(() => {});

    fetch("/api/integrations/instances?withMetadata=1")
      .then((r) => (r.ok ? r.json() : null))
      .then((data: IntegrationInstances | null) => {
        // Set only when an enabled instance exists, as before: with none the
        // field stays a free-text input rather than an empty dropdown.
        if (!data || enabledSeerr(data).length === 0) return;
        const users = Array.isArray(data.seerrUsers) ? data.seerrUsers : [];
        setDistinctValues((prev) => ({ ...prev, seerrRequestedBy: users }));
      })
      .catch(() => {});
  }, []);

  // Fetch Arr metadata when selected Arr servers change (for dropdown distinct
  // values AND the action bar's per-family quality profiles + tags). An answer
  // for a selection already changed again is dropped: it would show the
  // previous instance's profiles and tags under the new one.
  useEffect(() => {
    let cancelled = false;
    const fetchArrMetadata = async () => {
      const meta: Record<ArrFamily, ArrFamilyMeta> = {
        radarr: { qualityProfiles: [], tags: [] },
        sonarr: { qualityProfiles: [], tags: [] },
        lidarr: { qualityProfiles: [], tags: [] },
      };
      const newArrLanguages: string[] = [];
      const newArrStatuses: string[] = [];
      const newArrSeriesTypes: string[] = [];
      const newArrQualityNames: string[] = [];

      const fetchFamily = async (family: ArrFamily, id: string) => {
        try {
          const r = await fetch(`/api/integrations/${family}/${id}/metadata`);
          if (!r.ok) return;
          const data = await r.json();
          meta[family] = {
            qualityProfiles: (data?.qualityProfiles ?? []).map((p: { id: number; name: string }) => ({ id: p.id, name: p.name })),
            tags: (data?.tags ?? []).map((t: { label: string }) => t.label),
          };
          // The metadata route only includes the keys relevant to its Arr type
          // (Sonarr: statuses/seriesTypes; Radarr: qualityNames), so each push is
          // a no-op when the key is absent.
          if (data?.languages) newArrLanguages.push(...data.languages);
          if (data?.statuses) newArrStatuses.push(...data.statuses);
          if (data?.seriesTypes) newArrSeriesTypes.push(...data.seriesTypes);
          if (data?.qualityNames) newArrQualityNames.push(...data.qualityNames);
        } catch { /* ignore */ }
      };

      const promises: Promise<void>[] = [];
      if (arrServerIds.radarr) promises.push(fetchFamily("radarr", arrServerIds.radarr));
      if (arrServerIds.sonarr) promises.push(fetchFamily("sonarr", arrServerIds.sonarr));
      if (arrServerIds.lidarr) promises.push(fetchFamily("lidarr", arrServerIds.lidarr));
      await Promise.all(promises);
      if (cancelled) return;

      setArrMeta(meta);

      const uniqueSorted = (vals: string[]) =>
        [...new Set(vals)].sort((a, b) => a.localeCompare(b));


      // Deduplicate and sort for the query builder dropdowns
      const allTags = [meta.radarr, meta.sonarr, meta.lidarr].flatMap((m) => m.tags);
      const allProfiles = [meta.radarr, meta.sonarr, meta.lidarr].flatMap((m) => m.qualityProfiles.map((p) => p.name));
      setDistinctValues((prev) => ({
        ...prev,
        arrTag: uniqueSorted(allTags),
        arrQualityProfile: uniqueSorted(allProfiles),
        arrOriginalLanguage: uniqueSorted(newArrLanguages),
        arrStatus: uniqueSorted(newArrStatuses),
        arrSeriesType: uniqueSorted(newArrSeriesTypes),
        arrQualityName: uniqueSorted(newArrQualityNames),
      }));
    };

    if (arrServerIds.radarr || arrServerIds.sonarr || arrServerIds.lidarr) {
      void fetchArrMetadata();
    } else {
      // Deferred out of the effect body, like the fetch's own updates.
      queueMicrotask(() => {
        if (cancelled) return;
        setArrMeta({
          radarr: { qualityProfiles: [], tags: [] },
          sonarr: { qualityProfiles: [], tags: [] },
          lidarr: { qualityProfiles: [], tags: [] },
        });
        setDistinctValues((prev) => ({
          ...prev,
          arrTag: [],
          arrQualityProfile: [],
          arrOriginalLanguage: [],
          arrStatus: [],
          arrSeriesType: [],
          arrQualityName: [],
        }));
      });
    }
    return () => {
      cancelled = true;
    };
  }, [arrServerIds]);

  // ── All column definitions (with chip styles) ──

  const baseColumns: QueryColumn[] = useMemo(() => [
    {
      id: "type",
      header: "Type",
      defaultWidth: 80,
      group: "core",
      defaultVisible: true,
      accessor: (item) => (
        <ColorChip className={MEDIA_TYPE_BADGE_COLORS[item.type] ?? ""}>
          {mediaTypeLabel(item.type)}
        </ColorChip>
      ),
      sortValue: (item) => item.type,
    },
    {
      id: "title",
      header: "Title",
      defaultWidth: 300,
      group: "core",
      defaultVisible: true,
      accessor: (item) => (
        <div className="flex flex-col">
          <span className="truncate">{item.title}</span>
          {item.matchedEpisodes != null ? (
            <span className="text-xs text-muted-foreground truncate">
              {item.seasonCount} season{item.seasonCount !== 1 ? "s" : ""}, {item.matchedEpisodes} episode{item.matchedEpisodes !== 1 ? "s" : ""} matched
            </span>
          ) : item.parentTitle ? (
            <span className="text-xs text-muted-foreground truncate">
              {formatEpisodeTitle({ ...item, title: null })}
            </span>
          ) : null}
        </div>
      ),
      sortValue: (item) => item.title.toLowerCase(),
    },
    {
      id: "year",
      header: "Year",
      defaultWidth: 60,
      group: "core",
      defaultVisible: true,
      className: "text-muted-foreground",
      accessor: (item) => item.year ?? "-",
      sortValue: (item) => item.year,
    },
    {
      id: "resolution",
      header: "Resolution",
      defaultWidth: 90,
      group: "video",
      defaultVisible: true,
      accessor: (item) => {
        if (item.matchedEpisodes != null) return "-";
        const label = resolutionChipLabel(item.resolution);
        return label ? <QualityChip chip={{ category: "resolution", label }} /> : "-";
      },
      sortValue: (item) => item.resolution,
    },
    {
      id: "videoCodec",
      header: "Video Codec",
      defaultWidth: 90,
      group: "video",
      defaultVisible: true,
      className: "text-muted-foreground",
      accessor: (item) => item.matchedEpisodes != null ? "-" : (item.videoCodec ?? "-"),
      sortValue: (item) => item.videoCodec,
    },
    {
      id: "dynamicRange",
      header: "Dynamic Range",
      defaultWidth: 110,
      group: "video",
      defaultVisible: true,
      accessor: (item) => {
        if (item.matchedEpisodes != null) return "-";
        const label = dynamicRangeChipLabel(item.dynamicRange);
        return label ? <QualityChip chip={{ category: "dynamicRange", label }} /> : "-";
      },
      sortValue: (item) => item.dynamicRange,
    },
    {
      id: "audioCodec",
      header: "Audio Codec",
      defaultWidth: 110,
      group: "audio",
      defaultVisible: true,
      accessor: (item) => {
        if (item.matchedEpisodes != null) return "-";
        const chip = qualityChips(item, "music", { channels: true })[0];
        return chip ? <QualityChip chip={chip} /> : "-";
      },
      sortValue: (item) => item.audioCodec,
    },
    {
      id: "audioProfile",
      header: "Audio Profile",
      defaultWidth: 110,
      group: "audio",
      defaultVisible: false,
      accessor: (item) => {
        if (item.matchedEpisodes != null) return "-";
        const label = audioProfileChipLabel(item.audioProfile);
        return label ? <QualityChip chip={{ category: "audioProfile", label }} /> : "-";
      },
      sortValue: (item) => item.audioProfile as string | null,
    },
    {
      id: "container",
      header: "Container",
      defaultWidth: 70,
      group: "file",
      defaultVisible: false,
      className: "text-muted-foreground",
      accessor: (item) => item.matchedEpisodes != null ? "-" : (item.container ?? "-"),
      sortValue: (item) => item.container,
    },
    {
      id: "fileSize",
      header: "Size",
      defaultWidth: 90,
      group: "file",
      defaultVisible: true,
      className: "text-right text-muted-foreground",
      headerClassName: "text-right",
      accessor: (item) => formatFileSize(item.fileSize),
      sortValue: (item) => (item.fileSize ? Number(item.fileSize) : null),
    },
    {
      id: "duration",
      header: "Duration",
      defaultWidth: 80,
      group: "file",
      defaultVisible: true,
      className: "text-right text-muted-foreground",
      headerClassName: "text-right",
      accessor: (item) => item.matchedEpisodes != null ? "-" : formatDuration(item.duration),
      sortValue: (item) => item.duration,
    },
    {
      id: "playCount",
      header: "Plays",
      defaultWidth: 55,
      group: "playback",
      defaultVisible: true,
      className: "text-right text-muted-foreground",
      headerClassName: "text-right",
      accessor: (item) => item.playCount,
      sortValue: (item) => item.playCount,
    },
    {
      id: "server",
      header: "Server",
      defaultWidth: 100,
      group: "core",
      defaultVisible: true,
      accessor: (item) => {
        const servers = item.servers ?? (item.library?.mediaServer ? [{ serverId: item.library.mediaServer.id, serverName: item.library.mediaServer.name, serverType: item.library.mediaServer.type }] : []);
        return servers.length > 0 ? <ServerChips servers={servers} /> : "-";
      },
      sortValue: (item) => item.servers?.[0]?.serverName ?? item.library?.mediaServer?.name ?? null,
    },
  ], []);

  // Criterion columns: every field a query can filter on (beyond the fixed
  // columns above) can be shown, its values loaded on demand for the rows on
  // screen. Arr and Seerr columns are offered only where such an instance exists.
  const columnFieldDefs = useMemo(() => {
    const arrAvailable = arrInstances.radarr.length > 0 || arrInstances.sonarr.length > 0 || arrInstances.lidarr.length > 0;
    return QUERY_COLUMN_FIELD_DEFS.filter((f) => (!f.requiresArr || arrAvailable) && (!f.requiresSeerr || seerrConnected));
  }, [arrInstances, seerrConnected]);

  const visibleCriterionFields = useMemo(
    () => columnFieldDefs.map((f) => f.value).filter((f) => visibleCols.has(criterionColumnId(f))),
    [columnFieldDefs, visibleCols],
  );
  // Only the table shows these columns, so the card view loads none of them
  // (an Arr or Seerr column reads every instance); switching back loads them.
  const {
    values: columnValues,
    isPending: isColumnPending,
    warnings: columnWarnings,
  } = useQueryColumnValues(
    results,
    visibleCriterionFields,
    viewMode === "table" && hasRun && !loading ? runScope : null,
  );

  const criterionColumns: QueryColumn[] = useMemo(() => columnFieldDefs.map((def) => {
    const numeric = def.type === "number";
    return {
      id: criterionColumnId(def.value),
      header: columnHeader(def),
      defaultWidth: def.type === "text" ? 140 : 110,
      group: `section:${def.section}`,
      defaultVisible: false,
      className: cn("text-muted-foreground", numeric && "text-right"),
      headerClassName: numeric ? "text-right" : undefined,
      accessor: (item: QueryResultItem) => {
        const value = columnValues[item.id]?.[def.value];
        if (value === undefined && isColumnPending(def.value)) {
          return <span className="opacity-50">…</span>;
        }
        const text = formatColumnValue(def, value);
        return <span className="truncate" title={text}>{text}</span>;
      },
      sortValue: (item: QueryResultItem) => columnSortValue(def, columnValues[item.id]?.[def.value]),
    };
  }), [columnFieldDefs, columnValues, isColumnPending]);

  const allColumns = useMemo(() => [...baseColumns, ...criterionColumns], [baseColumns, criterionColumns]);


  const columnGroups = useMemo(() => {
    const groups: Array<[string, string]> = Object.entries(COLUMN_GROUPS);
    const sections = [...new Set(columnFieldDefs.map((f) => f.section))];
    for (const section of sections) groups.push([`section:${section}`, columnSectionLabel(section)]);
    return groups;
  }, [columnFieldDefs]);

  // Resolve which columns are visible
  const activeColumns = useMemo(() => {
    if (visibleCols.size === 0) {
      return allColumns.filter((c) => c.defaultVisible);
    }
    return allColumns.filter((c) => visibleCols.has(c.id));
  }, [allColumns, visibleCols]);

  const toggleColumn = useCallback((colId: string) => {
    // Don't allow hiding title
    if (colId === "title" && (visibleCols.size === 0 || visibleCols.has("title"))) return;
    const next = new Set(visibleCols.size === 0
      ? allColumns.filter((c) => c.defaultVisible).map((c) => c.id)
      : visibleCols,
    );
    if (next.has(colId)) next.delete(colId);
    else next.add(colId);
    visibleColActions.replace(next);
  }, [allColumns, visibleCols, visibleColActions]);

  const effectiveVisible = useMemo(() => {
    if (visibleCols.size === 0) {
      return new Set(allColumns.filter((c) => c.defaultVisible).map((c) => c.id));
    }
    return visibleCols;
  }, [allColumns, visibleCols]);

  // The table's sort is the query's own `sortBy`/`sortOrder`, so a saved query
  // reopens sorted the way it was saved, and the card view shows the same order.
  // Sorted here with the column's own sort value (DataTable is controlled).
  const sortedResults = useMemo(() => {
    // A criterion column sorts only while shown: its values load only then.
    const getValue = allColumns.find((c) => c.id === sortBy && effectiveVisible.has(c.id))?.sortValue;
    if (!getValue) return results;
    return [...results].sort((a, b) => {
      const aVal = getValue(a);
      const bVal = getValue(b);
      if (aVal == null && bVal == null) return 0;
      if (aVal == null) return 1;
      if (bVal == null) return -1;
      const cmp = typeof aVal === "number" && typeof bVal === "number"
        ? aVal - bVal
        : String(aVal).localeCompare(String(bVal), undefined, { numeric: true });
      return sortOrder === "asc" ? cmp : -cmp;
    });
  }, [results, allColumns, effectiveVisible, sortBy, sortOrder]);

  const isValid = useMemo(() => {
    return groups.length > 0 && validateConditionGroups(groups);
  }, [groups]);

  const ruleCount = useMemo(() => countAllRules(groups), [groups]);

  const hasAnyArrServer = !!(arrServerIds.radarr || arrServerIds.sonarr || arrServerIds.lidarr);
  const hasAnyArrInstanceAvailable = arrInstances.radarr.length > 0 || arrInstances.sonarr.length > 0 || arrInstances.lidarr.length > 0;
  // Media types in scope whose Arr criteria nothing can answer: no Arr server
  // selected for the type, or a disabled one. The engine leaves those types
  // out of the results (resolveQueryArrScope); name them here before a run.
  const unevaluableArrTypes = useMemo(() => {
    if (!hasArrRules(groups)) return [] as string[];
    const inScope = mediaTypes.length === 0 ? ["MOVIE", "SERIES", "MUSIC"] : mediaTypes;
    const family = { MOVIE: "radarr", SERIES: "sonarr", MUSIC: "lidarr" } as const;
    const label = { MOVIE: "Movies", SERIES: "Series", MUSIC: "Music" } as const;
    return inScope
      .filter((t): t is keyof typeof family => t in family)
      .filter((t) => !libraryTypes || libraryTypes.has(t))
      .filter((t) => {
        const id = arrServerIds[family[t]];
        return !id || !arrInstances[family[t]].some((i) => i.id === id && i.enabled);
      })
      .map((t) => label[t]);
  }, [groups, mediaTypes, arrServerIds, arrInstances, libraryTypes]);
  const orphanArrRules = unevaluableArrTypes.length > 0;
  const orphanSeerrRules = useMemo(() => hasSeerrRules(groups) && !seerrConnected, [groups, seerrConnected]);
  const seerrWithMusic = useMemo(
    () => hasSeerrRules(groups) && seerrConnected && (mediaTypes.length === 0 || mediaTypes.includes("MUSIC")),
    [groups, seerrConnected, mediaTypes],
  );

  const buildDefinition = useCallback((): QueryDefinition => {
    const cleanedArrServerIds = Object.fromEntries(
      Object.entries(arrServerIds).filter(([, v]) => v),
    );
    return {
      mediaTypes: mediaTypes as QueryDefinition["mediaTypes"],
      serverIds: selectedServerIds,
      groups,
      sortBy,
      sortOrder,
      includeEpisodes,
      ...(Object.keys(cleanedArrServerIds).length > 0 && { arrServerIds: cleanedArrServerIds }),
    };
  }, [mediaTypes, selectedServerIds, groups, sortBy, sortOrder, includeEpisodes, arrServerIds]);

  // Inverse of buildDefinition: load a QueryDefinition into the builder. Shared
  // by saved-query loads, draft restore, and New, so the field list lives once.
  const applyQueryDefinition = useCallback((def: QueryDefinition) => {
    setMediaTypes(def.mediaTypes ?? []);
    setSelectedServerIds(def.serverIds ?? []);
    setGroups(def.groups ?? [makeDefaultGroup()]);
    setSortBy(def.sortBy ?? "title");
    setSortOrder(def.sortOrder === "desc" ? "desc" : "asc");
    setIncludeEpisodes(def.includeEpisodes ?? false);
    setArrServerIds(def.arrServerIds ?? {});
    setHasRun(false);
    setResults([]);
  }, []);

  // The definition that produced the currently displayed results. Ad-hoc actions
  // must validate against THIS (not the live builder state, which the user may
  // have edited without re-running), so the selection matches what's on screen.
  const lastRunDefinitionRef = useRef<QueryDefinition | null>(null);
  // The same, for the action bar to check an action against the criteria of
  // the results on screen (an action on a whole show can't follow a
  // criterion of one episode).
  const [lastRunDefinition, setLastRunDefinition] = useState<QueryDefinition | null>(null);

  const runQuery = useCallback(
    async () => {
      setLoading(true);
      setHasRun(true);
      setSelectedIds(new Set());
      resetQueryProgress();
      const definition = buildDefinition();
      lastRunDefinitionRef.current = definition;
      setLastRunDefinition(definition);
      try {
        const resp = await fetch("/api/query", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: definition, limit: 0 }),
        });

        // No `resp.ok` pre-check: a refusal is answered as plain JSON before the
        // stream opens, and `consumeProgressStream` reads the server's reason out
        // of it. Throwing a generic "Query failed" here would discard that.
        const data = await consumeProgressStream<{ items?: QueryResultItem[]; warnings?: string[] }>(resp, onQueryProgress);
        setResults(data.items ?? []);
        if (data.warnings?.length) {
          toast.warning("Part of the query was left out", { description: data.warnings.join(" · ") });
        }
        setRunScope({
          serverIds: definition.serverIds,
          ...(definition.arrServerIds && { arrServerIds: definition.arrServerIds }),
        });
      } catch (error) {
        // A failed query is not an empty one. The results header asserts
        // "N results found", so leaving `hasRun` set rendered "0 results found"
        // for a query that never ran — a positive claim about the library made
        // out of an error. Stand the page back down and say what went wrong.
        setResults([]);
        setHasRun(false);
        toast.error("Query failed", {
          description: error instanceof Error ? error.message : "Unknown error",
        });
      } finally {
        setLoading(false);
        resetQueryProgress();
      }
    },
    [buildDefinition, onQueryProgress, resetQueryProgress],
  );

  // Persist the in-progress query to sessionStorage so it survives navigating
  // away and back. The first run restores any existing draft (without
  // re-persisting); every later run mirrors the live builder into the draft,
  // clearing it once the builder is back to an empty/default state.
  useEffect(() => {
    if (!draftReadyRef.current) {
      draftReadyRef.current = true;
      // A search handed over by a dashboard card replaces any draft and runs
      // once. The draft it replaces is offered back, as the persistence below
      // then writes the search over it.
      const handoff = takeQueryHandoff();
      if (handoff) {
        let replaced: QueryDraft | null = null;
        try {
          const raw = sessionStorage.getItem(QUERY_DRAFT_KEY);
          const d = raw ? (JSON.parse(raw) as Partial<QueryDraft>) : null;
          const def = d?.definition;
          if (
            def &&
            Array.isArray(def.groups) &&
            def.groups.length > 0 &&
            !d?.fromDashboard &&
            queryHasContent(def, d?.activeQueryId ?? null)
          ) {
            replaced = { definition: def, activeQueryId: d?.activeQueryId ?? null };
          }
        } catch {
          /* no draft to offer back */
        }
        handoffKeyRef.current = definitionKey(handoff);
        queueMicrotask(() => {
          applyQueryDefinition(handoff);
          setActiveQueryId(null);
          runHandoffRef.current = true;
          if (replaced) {
            const previous = replaced;
            toast.info("Opened the dashboard's search in place of your unsaved query", {
              duration: 15_000,
              action: {
                label: "Restore",
                onClick: () => {
                  applyQueryDefinition(previous.definition);
                  setActiveQueryId(previous.activeQueryId);
                },
              },
            });
          }
        });
        return;
      }
      try {
        const raw = sessionStorage.getItem(QUERY_DRAFT_KEY);
        if (raw) {
          const d = JSON.parse(raw) as Partial<QueryDraft>;
          const def = d?.definition;
          if (def && Array.isArray(def.groups) && def.groups.length > 0) {
            // Read now, applied just after the effect: the restore's state
            // updates must not run inside the effect body. The persistence
            // below then mirrors the restored builder back into the draft.
            queueMicrotask(() => {
              applyQueryDefinition(def);
              if (d.activeQueryId) setActiveQueryId(d.activeQueryId);
              setDraftRestored(true);
            });
          }
        }
      } catch {
        /* ignore malformed draft */
      }
      return;
    }
    const definition = buildDefinition();
    try {
      if (queryHasContent(definition, activeQueryId)) {
        const draft: QueryDraft = {
          definition,
          activeQueryId,
          ...(activeQueryId === null && handoffKeyRef.current === definitionKey(definition) && { fromDashboard: true }),
        };
        sessionStorage.setItem(QUERY_DRAFT_KEY, JSON.stringify(draft));
      } else {
        sessionStorage.removeItem(QUERY_DRAFT_KEY);
      }
    } catch {
      /* storage unavailable (private mode / quota) */
    }
  }, [buildDefinition, applyQueryDefinition, activeQueryId]);

  // Run a dashboard handoff once its definition is in the builder: applying it
  // gives `runQuery` a new identity, and this effect then sees the flag.
  useEffect(() => {
    if (!runHandoffRef.current) return;
    runHandoffRef.current = false;
    void runQuery();
  }, [runQuery]);

  // ── Selection + ad-hoc action handlers ──

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  const clearSelection = useCallback(() => setSelectedIds(new Set()), []);

  // Whole-result-set selection state, shared by the table header checkbox and
  // the card-view "Select all" control.
  const { allSelected, someSelected } = useMemo(() => {
    const all = results.length > 0 && results.every((r) => selectedIds.has(r.id));
    return { allSelected: all, someSelected: selectedIds.size > 0 && !all };
  }, [results, selectedIds]);

  const toggleSelectAll = useCallback(() => {
    // Re-derive from the latest selection inside the updater so the toggle is
    // correct regardless of when it was last rendered.
    setSelectedIds((prev) => {
      const all = results.length > 0 && results.every((r) => prev.has(r.id));
      return all ? new Set() : new Set(results.map((r) => r.id));
    });
  }, [results]);

  // Per-selection aggregates computed in a single pass over the (potentially
  // large) result set: per-type selected counts, total size of all results, and
  // total size of the selection. Series rows already carry the aggregated sum of
  // their episodes, and no result path emits both a series row and its episodes,
  // so summing the row-level fileSize is correct for grouped and flat sets alike.
  const { selectionTypeCounts, totalSize, selectedSize } = useMemo(() => {
    const counts = { MOVIE: 0, SERIES: 0, MUSIC: 0 };
    let total = 0;
    let selected = 0;
    for (const r of results) {
      const bytes = r.fileSize ? Number(r.fileSize) : 0;
      const validBytes = Number.isFinite(bytes) && bytes > 0;
      if (validBytes) total += bytes;
      if (selectedIds.has(r.id)) {
        if (validBytes) selected += bytes;
        if (r.type === "MOVIE" || r.type === "SERIES" || r.type === "MUSIC") counts[r.type]++;
      }
    }
    return { selectionTypeCounts: counts, totalSize: total, selectedSize: selected };
  }, [results, selectedIds]);

  const executeAction = useCallback(
    async (config: QueryActionConfig) => {
      const definition = lastRunDefinitionRef.current ?? buildDefinition();
      const selectedItems = results.filter((r) => selectedIds.has(r.id));
      // "Do Nothing" (tags only) has no Arr suffix; the bar names its family.
      const targetType = actionMediaType(config.actionType) ?? config.mediaType;

      // Guard (deletion-safety): in episode view a whole-record series action
      // can't safely span one show across batches — split, the route would
      // collapse it per batch. The route also never acts on one Arr record
      // twice in a run, but steer the user to the grouped series view, which
      // acts on a whole show as one row. An artist split across batches is
      // left to that route rule: the Query page has no artist-grouped view to
      // offer instead.
      if (
        !actionHonorsMemberIds(config.actionType) &&
        !actionCanScopeToEpisodes(config.actionType) &&
        definition.includeEpisodes &&
        oversizedActionGroup(selectedItems, targetType) === "SERIES"
      ) {
        toast.error("Too many episodes for one series", {
          description: `Acting on more than ${MAX_QUERY_ACTION_ITEMS.toLocaleString()} episodes of a single show at once isn't supported in episode view — switch to the grouped series view to act on the whole show.`,
        });
        return;
      }

      // The server caps each request at MAX_QUERY_ACTION_ITEMS ids (a safety
      // bound — every item drives its own *arr calls), so a larger selection is
      // chunked into sequential, individually-bounded requests. buildActionBatches
      // scopes to the action's own media family and keeps each series' episodes in
      // one batch (so the server's whole-record collapse + exception guard see the
      // full set). Completed actions are recorded before the next batch runs, so a
      // stop part-way never rolls back already-finished work.
      const batches = buildActionBatches(selectedItems, targetType);
      // Defensive: the action bar only enables Run when the selection has items of
      // the action's family, so this shouldn't happen — but never report a phantom
      // success or wipe the selection if it does.
      if (batches.length === 0) {
        toast.info("Nothing to act on", {
          description: "None of the selected items match this action's media type.",
        });
        return;
      }

      setExecutingAction(true);
      resetActionProgress();
      // Items of other media types are dropped here (only this family is sent), so
      // seed `skipped` with them — the confirmation dialog already counted them, so
      // the completion summary must match.
      const targeted = batches.reduce((n, b) => n + b.length, 0);
      // Every batch's counts, failed items and members left alone, for the
      // completion toast and its details dialog.
      let report: ActionResultReport = {
        ...emptyActionResult(targetType === "SERIES" ? "episode" : targetType === "MUSIC" ? "track" : "item"),
        skipped: selectedItems.length - targeted,
      };
      const multi = batches.length > 1;
      // Share one run id across a multi-batch run so the server memoizes the
      // deletion-safety re-query (+ Arr/Seerr fetch) instead of repeating it per
      // batch. Not crypto — just a per-run cache key, so avoid crypto.randomUUID
      // (unavailable on plain-http self-hosted origins).
      const runId = multi
        ? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
        : undefined;
      // The whole run's size in actions, so the deletion ceiling is checked
      // against the run rather than against each batch on its own.
      const runUnits = countActionUnits(selectedItems, targetType);

      // "Did real work happen?" — skips don't count (an all-skipped batch changed
      // nothing), so they must not tip the partial-vs-total-failure decisions.
      const didWork = () => report.executed + report.failed > 0;
      const summarize = () => summarizeActionResult(report);
      // First per-item failure reason (if any), so a failure isn't a bare count.
      const reasonSuffix = () => (report.failures.length ? ` — ${report.failures[0].title}: ${report.failures[0].error}` : "");
      // A toast about the run so far opens the details dialog when there is
      // anything to list (failed items, members left alone).
      const detailsAction = (note?: string) =>
        hasActionResultDetails(report)
          ? { duration: 20_000, action: { label: "View Details", onClick: () => showActionResult({ ...report, note }) } }
          : {};
      const refresh = () => {
        clearSelection();
        runQuery();
      };

      try {
        for (let b = 0; b < batches.length; b++) {
          // Label each phase with its batch position so the shared progress bar
          // shows "Batch 2/3 · Running action" without any change to the stream.
          const forward = (update: ProgressUpdate) => {
            if (multi && update.type === "plan") {
              onActionProgress({
                ...update,
                phases: update.phases.map((p) => ({ ...p, label: `Batch ${b + 1}/${batches.length} · ${p.label}` })),
              });
            } else {
              onActionProgress(update);
            }
          };

          const resp = await fetch("/api/query/actions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ query: definition, mediaItemIds: batches[b], runId, runUnits, ...config }),
          });
          if (!resp.ok) {
            // Auth/validation failures come back as plain JSON (before streaming).
            const reason = await readResponseError(resp, "Unknown error");
            if (didWork()) {
              // Earlier batches did real work (recorded server-side). Stop here
              // (fail-closed), report the partial result, and refresh.
              toast.warning("Action stopped part-way", {
                description: `Batch ${b + 1}/${batches.length} failed: ${reason}. Completed so far: ${summarize()}. Re-run to finish the rest.`,
                ...detailsAction(`Batch ${b + 1}/${batches.length} failed: ${reason}`),
              });
              refresh();
            } else {
              toast.error("Action failed", {
                description: multi ? `Batch ${b + 1}/${batches.length}: ${reason}` : reason,
              });
            }
            return;
          }

          // The result is streamed as NDJSON with live phase progress.
          const data = await consumeProgressStream<ActionRunDetails & {
            skipped: number;
            /** The server refused the rest of the run (the deletion ceiling). */
            stopped?: boolean;
          }>(resp, forward);
          if (data.stopped) {
            // The refusal's reason is its one error, not an item that failed.
            report = addActionResult(report, { executed: data.executed, failed: data.failed, skipped: data.skipped });
            toast.error(didWork() ? "Action stopped part-way" : "Action refused", {
              description: `${data.errors?.[0] ?? "The server refused the run."}${didWork() ? ` Completed so far: ${summarize()}.` : ""}`,
              ...detailsAction(data.errors?.[0]),
            });
            if (didWork()) refresh();
            return;
          }
          report = addActionResult(report, data);

          // Circuit-breaker: a batch where failures DOMINATE and nothing executed
          // signals a systemic downstream failure (e.g. the Arr instance is down).
          // Stop rather than marching every remaining batch through the same
          // doomed, slow (15s-timeout) calls — the old ≤1000 cap made a down
          // instance a single failed batch; batching removed that backstop.
          // Require failed > skipped so a batch that merely fell out of the live
          // set (mostly skipped) plus one incidental error doesn't abort a run
          // whose remaining batches are still valid.
          if (data.executed === 0 && data.failed > data.skipped && b < batches.length - 1) {
            const remaining = batches.length - b - 1;
            toast.error("Action stopped", {
              description: `Batch ${b + 1}/${batches.length} failed entirely${reasonSuffix()}. Skipped ${remaining} remaining batch${remaining === 1 ? "" : "es"} — check the Arr instance, then re-run.`,
              ...detailsAction(`Batch ${b + 1}/${batches.length} failed entirely; the ${remaining} remaining were not sent.`),
            });
            refresh();
            return;
          }
        }

        // Green only when nothing failed and nothing was left alone; otherwise
        // the toast (and its View Details) opens the list of reasons.
        toastActionResult(report, showActionResult, { suffix: multi ? ` across ${batches.length} batches` : "" });
        refresh();
      } catch {
        // Reached on a network failure OR an in-band stream error event. Keep
        // the message neutral — the server's raw error isn't surfaced — and
        // avoid implying a connectivity problem when the server did respond.
        if (didWork()) {
          // Earlier batches finished and are recorded server-side; refresh so
          // the results reflect them and let the user re-run for the rest.
          toast.error("Action stopped part-way", {
            description: `Some items were processed before the error (${summarize()}) — re-run to finish the rest.`,
            ...detailsAction("The run stopped on an error part-way."),
          });
          refresh();
        } else {
          // Nothing landed — leave the selection intact so a transient error is
          // trivial to retry.
          toast.error("Action failed", { description: "The action could not be completed." });
        }
      } finally {
        setExecutingAction(false);
        resetActionProgress();
      }
    },
    [buildDefinition, results, selectedIds, clearSelection, runQuery, onActionProgress, resetActionProgress, showActionResult],
  );

  // Table columns with a leading selection checkbox column.
  const tableColumns = useMemo<QueryColumn[]>(() => {
    const selectionColumn: QueryColumn = {
      id: "__select",
      group: "core",
      defaultVisible: true,
      alwaysPinned: true,
      sortable: false,
      defaultWidth: 44,
      className: "text-center",
      headerClassName: "text-center",
      suppressRowHover: true,
      header: (
        <Checkbox
          checked={allSelected ? true : someSelected ? "indeterminate" : false}
          onClick={(e) => e.stopPropagation()}
          onCheckedChange={toggleSelectAll}
          aria-label="Select all results"
        />
      ),
      accessor: (item) => (
        <Checkbox
          checked={selectedIds.has(item.id)}
          onClick={(e) => e.stopPropagation()}
          onCheckedChange={() => toggleSelect(item.id)}
          aria-label={`Select ${resultTitle(item)}`}
        />
      ),
    };
    return [selectionColumn, ...activeColumns];
  }, [activeColumns, selectedIds, toggleSelect, allSelected, someSelected, toggleSelectAll]);

  // ── Save/Load/Delete handlers ──

  const handleSave = async () => {
    const name = saveName.trim();
    if (!name) return;
    const definition = buildDefinition();
    try {
      if (activeQueryId) {
        const resp = await fetch(`/api/saved-queries/${activeQueryId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, query: definition }),
        });
        if (resp.ok) {
          const data = await resp.json();
          setSavedQueries((prev) =>
            prev.map((q) => (q.id === activeQueryId ? { ...q, ...data.query } : q)),
          );
          toast.success("Query updated", { description: name });
        } else {
          toast.error("Couldn't save query", { description: await readResponseError(resp, "The server refused the save") });
        }
      } else {
        const resp = await fetch("/api/saved-queries", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, query: definition }),
        });
        if (resp.ok) {
          const data = await resp.json();
          setSavedQueries((prev) => [data.query, ...prev]);
          setActiveQueryId(data.query.id);
          toast.success("Query saved", { description: name });
        } else {
          toast.error("Couldn't save query", { description: await readResponseError(resp, "The server refused the save") });
        }
      }
    } catch (err) {
      toast.error("Couldn't save query", { description: err instanceof Error ? err.message : undefined });
    }
    setSavePopoverOpen(false);
    setSaveName("");
  };

  const handleSaveAs = () => { setActiveQueryId(null); setSaveName(""); setSavePopoverOpen(true); };

  const handleLoad = (queryId: string) => {
    const query = savedQueries.find((q) => q.id === queryId);
    if (!query) return;
    setActiveQueryId(query.id);
    applyQueryDefinition(query.query);
    // Explicitly loading a query supersedes any restored-draft notice.
    setDraftRestored(false);
  };

  const handleDelete = async () => {
    if (!activeQueryId) return;
    try {
      const resp = await fetch(`/api/saved-queries/${activeQueryId}`, { method: "DELETE" });
      if (resp.ok) {
        setSavedQueries((prev) => prev.filter((q) => q.id !== activeQueryId));
        setActiveQueryId(null);
        toast.success("Query deleted");
      } else {
        toast.error("Couldn't delete query");
      }
    } catch {
      toast.error("Couldn't delete query");
    }
  };

  const handleNew = () => {
    setActiveQueryId(null);
    applyQueryDefinition(makeEmptyDefinition());
    // Reset clears the draft via the persistence effect; hide the restore notice.
    setDraftRestored(false);
  };

  const toggleMediaType = (type: string) => {
    setMediaTypes((prev) => prev.includes(type) ? prev.filter((t) => t !== type) : [...prev, type]);
  };

  const toggleServer = (serverId: string) => {
    setSelectedServerIds((prev) => {
      if (prev.includes(serverId)) return prev.filter((s) => s !== serverId);
      const next = [...prev, serverId];
      // Ticking every server is the same as "All servers" — store it as the
      // empty selection so a server added later is included too.
      return queryServers.every((s) => next.includes(s.id)) ? [] : next;
    });
  };

  const { open: openPanel } = detailPanel;
  const navigateToItem = useCallback((item: QueryResultItem) => {
    void openPanel({
      id: item.id,
      mediaType: toDetailPanelMediaType(item.type),
      seed: item as unknown as MediaItemWithRelations,
      group: groupOfRow(item),
    });
  }, [openPanel]);

  const activeQuery = savedQueries.find((q) => q.id === activeQueryId);

  const handleTableSort = useCallback((id: string, order: "asc" | "desc") => {
    setSortBy(id);
    setSortOrder(order);
  }, []);

  // ── Card grid ──

  // The results sit in the shell's <main>, whose scroll the grid follows.
  // What is above it moves while it shows — the action's progress bar, the
  // action bar's hint once something is selected — so it is re-measured then.
  const grid = useVirtualPosterGrid({
    count: sortedResults.length,
    columns: cardColumns,
    aspect: POSTER_ASPECT,
    contentHeight: LIBRARY_CARD_CONTENT_HEIGHT,
    scrollElement: "main",
    layoutKey: `${viewMode}:${loading}:${executingAction}:${selectedIds.size > 0}`,
  });

  const showServerChips = servers.length > 1;
  // Changes with the selection, which only the cards whose checkbox moved
  // re-render for (`QueryResultCard` is memoised on its own selected state).
  const renderResultCard = useCallback(
    (item: QueryResultItem, { priority }: GridCardContext) => (
      <QueryResultCard
        item={item}
        selected={selectedIds.has(item.id)}
        priority={priority}
        showServers={showServerChips}
        getHex={getHex}
        onToggle={toggleSelect}
        onOpen={navigateToItem}
      />
    ),
    [selectedIds, showServerChips, getHex, toggleSelect, navigateToItem],
  );

  return (
    <>
      <div className="space-y-6 p-4 sm:p-6 lg:p-8">
      <PageHeader title="Query Builder" description="Build ad-hoc queries across your media library." />

      {/* Saved queries toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        {savedQueries.length > 0 && (
          <Select value={activeQueryId ?? ""} onValueChange={(v) => handleLoad(v)}>
            <SelectTrigger className="w-full sm:w-56" size="sm">
              <SelectValue placeholder="Load saved query..." />
            </SelectTrigger>
            <SelectContent>
              {savedQueries.map((q) => (
                <SelectItem key={q.id} value={q.id}>{q.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}

        <Popover open={savePopoverOpen} onOpenChange={setSavePopoverOpen}>
          <PopoverTrigger asChild>
            <Button variant="outline" size="sm" onClick={() => { setSaveName(activeQuery?.name ?? ""); setSavePopoverOpen(true); }}>
              <Save className="mr-1.5 h-3.5 w-3.5" />Save
            </Button>
          </PopoverTrigger>
          <PopoverContent className="w-72 max-w-[calc(100vw-2rem)]" align="start">
            <div className="space-y-3">
              <p className="text-sm font-medium">{activeQueryId ? "Update saved query" : "Save query as"}</p>
              <Input value={saveName} onChange={(e) => setSaveName(e.target.value)} placeholder="Query name..." onKeyDown={(e) => e.key === "Enter" && handleSave()} />
              <div className="flex gap-2">
                <Button size="sm" onClick={handleSave} disabled={!saveName.trim()}>
                  {activeQueryId ? "Update" : "Save"}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setSavePopoverOpen(false)}>Cancel</Button>
              </div>
            </div>
          </PopoverContent>
        </Popover>

        {activeQueryId && (
          <>
            <Button variant="outline" size="sm" onClick={handleSaveAs}>
              <Copy className="mr-1.5 h-3.5 w-3.5" />Save As
            </Button>
            <Button variant="outline" size="sm" onClick={handleDelete} className="text-destructive hover:text-destructive">
              <Trash2 className="mr-1.5 h-3.5 w-3.5" />Delete
            </Button>
          </>
        )}

        <Button variant="outline" size="sm" onClick={handleNew}>
          <Plus className="mr-1.5 h-3.5 w-3.5" />New
        </Button>

        <div className="mx-1 hidden h-5 w-px bg-border sm:block" />

        <Button
          variant="outline"
          size="sm"
          onClick={() => setConvertDialogOpen(true)}
          disabled={!isValid || mediaTypes.length === 0 || servers.length === 0}
          title={
            ruleCount === 0
              ? "Add at least one rule first"
              : !isValid
                ? "Fill in all rule values first"
                : mediaTypes.length === 0
                  ? "Pick at least one media type first"
                  : servers.length === 0
                    ? "Connect a server first"
                    : "Create a lifecycle rule set from this query"
          }
        >
          <ArrowRightLeft className="mr-1.5 h-3.5 w-3.5" />Convert to Lifecycle Rule
        </Button>
      </div>

      {/* Restored draft notice */}
      {draftRestored && (
        <div className="flex items-center gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-sm">
          <History className="h-4 w-4 shrink-0 text-primary" />
          <span className="text-muted-foreground">
            Restored your unsaved query from this session.
          </span>
          <div className="ml-auto flex items-center gap-1">
            <Button variant="ghost" size="sm" className="h-7" onClick={handleNew}>
              Discard
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              onClick={() => setDraftRestored(false)}
              aria-label="Dismiss"
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      )}

      {/* Query Scope */}
      <div className="rounded-xl border bg-card/40 p-4">
        <p className="eyebrow mb-3">
          Query Scope
        </p>
        <div className="space-y-3">
          {queryServers.length > 0 && (
            <ScopeRow label="Servers">
              <Popover>
                <PopoverTrigger asChild>
                  <Button variant="outline" size="sm" className="w-full justify-between sm:w-56">
                    <span className="truncate">{serverSelectionLabel}</span>
                    <ChevronDown className="ml-1.5 h-3.5 w-3.5 opacity-50" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-64 max-w-[calc(100vw-2rem)] p-0" align="start">
                  <Command>
                    {queryServers.length > 5 && <CommandInput placeholder="Search servers..." />}
                    <CommandList>
                      <CommandEmpty>No servers found.</CommandEmpty>
                      <CommandGroup>
                        <CommandItem value="__all_servers__" onSelect={() => setSelectedServerIds([])}>
                          <Checkbox
                            checked={selectedServerIds.length === 0}
                            onCheckedChange={() => setSelectedServerIds([])}
                            onClick={(e) => e.stopPropagation()}
                            className="mr-2"
                          />
                          All servers
                        </CommandItem>
                      </CommandGroup>
                      <Separator />
                      <CommandGroup>
                        {queryServers.map((s) => {
                          const isSelected = selectedServerIds.includes(s.id);
                          return (
                            <CommandItem key={s.id} value={`${s.name} ${s.id}`} onSelect={() => toggleServer(s.id)}>
                              <Checkbox
                                checked={isSelected}
                                onCheckedChange={() => toggleServer(s.id)}
                                onClick={(e) => e.stopPropagation()}
                                className="mr-2"
                              />
                              <span className="truncate">{s.name}</span>
                              {s.type && <ServerTypeChip type={s.type} className="ml-1.5" />}
                            </CommandItem>
                          );
                        })}
                      </CommandGroup>
                    </CommandList>
                  </Command>
                </PopoverContent>
              </Popover>
            </ScopeRow>
          )}

          {/* Media types — segmented pills */}
          <ScopeRow label="Media types">
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                {(["MOVIE", "SERIES", "MUSIC"] as const).map((type) => {
                  const selected = mediaTypes.includes(type);
                  return (
                    <button
                      key={type}
                      type="button"
                      onClick={() => toggleMediaType(type)}
                      aria-pressed={selected}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm transition-colors",
                        selected
                          ? "border-primary bg-primary/15 text-foreground"
                          : "border-border text-muted-foreground hover:bg-muted hover:text-foreground",
                      )}
                    >
                      {selected ? <Check className="h-3.5 w-3.5 text-primary" /> : null}
                      {MEDIA_TYPE_PLURAL_LABELS[type]}
                    </button>
                  );
                })}
                <span className="ml-1 text-xs text-muted-foreground">
                  {mediaTypes.length === 0 ? "All types" : "None selected = all types"}
                </span>
              </div>

              {(mediaTypes.length === 0 || mediaTypes.includes("SERIES")) && (
                <label className="flex w-fit cursor-pointer items-center gap-1.5">
                  <Checkbox checked={includeEpisodes} onCheckedChange={(checked) => setIncludeEpisodes(checked === true)} />
                  <span className="text-sm">Include individual episodes</span>
                  <span className="text-xs text-muted-foreground">
                    — {includeEpisodes ? "showing individual episodes" : "grouping series by show"}
                  </span>
                </label>
              )}
            </div>
          </ScopeRow>

          {/* Arr server selectors — shown when any Arr type has instances */}
          {(arrInstances.radarr.length > 0 || arrInstances.sonarr.length > 0 || arrInstances.lidarr.length > 0) && (() => {
            const showRadarr = arrInstances.radarr.length > 0 && (mediaTypes.length === 0 || mediaTypes.includes("MOVIE"));
            const showSonarr = arrInstances.sonarr.length > 0 && (mediaTypes.length === 0 || mediaTypes.includes("SERIES"));
            const showLidarr = arrInstances.lidarr.length > 0 && (mediaTypes.length === 0 || mediaTypes.includes("MUSIC"));
            if (!showRadarr && !showSonarr && !showLidarr) return null;
            return (
              <ScopeRow label="Arr servers">
                <div className="flex flex-wrap gap-2">
                  {showRadarr && (
                    <Select
                      value={arrServerIds.radarr ?? "none"}
                      onValueChange={(v) => setArrServerIds((prev) => ({ ...prev, radarr: v === "none" ? undefined : v }))}
                    >
                      <SelectTrigger className="h-8 w-44" size="sm">
                        <SelectValue placeholder="Radarr" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">Radarr: None</SelectItem>
                        {arrInstances.radarr.map((inst) => (
                          <SelectItem key={inst.id} value={inst.id}>{inst.enabled ? inst.name : `${inst.name} (disabled)`}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                  {showSonarr && (
                    <Select
                      value={arrServerIds.sonarr ?? "none"}
                      onValueChange={(v) => setArrServerIds((prev) => ({ ...prev, sonarr: v === "none" ? undefined : v }))}
                    >
                      <SelectTrigger className="h-8 w-44" size="sm">
                        <SelectValue placeholder="Sonarr" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">Sonarr: None</SelectItem>
                        {arrInstances.sonarr.map((inst) => (
                          <SelectItem key={inst.id} value={inst.id}>{inst.enabled ? inst.name : `${inst.name} (disabled)`}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                  {showLidarr && (
                    <Select
                      value={arrServerIds.lidarr ?? "none"}
                      onValueChange={(v) => setArrServerIds((prev) => ({ ...prev, lidarr: v === "none" ? undefined : v }))}
                    >
                      <SelectTrigger className="h-8 w-44" size="sm">
                        <SelectValue placeholder="Lidarr" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">Lidarr: None</SelectItem>
                        {arrInstances.lidarr.map((inst) => (
                          <SelectItem key={inst.id} value={inst.id}>{inst.enabled ? inst.name : `${inst.name} (disabled)`}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </div>
              </ScopeRow>
            );
          })()}
        </div>
      </div>

      {/* Connectivity warning: rules reference an integration that's configured but currently down */}
      <IntegrationUnreachableBanner
        health={integrationsHealth}
        hasArrRules={hasArrRules(groups)}
        hasSeerrRules={hasSeerrRules(groups)}
        relevantArrTypes={relevantArrTypes}
        arrInstanceIds={arrInstanceIds}
        seerrInstanceIds={seerrInstanceIds}
        subjectLabel="This query"
      />

      {/* Hint: orphaned Arr/Seerr rules with no integration to evaluate them */}
      {(orphanArrRules || orphanSeerrRules || seerrWithMusic) && (
        <div className="flex items-start gap-2 rounded-md border border-amber/30 bg-amber/10 p-3 text-sm">
          <AlertTriangle className="h-4 w-4 mt-0.5 text-amber shrink-0" />
          <div className="space-y-1">
            <p className="font-medium text-amber">Some criteria can&apos;t be evaluated</p>
            {orphanArrRules && (
              <p className="text-muted-foreground">
                {hasAnyArrInstanceAvailable
                  ? `This query uses Arr criteria, but no enabled Arr server is selected above for ${unevaluableArrTypes.join(", ")}. Those media types are left out of the results — without Arr data, negative rules like \u201cFound In Arr = false\u201d would match every item of them. Pick an enabled server for each above — or connect one in Settings → Integrations — to include them.`
                  : "This query uses Arr criteria but no Arr server is configured. Connect Radarr, Sonarr, or Lidarr in Settings → Integrations — until then these rules can't reflect real Arr data, and the query returns no results."}
              </p>
            )}
            {orphanSeerrRules && (
              <p className="text-muted-foreground">
                This query uses Seerr criteria but no Seerr instance is configured. Connect Overseerr or Jellyseerr in Settings → Integrations — until then these rules can&apos;t reflect real request data (negative rules like &ldquo;Has Request = false&rdquo; would match everything), and actions on the results are blocked.
              </p>
            )}
            {seerrWithMusic && (
              <p className="text-muted-foreground">
                Seerr does not support music — Seerr criteria can&apos;t be evaluated for music items even when Seerr is connected, and actions on music results are blocked.
              </p>
            )}
          </div>
        </div>
      )}

      {/* Query builder */}
      <BuilderWithPseudocode groups={groups} config={queryBuilderConfig}>
        <QueryBuilder
          groups={groups}
          onChange={setGroups}
          distinctValues={distinctValues}
          arrConnected={hasAnyArrServer}
          arrUnreachable={integrationsStatus.arrUnreachable}
          seerrConnected={seerrConnected}
          seerrUnreachable={integrationsStatus.seerrUnreachable}
          mediaTypes={mediaTypes as ("MOVIE" | "SERIES" | "MUSIC")[]}
          includeEpisodes={includeEpisodes}
        />
      </BuilderWithPseudocode>

      {/* Run + view controls */}
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm text-muted-foreground">
          {ruleCount} condition{ruleCount !== 1 ? "s" : ""}
        </span>

        <div className="flex-1" />

        {/* View toggle */}
        <div className="flex items-center gap-1 rounded-lg border p-1 h-9">
          <button
            onClick={() => setViewMode("table")}
            className={cn(
              "rounded-md p-1.5 transition-colors",
              viewMode === "table" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground hover:bg-muted",
            )}
            title="Table view"
            aria-label="Table view"
          >
            <TableProperties className="h-4 w-4" />
          </button>
          <button
            onClick={() => setViewMode("cards")}
            className={cn(
              "rounded-md p-1.5 transition-colors",
              viewMode === "cards" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground hover:bg-muted",
            )}
            title="Card view"
            aria-label="Card view"
          >
            <LayoutGrid className="h-4 w-4" />
          </button>
        </div>

        {/* Card size (only in card view) */}
        {viewMode === "cards" && <CardSizeControl size={size} onChange={setSize} />}

        {/* Column picker (only in table view) */}
        {viewMode === "table" && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="default">
                <Columns3 className="mr-1.5 h-3.5 w-3.5" />
                Columns
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64 max-w-[calc(100vw-2rem)] max-h-96 overflow-y-auto p-2">
              <Input
                value={columnSearch}
                onChange={(e) => setColumnSearch(e.target.value)}
                onKeyDown={(e) => e.stopPropagation()}
                placeholder="Search columns..."
                className="mb-2 h-8 text-sm"
              />
              {columnGroups.map(([groupKey, groupLabel]) => {
                const needle = columnSearch.trim().toLowerCase();
                const groupCols = allColumns.filter((c) =>
                  c.group === groupKey &&
                  (!needle || String(c.header).toLowerCase().includes(needle) || groupLabel.toLowerCase().includes(needle)),
                );
                if (groupCols.length === 0) return null;
                return (
                  <div key={groupKey} className="mb-2 last:mb-0">
                    <p className="eyebrow mb-1 px-1">{groupLabel}</p>
                    {groupCols.map((col) => (
                      <label key={col.id} className="flex items-center gap-2 px-1 py-1 cursor-pointer rounded hover:bg-muted/50">
                        <Checkbox
                          checked={effectiveVisible.has(col.id)}
                          onCheckedChange={() => toggleColumn(col.id)}
                          disabled={col.id === "title"}
                        />
                        <span className="text-sm">{col.header}</span>
                      </label>
                    ))}
                  </div>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        )}

        <LoadingButton onClick={runQuery} loading={loading} disabled={!isValid} icon={Play}>
          Run Query
        </LoadingButton>
      </div>

      {/* Results */}
      {hasRun && (
        <div className="space-y-3">
          {loading && queryProgress.phases.length > 0 ? (
            <div className="rounded-xl border border-border/60 bg-card/40 px-4 py-3">
              <QueryProgress state={queryProgress} />
            </div>
          ) : (
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm text-muted-foreground">
                {loading
                  ? "Searching..."
                  : `${results.length} result${results.length !== 1 ? "s" : ""} found${totalSize > 0 ? ` · ${formatBytesNum(totalSize)}` : ""}`}
              </p>
              {viewMode === "cards" && !loading && results.length > 0 && (
                <label className="flex cursor-pointer select-none items-center gap-2 text-sm text-muted-foreground">
                  <Checkbox
                    checked={allSelected ? true : someSelected ? "indeterminate" : false}
                    onCheckedChange={toggleSelectAll}
                    aria-label="Select all results"
                  />
                  {allSelected ? "Deselect all" : "Select all"}
                </label>
              )}
            </div>
          )}

          {results.length > 0 && (
            <>
              <QueryActionBar
                selectedCount={selectedIds.size}
                selectedSize={selectedSize}
                selectionTypeCounts={selectionTypeCounts}
                arrServerIds={arrServerIds}
                arrMeta={arrMeta}
                executing={executingAction}
                onExecute={executeAction}
                onClear={clearSelection}
                criteria={lastRunDefinition?.groups ?? []}
                episodeMode={!!lastRunDefinition?.includeEpisodes}
              />
              {executingAction && actionProgress.phases.length > 0 && (
                <div className="rounded-xl border border-border/60 bg-card/40 px-4 py-3">
                  <QueryProgress state={actionProgress} />
                </div>
              )}
            </>
          )}

          {viewMode === "table" && results.length > 0 && columnWarnings.length > 0 && (
            <div className="flex items-start gap-2 rounded-md border border-amber/30 bg-amber-dim px-3 py-2 text-sm text-muted-foreground">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber" />
              <div className="space-y-0.5">
                {columnWarnings.map((w) => <p key={w}>{w}</p>)}
              </div>
            </div>
          )}

          {results.length > 0 ? (
            viewMode === "table" ? (
              <DataTable
                columns={tableColumns}
                data={sortedResults}
                onRowClick={navigateToItem}
                keyExtractor={resultKey}
                defaultSortId={sortBy}
                defaultSortOrder={sortOrder}
                onSortChange={handleTableSort}
                resizeStorageKey="query-results-col-widths"
                pinning={QUERY_TABLE_PINNING}
                renderHoverContent={queryResultTableHover}
              />
            ) : (
              <VirtualCardGrid grid={grid} items={sortedResults} getKey={resultKey} renderItem={renderResultCard} />
            )
          ) : !loading ? (
            <EmptyState
              icon={Search}
              title="No results found"
              description="Try adjusting your query conditions or expanding the scope"
            />
          ) : null}
        </div>
      )}
      </div>

      {detailPanel.panelProps && <MediaDetailSidePanel {...detailPanel.panelProps} />}

      {actionResultDialog}
      <ConvertQueryToRuleDialog
        open={convertDialogOpen}
        onOpenChange={setConvertDialogOpen}
        query={{
          mediaTypes: mediaTypes as QueryDefinition["mediaTypes"],
          serverIds: selectedServerIds,
          groups,
          sortBy,
          sortOrder,
          includeEpisodes,
          ...(Object.values(arrServerIds).some(Boolean) && { arrServerIds }),
        }}
        availableServerIds={queryServers.map((s) => s.id)}
        defaultName={activeQuery?.name}
      />
    </>
  );
}
