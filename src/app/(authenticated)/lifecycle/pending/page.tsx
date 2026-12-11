"use client";

import { useState, useEffect, useCallback, useRef, useMemo, memo } from "react";
import { toast } from "sonner";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useMediaDetailPanel } from "@/hooks/use-media-detail-panel";
import { groupOfRow, toDetailPanelMediaType } from "@/lib/media/detail-panel-item";
import { MediaDetailSidePanel } from "@/components/media-detail-side-panel";
import { EmptyState } from "@/components/empty-state";
import { IntegrationUnreachableBanner } from "@/components/integration-unreachable-banner";
import { useIntegrationsHealth } from "@/hooks/use-integrations-health";
import { Button } from "@/components/ui/button";
import { ColorChip } from "@/components/color-chip";
import {
  AlertTriangle,
  CheckCircle2,
  Inbox,
  LayoutGrid,
  Loader2,
  RotateCcw,
  Search,
  ShieldOff,
  TableProperties,
  Trash2,
  XCircle,
} from "lucide-react";
import { MediaCard } from "@/components/media-card";
import { useChipColors } from "@/components/chip-color-provider";
import { type ChipColorCategory } from "@/lib/theme/chip-colors";
import { qualityChips, qualitySegments } from "@/lib/media/quality-chips";
import { useCardSize } from "@/hooks/use-card-size";
import { CardSizeControl } from "@/components/card-size-control";
import { formatDuration, formatFileSize } from "@/lib/format";
import { rowSurfaceClass } from "@/lib/table-row-surface";
import { formatActionTypeLabel } from "@/lib/lifecycle/action-types";
import { MetadataLine } from "@/components/metadata-line";
import { TabNav } from "@/components/tab-nav";
import { Checkbox } from "@/components/ui/checkbox";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { MediaHoverPopover, hoverDataFromListItem } from "@/components/media-hover-popover";
import { HoverCard, HoverCardTrigger, HoverCardContent } from "@/components/ui/hover-card";
import { PageHeader } from "@/components/page-header";
import { LoadingButton } from "@/components/loading-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { ExcludeReasonDialog } from "@/components/exclude-reason-dialog";
import { RuleSetGroupCard, LIFECYCLE_MEDIA_TYPE_TABS } from "@/components/rule-set-group-card";
import { WholeSeasonsChip } from "@/components/whole-seasons-chip";
import { QueryProgress, EMPTY_PROGRESS, applyProgressUpdate, type ProgressState } from "@/components/query-progress";
import {
  actionResultHasProblems,
  addActionResult,
  emptyActionResult,
  hasActionResultDetails,
  summarizeActionResult,
  toastActionResult,
  useActionResultDialog,
  type ActionResultReport,
} from "@/components/action-result-dialog";
import { consumeProgressStream } from "@/lib/progress/client";
import type { ActionRunDetails } from "@/lib/lifecycle/action-report";
import { VirtualCardGrid, type GridCardContext } from "@/components/virtual-card-grid";
import { useVirtualPosterGrid, POSTER_ASPECT, SQUARE_ASPECT } from "@/hooks/use-virtual-poster-grid";
import { useListPositionMemory, type ListPositionMemory } from "@/hooks/use-list-position-memory";
import { LIBRARY_CARD_CONTENT_HEIGHT } from "@/hooks/use-library-grid";
import { useRuleSetTypeFilter } from "@/hooks/use-rule-set-type-filter";
import { useGroupSearch } from "@/hooks/use-group-search";
import { ListSearchInput } from "@/components/list-search-input";
import { searchGroups, type SearchField } from "@/lib/lifecycle/item-search";
import { useLifecycleExceptions } from "@/hooks/use-lifecycle-exceptions";
import { useRealtimeRefetch } from "@/hooks/use-realtime-refetch";
import { useSetState } from "@/hooks/use-set-state";
import {
  ExecuteAllButton,
  ExecuteNowButton,
  HeldChip,
  RetryActionButton,
} from "@/components/held-actions";
import {
  heldActionCount,
  heldCountLabel,
  holdReasonOf,
  isActionHeld,
  skippedHeldLabel,
  type HoldingRuleSet,
} from "@/lib/lifecycle/held-actions";

interface ActionItem {
  id: string;
  actionType: string;
  addImportExclusion: boolean;
  addArrTags: string[];
  removeArrTags: string[];
  targetQualityProfileId: number | null;
  status: string;
  scheduledFor: string;
  executedAt: string | null;
  error: string | null;
  createdAt: string;
  estimated: boolean;
  mediaItem: {
    id: string | null;
    title: string;
    parentTitle: string | null;
    type: string;
    year?: number | null;
    summary?: string | null;
    contentRating?: string | null;
    rating?: number | null;
    ratingImage?: string | null;
    audienceRating?: number | null;
    audienceRatingImage?: string | null;
    imdbRating?: number | null;
    tmdbRating?: number | null;
    rtCriticRating?: number | null;
    rtAudienceRating?: number | null;
    duration?: number | null;
    resolution?: string | null;
    dynamicRange?: string | null;
    audioProfile?: string | null;
    audioCodec?: string | null;
    fileSize?: string | null;
    genres?: string[] | null;
    studio?: string | null;
    playCount?: number;
    lastPlayedAt?: string | null;
    addedAt?: string | null;
    matchedEpisodes?: number | null;
    servers?: Array<{ serverId: string; serverName: string; serverType: string }>;
  };
}

interface RuleSetGroup {
  ruleSet: {
    id: string;
    name: string;
    type: string;
    actionType: string | null;
    actionDelayDays: number;
    addImportExclusion: boolean;
    searchAfterAction: boolean;
    addArrTags: string[];
    removeArrTags: string[];
    arrInstanceId: string | null;
    targetQualityProfileId?: number | null;
    deleted?: boolean;
    /**
     * Set (ISO) while a save that changed what the rule set matches holds its
     * actions, until the next detection run re-checks them: the server
     * refuses Execute, Execute All and Retry (409), so the page disables them.
     */
    actionsHeldSince?: string | null;
    /**
     * Set while the rule set uses per-episode/per-track criteria at series or
     * artist scope: its actions are held, and refused the same way, until it
     * is edited. The reason, as the server words it.
     */
    scopeHoldReason?: string | null;
    /**
     * Whether its episode-scoped Unmonitor also unmonitors whole seasons —
     * criteria that decide per season. The group header says so.
     */
    wholeSeasons?: boolean;
  };
  items: ActionItem[];
  count: number;
}

const STATUS_FILTERS = ["PENDING", "COMPLETED", "FAILED", "ALL"];

const STATUS_LABELS: Record<string, string> = {
  PENDING: "Pending",
  COMPLETED: "Completed",
  FAILED: "Failed",
  ALL: "All",
};

const STATUS_COLORS: Record<string, string> = {
  PENDING: "bg-amber/20 text-amber border-amber/30",
  COMPLETED: "bg-green/20 text-green border-green/30",
  FAILED: "bg-red/20 text-red border-red/30",
};

type ActionMediaItem = ActionItem["mediaItem"];

/** How a row names its item: the show or artist with the member's own title. */
function actionItemTitle(mi: ActionMediaItem): string {
  return mi.parentTitle ? `${mi.parentTitle} — ${mi.title}` : mi.title;
}

/** The hover popover's fields, the same in the table and the card view. */
function actionHoverContent(mi: ActionMediaItem, withImage: boolean) {
  return (
    <MediaHoverPopover
      imageUrl={withImage ? `/api/media/${mi.id}/image${mi.type !== "MOVIE" ? "?type=parent" : ""}` : undefined}
      imageAspect={mi.type === "MUSIC" ? "square" : "poster"}
      data={hoverDataFromListItem(mi, { title: actionItemTitle(mi) })}
    />
  );
}

/* ---------- Virtualized action table for a single group ---------- */

function VirtualizedActionTable({
  items,
  ruleSetId,
  hold,
  isPending,
  executingItems,
  retryingItems,
  excludingItems,
  exceptedItemIds,
  onExecuteItem,
  onRemoveAction,
  onRetryAction,
  onExclude,
  onItemClick,
  isDeletedRuleSet,
  positionMemory,
  listId,
}: {
  items: ActionItem[];
  ruleSetId: string;
  /** The group's rule set: while it is held, Execute and Retry are disabled with the reason. */
  hold: HoldingRuleSet;
  isPending: boolean;
  executingItems: ReadonlySet<string>;
  retryingItems: ReadonlySet<string>;
  excludingItems: ReadonlySet<string>;
  exceptedItemIds: ReadonlySet<string>;
  onExecuteItem: (ruleSetId: string, mediaItemId: string) => void;
  onRemoveAction: (id: string) => void;
  onRetryAction: (action: ActionItem) => void;
  onExclude: (action: ActionItem) => void;
  onItemClick: (action: ActionItem) => void;
  isDeletedRuleSet?: boolean;
  /** The page's list positions, shared with the card view (`useListPositionMemory`). */
  positionMemory: ListPositionMemory;
  listId: string;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [expandedErrors, { toggle: toggleError }] = useSetState<string>();

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    // The virtualizer writes this offset to the scroll element when it attaches
    // (default 0). Starting from where the element already is keeps a list that
    // mounts mid-page (a first Run Query or Preview, a re-read) from throwing
    // the page back to the top (tests/unit/components/virtualizer-initial-offset.test.ts).
    initialOffset: () => scrollRef.current?.scrollTop ?? 0,
    estimateSize: () => 52,
    overscan: 10,
    measureElement: (el) => el.getBoundingClientRect().height,
  });

  // A switch to the card view and back keeps the list's place.
  useListPositionMemory({
    memory: positionMemory,
    listId,
    getScrollElement: () => scrollRef.current,
    indexAtOffset: (offset) => virtualizer.getVirtualItemForOffset(offset)?.index ?? -1,
    keyAt: (index) => items[index]?.id,
    indexOfKey: (key) => items.findIndex((a) => a.id === key),
    scrollBoxToIndex: (index) => virtualizer.scrollToIndex(index, { align: "center" }),
  });

  const virtualRows = virtualizer.getVirtualItems();
  const paddingTop = virtualRows.length > 0 ? virtualRows[0].start : 0;
  // Before the box is measured no row is in range: the spacer then stands for
  // the whole list, so the table never draws 0px tall for a render (a phone,
  // where the box grows with the list and the page scrolls, would be clamped
  // to its top when the table mounts).
  const paddingBottom =
    virtualRows.length > 0
      ? virtualizer.getTotalSize() - virtualRows[virtualRows.length - 1].end
      : virtualizer.getTotalSize();

  return (
    <div className="rounded-lg border">
      <div ref={scrollRef} className="md:max-h-[60dvh] overflow-auto">
        <table className="w-full caption-bottom text-sm">
          <thead className="sticky top-0 z-10 bg-background">
            <tr className="border-b bg-muted/50">
              <th className="h-10 px-4 text-left align-middle font-mono text-[11px] uppercase tracking-[0.08em] text-faint">Title</th>
              <th className="h-10 px-4 text-left align-middle font-mono text-[11px] uppercase tracking-[0.08em] text-faint">Size</th>
              <th className="h-10 px-4 text-left align-middle font-mono text-[11px] uppercase tracking-[0.08em] text-faint">Action</th>
              <th className="h-10 px-4 text-left align-middle font-mono text-[11px] uppercase tracking-[0.08em] text-faint">{isPending ? "Scheduled" : "Date"}</th>
              <th className="h-10 px-4 text-left align-middle font-mono text-[11px] uppercase tracking-[0.08em] text-faint">Status</th>
              {isPending && <th className="h-10 px-4 w-30 text-left align-middle font-mono text-[11px] uppercase tracking-[0.08em] text-faint" />}
              {!isPending && items.some((a) => a.status === "FAILED") && (
                <th className="h-10 px-4 w-12 text-left align-middle font-mono text-[11px] uppercase tracking-[0.08em] text-faint" />
              )}
            </tr>
          </thead>
          <tbody className="[&_tr:last-child]:border-0">
            {paddingTop > 0 && (
              <tr aria-hidden="true"><td style={{ height: paddingTop }} /></tr>
            )}
            {virtualRows.map((virtualRow) => {
              const action = items[virtualRow.index];
              const hasMediaItem = action.mediaItem.id !== null;
              const itemKey = hasMediaItem ? `${ruleSetId}:${action.mediaItem.id}` : "";
              const isItemExecuting = hasMediaItem && executingItems.has(itemKey);
              const heldReason = isActionHeld(hold, action) ? holdReasonOf(hold) : null;

              const tableRow = (
                <tr
                  key={action.id}
                  ref={virtualizer.measureElement}
                  data-index={virtualRow.index}
                  className={rowSurfaceClass({ index: virtualRow.index, interactive: hasMediaItem })}
                  onClick={hasMediaItem ? () => onItemClick(action) : undefined}
                >
                  <td className="p-4 align-middle">
                    <div>
                      <p className="font-medium inline-flex items-center gap-1.5">
                        {hasMediaItem && exceptedItemIds.has(action.mediaItem.id!) && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <ShieldOff className="h-3.5 w-3.5 text-excluded shrink-0" />
                            </TooltipTrigger>
                            <TooltipContent>Excluded from lifecycle actions</TooltipContent>
                          </Tooltip>
                        )}
                        {action.mediaItem.title}
                      </p>
                      {action.mediaItem.parentTitle && (
                        <p className="text-xs text-muted-foreground">
                          {action.mediaItem.parentTitle}
                        </p>
                      )}
                    </div>
                  </td>
                  <td className="p-4 align-middle text-sm text-muted-foreground">
                    {action.mediaItem.fileSize ? formatFileSize(action.mediaItem.fileSize) : "—"}
                  </td>
                  <td className="p-4 align-middle">
                    <div className="space-y-1">
                      <p className="text-sm">
                        {formatActionTypeLabel(action.actionType, action.targetQualityProfileId)}
                      </p>
                      {action.addImportExclusion && (
                        <ColorChip className="bg-muted/40 text-muted-foreground">+ List exclusion</ColorChip>
                      )}
                      {action.addArrTags?.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {action.addArrTags.map((tag) => (
                            <ColorChip
                              key={tag}
                              className="bg-green/20 text-green border-green/30"
                            >
                              +{tag}
                            </ColorChip>
                          ))}
                        </div>
                      )}
                      {action.removeArrTags?.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {action.removeArrTags.map((tag) => (
                            <ColorChip
                              key={tag}
                              className="bg-red/20 text-red border-red/30"
                            >
                              -{tag}
                            </ColorChip>
                          ))}
                        </div>
                      )}
                    </div>
                  </td>
                  <td className="p-4 align-middle text-sm">
                    {new Date(action.executedAt ?? action.scheduledFor).toLocaleDateString()}
                    <br />
                    <span className="text-xs text-muted-foreground">
                      {new Date(action.executedAt ?? action.scheduledFor).toLocaleTimeString()}
                    </span>
                    {action.estimated && (
                      <p className="text-[10px] text-muted-foreground/60 mt-0.5">
                        (estimated)
                      </p>
                    )}
                  </td>
                  <td className="p-4 align-middle">
                    <div className="flex flex-wrap items-center gap-1">
                      <ColorChip
                        className={STATUS_COLORS[action.status] || "bg-muted text-muted-foreground"}
                      >
                        {STATUS_LABELS[action.status] ?? action.status}
                      </ColorChip>
                      {heldReason && <HeldChip reason={heldReason} />}
                    </div>
                    {action.error && (
                      <div className="mt-1 max-w-64">
                        <p
                          className={`text-xs text-red ${expandedErrors.has(action.id) ? "whitespace-pre-wrap wrap-break-word" : "truncate"}`}
                        >
                          {action.error}
                        </p>
                        {action.error.length > 40 && (
                          <button
                            className="text-[10px] text-muted-foreground hover:text-foreground mt-0.5"
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleError(action.id);
                            }}
                          >
                            {expandedErrors.has(action.id) ? "Show less" : "Show more"}
                          </button>
                        )}
                      </div>
                    )}
                  </td>
                  {isPending && (
                    <td className="p-4 align-middle">
                      <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                        <ExecuteNowButton
                          heldReason={heldReason}
                          executing={isItemExecuting}
                          disabled={!hasMediaItem}
                          onExecute={() => hasMediaItem && onExecuteItem(ruleSetId, action.mediaItem.id!)}
                        />
                        <LoadingButton
                          variant="ghost"
                          size="icon"
                          onClick={() => onExclude(action)}
                          disabled={!hasMediaItem}
                          loading={hasMediaItem && excludingItems.has(action.mediaItem.id!)}
                          icon={ShieldOff}
                          iconClassName="h-4 w-4 text-excluded"
                          title="Exclude from lifecycle actions"
                        />
                      </div>
                    </td>
                  )}
                  {!isPending && !action.estimated && action.status === "FAILED" && (
                    <td className="p-4 align-middle">
                      <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                        {action.status === "FAILED" && !isDeletedRuleSet && hasMediaItem && (
                          <RetryActionButton
                            heldReason={heldReason}
                            retrying={retryingItems.has(action.id)}
                            onRetry={() => onRetryAction(action)}
                          />
                        )}
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => onRemoveAction(action.id)}
                          title="Remove from list"
                        >
                          <XCircle className="h-4 w-4 text-muted-foreground hover:text-destructive" />
                        </Button>
                      </div>
                    </td>
                  )}
                </tr>
              );

              if (!hasMediaItem) return tableRow;

              return (
                <HoverCard key={action.id} openDelay={400} closeDelay={150}>
                  <HoverCardTrigger asChild>
                    {tableRow}
                  </HoverCardTrigger>
                  <HoverCardContent side="bottom" align="start" sideOffset={4} className="w-72 p-0 duration-200">
                    {actionHoverContent(action.mediaItem, true)}
                  </HoverCardContent>
                </HoverCard>
              );
            })}
            {paddingBottom > 0 && (
              <tr aria-hidden="true"><td style={{ height: paddingBottom }} /></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ---------- Card grid for a single group ---------- */

const actionKey = (action: ActionItem) => action.id;

interface PendingActionCardProps {
  action: ActionItem;
  isMusic: boolean;
  isMovie: boolean;
  priority: boolean;
  excepted: boolean;
  /** Why the action's rule set holds it, or null (`isActionHeld`, `holdReasonOf`). */
  heldReason: string | null;
  onItemClick: (action: ActionItem) => void;
  getHex: (category: ChipColorCategory, value: string) => string;
}

/**
 * One action's card, memoised on what it shows: the grid re-renders on every
 * virtualizer range change, and the card's metadata and hover content are
 * new elements each time.
 */
const PendingActionCard = memo(function PendingActionCard({
  action,
  isMusic,
  isMovie,
  priority,
  excepted,
  heldReason,
  onItemClick,
  getHex,
}: PendingActionCardProps) {
  const mi = action.mediaItem;
  // An action whose item has since been deleted keeps its card, as it keeps
  // its table row: no artwork and no detail panel to open.
  const hasMediaItem = mi.id !== null;
  return (
    <div className="relative">
      {excepted && (
        <Tooltip>
          <TooltipTrigger asChild>
            <div className="absolute top-2 left-2 z-20 h-6 w-6 rounded-md bg-excluded/90 backdrop-blur-sm flex items-center justify-center">
              <ShieldOff className="h-3.5 w-3.5 text-background" />
            </div>
          </TooltipTrigger>
          <TooltipContent>Excluded from lifecycle actions</TooltipContent>
        </Tooltip>
      )}
      <MediaCard
        imageUrl={hasMediaItem ? `/api/media/${mi.id}/image${!isMovie ? "?type=parent" : ""}` : null}
        title={actionItemTitle(mi)}
        fallbackIcon={isMovie ? "movie" : isMusic ? "music" : "series"}
        aspectRatio={isMusic ? "square" : "poster"}
        priority={priority}
        prefetchMediaId={mi.id ?? undefined}
        onClick={hasMediaItem ? () => onItemClick(action) : undefined}
        hoverContent={actionHoverContent(mi, false)}
        metadata={
          <MetadataLine>
            {mi.year && <span>{mi.year}</span>}
            {formatDuration(mi.duration ?? null) && <span>{formatDuration(mi.duration ?? null)}</span>}
            {formatFileSize(mi.fileSize ?? null) && <span>{formatFileSize(mi.fileSize ?? null)}</span>}
          </MetadataLine>
        }
        qualityBar={
          // A grouped row's own values are one episode's or track's.
          mi.matchedEpisodes ? undefined : qualitySegments(qualityChips(mi, isMusic ? "music" : "video"), getHex)
        }
        badges={
          <>
            <ColorChip className={STATUS_COLORS[action.status] || "bg-muted text-muted-foreground"}>
              {STATUS_LABELS[action.status] ?? action.status}
            </ColorChip>
            {heldReason && <HeldChip reason={heldReason} />}
          </>
        }
      />
    </div>
  );
});

function PendingActionCardGrid({
  items,
  ruleSetType,
  hold,
  onItemClick,
  exceptedItemIds,
  positionMemory,
  listId,
}: {
  items: ActionItem[];
  ruleSetType: string;
  /** The group's rule set: its held cards carry the Held chip. */
  hold: HoldingRuleSet;
  /** Stable: the cards are memoised on it. */
  onItemClick: (action: ActionItem) => void;
  exceptedItemIds: ReadonlySet<string>;
  /** The page's list positions, shared with the table view (`useListPositionMemory`). */
  positionMemory: ListPositionMemory;
  listId: string;
}) {
  const { columns } = useCardSize();
  const { getHex } = useChipColors();
  const isMusic = ruleSetType === "MUSIC";
  const isMovie = ruleSetType === "MOVIE";

  const grid = useVirtualPosterGrid({
    count: items.length,
    columns,
    aspect: isMusic ? SQUARE_ASPECT : POSTER_ASPECT,
    contentHeight: LIBRARY_CARD_CONTENT_HEIGHT,
    scrollElement: "own",
    overscan: 5,
  });

  // A switch to the table view and back keeps the list's place.
  useListPositionMemory({
    memory: positionMemory,
    listId,
    getScrollElement: () => grid.scrollElement,
    ready: grid.scrollElement !== null,
    indexAtOffset: grid.indexAtOffset,
    keyAt: (index) => items[index]?.id,
    indexOfKey: (key) => items.findIndex((a) => a.id === key),
    scrollBoxToIndex: (index) => grid.scrollToIndex(index),
  });

  const heldReason = holdReasonOf(hold);
  const renderCard = useCallback(
    (action: ActionItem, { priority }: GridCardContext) => (
      <PendingActionCard
        action={action}
        isMusic={isMusic}
        isMovie={isMovie}
        priority={priority}
        excepted={action.mediaItem.id !== null && exceptedItemIds.has(action.mediaItem.id)}
        heldReason={heldReason && isActionHeld(hold, action) ? heldReason : null}
        onItemClick={onItemClick}
        getHex={getHex}
      />
    ),
    [isMusic, isMovie, exceptedItemIds, hold, heldReason, onItemClick, getHex],
  );

  return (
    <VirtualCardGrid
      grid={grid}
      items={items}
      getKey={actionKey}
      renderItem={renderCard}
      className="md:max-h-[60dvh] overflow-y-auto"
    />
  );
}

/* ---------- Main page ---------- */

const ruleSetOfGroup = (g: RuleSetGroup) => g.ruleSet;
const itemsOfGroup = (g: RuleSetGroup) => g.items;
/** What the search box reads of an action: its item's titles and year, and its error. */
const actionSearchFields = (action: ActionItem): SearchField[] => [
  action.mediaItem.title,
  action.mediaItem.parentTitle,
  action.mediaItem.year,
  action.error,
];

// Detection is what CREATES pending actions — and releases a rule set's held
// ones (`actionsHeldSince`), which the listing then reports unheld — and an
// execute removes them and moves the deletion stats: the listing and the stats
// card above it re-read on both, so the two halves of this page never disagree.
const PENDING_EVENTS = ["lifecycle:action-executed", "lifecycle:detection-completed"] as const;

/** What an Execute answers (`POST /api/lifecycle/actions/execute`). */
interface ExecuteAnswer extends ActionRunDetails {
  /** Why the run stopped before the rest (the rule set changed while it ran). */
  stopped?: string;
}

/** A running Execute's progress bars on its rule set's card: Execute All's, then each row's. */
function ExecuteProgressBanner({ runs }: { runs: Array<{ key: string; label: string; state: ProgressState }> }) {
  if (runs.length === 0) return null;
  return (
    <div className="space-y-3">
      {runs.map((run) => (
        <div key={run.key} className="space-y-1">
          <p className="truncate text-xs text-muted-foreground">{run.label}</p>
          {run.state.phases.length > 0 ? (
            <QueryProgress state={run.state} />
          ) : (
            <p className="flex items-center gap-2 text-sm text-foreground/90">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" aria-hidden="true" />
              Starting…
            </p>
          )}
        </div>
      ))}
    </div>
  );
}

/**
 * A rule set's last Execute All on its card: green only when it ran cleanly;
 * amber with the summary when an item failed, a member was left alone or the
 * run stopped — a button reopening the details when there are reasons to list.
 */
function ExecuteResultChip({
  result,
  onShowDetails,
}: {
  result: { report: ActionResultReport | null; error: string | null };
  onShowDetails: (report: ActionResultReport) => void;
}) {
  const { report, error } = result;
  if (!report) {
    return (
      <span className="flex items-center gap-1 text-xs text-red" title={error ?? undefined}>
        <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
        Not executed
      </span>
    );
  }
  if (!actionResultHasProblems(report) && !report.note) {
    return (
      <span className="flex items-center gap-1 text-xs text-green">
        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
        {report.executed} executed
      </span>
    );
  }
  const label = (
    <>
      <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
      {summarizeActionResult(report)}
      {report.note ? " — stopped" : ""}
    </>
  );
  return hasActionResultDetails(report) ? (
    <button
      type="button"
      className="flex items-center gap-1 text-xs text-amber hover:underline"
      title={report.note ?? "View the reasons"}
      onClick={() => onShowDetails(report)}
    >
      {label}
    </button>
  ) : (
    <span className="flex items-center gap-1 text-xs text-amber" title={report.note}>
      {label}
    </span>
  );
}

/** The execute route's announcement of the run this page asked for. */
const isOwnExecute = (result: { executed?: unknown; failed?: unknown }) => (data: Record<string, unknown>) =>
  data.manual === true && data.executed === result.executed && data.failed === result.failed;

export default function PendingActionsPage() {
  const [groups, setGroups] = useState<RuleSetGroup[]>([]);
  const { tab: mediaTypeTab, setTab: setMediaTypeTab, filtered: filteredGroups } =
    useRuleSetTypeFilter(groups, ruleSetOfGroup);
  const [loading, setLoading] = useState(true);
  const { health: integrationsHealth } = useIntegrationsHealth();
  const arrInstanceIds = useMemo<readonly string[]>(
    () => Array.from(new Set(
      groups
        .map((g) => g.ruleSet.arrInstanceId)
        .filter((id): id is string => !!id),
    )),
    [groups],
  );
  const [statusFilter, setStatusFilter] = useState("PENDING");
  const [viewMode, setViewMode] = useState<"table" | "cards">("table");
  // Each rule set's place in its list, carried across a table/cards switch.
  const [listPositions] = useState<ListPositionMemory>(() => new Map());
  const { size: cardSize, setSize: setCardSize } = useCardSize();
  const [expandedRules, { toggle: toggleExpand }] = useSetState<string>();
  const search = useGroupSearch(expandedRules, toggleExpand);
  const shownGroups = useMemo(
    () => searchGroups(filteredGroups, search.terms, itemsOfGroup, actionSearchFields),
    [filteredGroups, search.terms],
  );
  const [executingRules, executingRuleActions] = useSetState<string>();
  const [executingItems, executingItemActions] = useSetState<string>();
  // Each rule set's last Execute All: what ran, every failure and every member
  // left alone (the card's result chip reopens the details), or why it was
  // refused.
  const [executeResults, setExecuteResults] = useState<Record<string, { report: ActionResultReport | null; error: string | null }>>({});
  // Each running Execute's progress, by rule set id (Execute All) or
  // `ruleSetId:mediaItemId` (a row's), shown on its rule set's card.
  const [executeProgress, setExecuteProgress] = useState<Record<string, { label: string; state: ProgressState }>>({});
  // Each failed item and each episode or track left alone, opened from the
  // completion toast.
  const { showDetails: showActionResult, dialog: actionResultDialog } = useActionResultDialog();
  const [confirmExecuteRuleSetId, setConfirmExecuteRuleSetId] = useState<string | null>(null);

  const detailPanel = useMediaDetailPanel();

  // Deletion stats
  const [deletionStats, setDeletionStats] = useState<{
    totalBytesDeleted: string;
    actionCount: number;
    pendingBytes: string;
    pendingCount: number;
    byRuleSet: Array<{
      ruleSetId: string | null;
      ruleSetName: string;
      ruleSetType: string | null;
      deleted: boolean;
      deletedBytes: string;
      deletedCount: number;
      pendingBytes: string;
      pendingCount: number;
    }>;
    resetAt: string | null;
  } | null>(null);
  const [resettingStats, setResettingStats] = useState(false);
  const [confirmResetStats, setConfirmResetStats] = useState(false);

  const fetchDeletionStats = useCallback(async () => {
    try {
      const response = await fetch("/api/lifecycle/stats");
      if (response.ok) {
        const data = await response.json();
        setDeletionStats(data);
      }
    } catch {
      // Non-critical — don't block the page
    }
  }, []);

  useEffect(() => {
    // Fetch-on-mount: the loading state it sets is the effect's purpose.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchDeletionStats();
  }, [fetchDeletionStats]);

  const handleResetStats = async () => {
    setResettingStats(true);
    try {
      const response = await fetch("/api/lifecycle/stats/reset", { method: "POST" });
      if (response.ok) {
        await fetchDeletionStats();
        toast.success("Deletion stats reset");
      } else {
        toast.error("Failed to reset stats");
      }
    } catch {
      toast.error("Failed to reset stats");
    } finally {
      setResettingStats(false);
      setConfirmResetStats(false);
    }
  };

  // Per-rule-set stats lookup
  const ruleSetStatsMap = useMemo(() => {
    const map = new Map<string, { deletedBytes: string; deletedCount: number; pendingBytes: string; pendingCount: number }>();
    if (!deletionStats?.byRuleSet) return map;
    for (const rs of deletionStats.byRuleSet) {
      if (rs.ruleSetId) {
        map.set(rs.ruleSetId, rs);
      }
    }
    return map;
  }, [deletionStats]);

  // Only the latest request may write. The Pending listing is the slow one
  // (it estimates rows for matches without an action), so switching to
  // Completed while it loads would let it land second and fill the Completed tab
  // with pending rows — without their Execute buttons, which follow the tab.
  const actionsReqToken = useRef(0);
  // The status tab whose listing is on screen. Re-reading it (after an
  // Execute, a removal, a realtime event) keeps the rows mounted while the
  // request runs: the spinner unmounts the list, which drops the page's and
  // each rule set's scroll position back to the top. Only the first load and
  // a tab switch show it.
  const shownStatusRef = useRef<string | null>(null);
  // A tab whose listing could not be read: shown as that, not as an empty tab.
  const [listError, setListError] = useState(false);
  const fetchActions = useCallback(async () => {
    const token = ++actionsReqToken.current;
    const quiet = shownStatusRef.current === statusFilter;
    if (!quiet) setLoading(true);
    try {
      const params = new URLSearchParams({ status: statusFilter });
      const response = await fetch(`/api/lifecycle/actions?${params}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (token !== actionsReqToken.current) return;
      setGroups(data.groups || []);
      setListError(false);
      shownStatusRef.current = statusFilter;
    } catch (error) {
      console.error("Failed to fetch actions:", error);
      // A failed re-read leaves the rows on screen. A failed read of another
      // tab must not leave the previous tab's rows under its name (Pending
      // rows with no Execute on Completed), nor claim the tab is empty.
      if (token === actionsReqToken.current && !quiet) {
        setGroups([]);
        setListError(true);
        shownStatusRef.current = null;
      }
    } finally {
      if (token === actionsReqToken.current) setLoading(false);
    }
  }, [statusFilter]);

  const refreshPage = useCallback(
    () => Promise.all([fetchActions(), fetchDeletionStats()]),
    [fetchActions, fetchDeletionStats],
  );
  const pageRefetch = useRealtimeRefetch(PENDING_EVENTS, refreshPage);

  useEffect(() => {
    // Fetch-on-mount (and on a status tab change): the loading state it sets
    // is the effect's purpose.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchActions();
  }, [fetchActions]);

  const removeAction = async (id: string) => {
    try {
      const response = await fetch(`/api/lifecycle/actions/${id}`, { method: "DELETE" });
      if (!response.ok) {
        toast.error("Failed to remove action");
        return;
      }
      await fetchActions();
      void fetchDeletionStats();
      toast.success("Action removed");
    } catch (error) {
      console.error("Failed to remove action:", error);
      toast.error("Failed to remove action");
    }
  };

  const [confirmRetryAction, setConfirmRetryAction] = useState<ActionItem | null>(null);
  const [retrySkipTitle, setRetrySkipTitle] = useState(false);

  const retryAction = async (action: ActionItem) => {
    // If it's a title mismatch error, show confirmation dialog with skip option
    setConfirmRetryAction(action);
    setRetrySkipTitle(false);
  };

  const executeRetry = async () => {
    const action = confirmRetryAction;
    if (!action) return;
    setConfirmRetryAction(null);

    retryingActions.add(action.id);
    try {
      const params = retrySkipTitle ? "?skipTitleValidation=true" : "";
      const response = await fetch(`/api/lifecycle/actions/${action.id}${params}`, { method: "POST" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.failed > 0) {
        toast.error("Retry failed", {
          description: data.errors?.join("\n") || data.error,
        });
      } else {
        toast.success("Action executed", { description: action.mediaItem.title });
      }
      await fetchActions();
      void fetchDeletionStats();
    } catch (error) {
      console.error("Failed to retry action:", error);
      toast.error("Retry failed");
    } finally {
      retryingActions.remove(action.id);
    }
  };

  // Execute All and a row's Execute re-read the listing and the stats when
  // they answer. The route announces a run that executed or failed anything
  // with `lifecycle:action-executed`, whose re-read is the one kept when it
  // reaches the page (`useRealtimeRefetch`); a refusal re-reads at once.
  /**
   * One Execute (Execute All, or a row's), its progress streamed into
   * `executeProgress[progressKey]` while it runs. Refusals answer as an error
   * (the route's 4xx before the run, or the stream's error during it).
   */
  const runExecute = async (
    progressKey: string,
    label: string,
    body: { ruleSetId: string; mediaItemIds?: string[] },
  ): Promise<{ ok: true; data: ExecuteAnswer } | { ok: false; error: string }> => {
    setExecuteProgress((prev) => ({ ...prev, [progressKey]: { label, state: EMPTY_PROGRESS } }));
    try {
      const response = await fetch("/api/lifecycle/actions/execute?stream=1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await consumeProgressStream<ExecuteAnswer>(response, (update) =>
        setExecuteProgress((prev) =>
          prev[progressKey]
            ? { ...prev, [progressKey]: { label, state: applyProgressUpdate(prev[progressKey].state, update) } }
            : prev,
        ),
      );
      return { ok: true, data };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      setExecuteProgress((prev) => {
        const next = { ...prev };
        delete next[progressKey];
        return next;
      });
    }
  };

  /** The members of a rule set's actions, as the results dialog names them. */
  const memberNounOf = (ruleSetId: string) => {
    const type = groups.find((g) => g.ruleSet.id === ruleSetId)?.ruleSet.type;
    return type === "SERIES" ? "episode" : type === "MUSIC" ? "track" : "item";
  };

  // Execute All and a row's Execute re-read the listing and the stats when
  // they answer. The route announces a run that executed or failed anything
  // with `lifecycle:action-executed`, whose re-read is the one kept when it
  // reaches the page (`useRealtimeRefetch`); a refusal re-reads at once.
  const executeAll = async (ruleSetId: string) => {
    setConfirmExecuteRuleSetId(null);
    // A held rule set's actions are skipped, and the hold is the rule set's:
    // nothing is left to send (the route would answer 409). Its button is
    // disabled; this covers a hold the listing reported while the dialog was open.
    const group = groups.find((g) => g.ruleSet.id === ruleSetId);
    const held = group ? heldActionCount(group) : 0;
    const heldReason = group ? holdReasonOf(group.ruleSet) : null;
    if (heldReason && held > 0) {
      toast.info(skippedHeldLabel(held), { description: heldReason });
      return;
    }
    executingRuleActions.add(ruleSetId);
    setExecuteResults((prev) => {
      const next = { ...prev };
      delete next[ruleSetId];
      return next;
    });
    const ticket = pageRefetch.begin();
    try {
      const answer = await runExecute(ruleSetId, "Execute All", { ruleSetId });
      if (answer.ok) {
        const data = answer.data;
        const report = { ...addActionResult(emptyActionResult(memberNounOf(ruleSetId)), data), note: data.stopped };
        setExecuteResults((prev) => ({ ...prev, [ruleSetId]: { report, error: null } }));
        // Green only when nothing failed, nothing was left alone and the run
        // was not stopped (the rule set changed while it ran) — one toast,
        // which otherwise opens every reason (View Details).
        if (data.executed > 0 || data.failed > 0 || data.stopped) {
          toastActionResult(report, showActionResult, { stopped: data.stopped });
        }
      } else {
        setExecuteResults((prev) => ({ ...prev, [ruleSetId]: { report: null, error: answer.error } }));
        toast.error(answer.error || "Failed to execute actions");
      }
      await ticket.settle({
        expectEvent: answer.ok && (answer.data.executed > 0 || answer.data.failed > 0),
        isOwn: isOwnExecute(answer.ok ? answer.data : {}),
      });
    } finally {
      ticket.cancel();
      executingRuleActions.remove(ruleSetId);
    }
  };

  const executeItem = async (ruleSetId: string, mediaItemId: string) => {
    const key = `${ruleSetId}:${mediaItemId}`;
    executingItemActions.add(key);
    const ticket = pageRefetch.begin();
    const title =
      groups.find((g) => g.ruleSet.id === ruleSetId)?.items.find((i) => i.mediaItem.id === mediaItemId)?.mediaItem.title ??
      "Execute";
    try {
      const answer = await runExecute(key, title, { ruleSetId, mediaItemIds: [mediaItemId] });
      if (!answer.ok) {
        toast.error(answer.error || "Failed to execute action");
      } else {
        toastActionResult(addActionResult(emptyActionResult(memberNounOf(ruleSetId)), answer.data), showActionResult, {
          stopped: answer.data.stopped,
        });
      }
      await ticket.settle({
        expectEvent: answer.ok && (answer.data.executed > 0 || answer.data.failed > 0),
        isOwn: isOwnExecute(answer.ok ? answer.data : {}),
      });
    } finally {
      ticket.cancel();
      executingItemActions.remove(key);
    }
  };

  // Which items have lifecycle exceptions, and filing new ones.
  const { exceptedIds: exceptedItemIds, excludingIds: excludingItems, exclude } =
    useLifecycleExceptions({ announce: true });
  const [retryingItems, retryingActions] = useSetState<string>();
  const [excludePromptAction, setExcludePromptAction] = useState<ActionItem | null>(null);

  const confirmExclude = async (action: ActionItem, reason: string) => {
    if (!action.mediaItem.id) return;
    // Filing an exception emits no event, so the page re-reads by itself.
    if (!(await exclude(action.mediaItem.id, { reason, label: action.mediaItem.title }))) return;
    await fetchActions();
    void fetchDeletionStats();
  };

  const excludeItem = (action: ActionItem) => {
    setExcludePromptAction(action);
  };

  const { open: openPanel } = detailPanel;
  const openDetailPanel = useCallback((action: ActionItem) => {
    if (!action.mediaItem.id) return;
    const mediaType = toDetailPanelMediaType(action.mediaItem.type);
    void openPanel({
      id: action.mediaItem.id,
      mediaType,
      group: groupOfRow(action.mediaItem),
      // A series action is named as its row names it — the show, or
      // "<Show> SxxExx" for an action on one episode — not by the episode it
      // is stored against.
      title: mediaType === "SERIES" ? action.mediaItem.title : undefined,
      label: action.mediaItem.parentTitle
        ? `${action.mediaItem.parentTitle} - ${action.mediaItem.title}`
        : action.mediaItem.title,
    });
  }, [openPanel]);

  const isPending = statusFilter === "PENDING";
  const confirmExecuteGroup = confirmExecuteRuleSetId
    ? groups.find((g) => g.ruleSet.id === confirmExecuteRuleSetId)
    : undefined;

  return (
    <TooltipProvider>
      <div className="p-4 sm:p-6 lg:p-8 overflow-auto h-full">
        <PageHeader
          className="mb-6"
          title="Pending Actions"
          description="Scheduled lifecycle actions awaiting execution, grouped by rule set."
        />

        {/* Integration connectivity warning — pending actions that depend on Arr will fail until reachable */}
        <div className="mb-6">
          <IntegrationUnreachableBanner
            health={integrationsHealth}
            hasArrRules={arrInstanceIds.length > 0}
            hasSeerrRules={false}
            arrInstanceIds={arrInstanceIds}
            subjectLabel="Pending actions"
          />
        </div>

        {/* Deletion stats banner */}
        {deletionStats && (deletionStats.actionCount > 0 || deletionStats.pendingCount > 0 || deletionStats.resetAt) && (
          <div className="flex items-center gap-4 mb-6 rounded-xl border bg-card px-4 py-3 shadow-[var(--shadow-card)]">
            <Trash2 className="h-4 w-4 text-muted-foreground shrink-0" />
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
              {deletionStats.pendingCount > 0 && (
                <>
                  <span>
                    <span className="font-medium text-amber">{formatFileSize(deletionStats.pendingBytes)}</span>
                    <span className="text-muted-foreground ml-1">pending</span>
                  </span>
                  <span className="hidden text-muted-foreground sm:inline">·</span>
                  <span>
                    <span className="font-medium text-amber">{deletionStats.pendingCount}</span>
                    <span className="text-muted-foreground ml-1">{deletionStats.pendingCount === 1 ? "action" : "actions"} queued</span>
                  </span>
                </>
              )}
              {deletionStats.pendingCount > 0 && deletionStats.actionCount > 0 && (
                <span className="hidden text-muted-foreground sm:inline">·</span>
              )}
              {deletionStats.actionCount > 0 && (
                <>
                  <span>
                    <span className="font-medium">{formatFileSize(deletionStats.totalBytesDeleted)}</span>
                    <span className="text-muted-foreground ml-1">deleted</span>
                  </span>
                  <span className="hidden text-muted-foreground sm:inline">·</span>
                  <span>
                    <span className="font-medium">{deletionStats.actionCount}</span>
                    <span className="text-muted-foreground ml-1">{deletionStats.actionCount === 1 ? "action" : "actions"} completed</span>
                  </span>
                </>
              )}
              {deletionStats.resetAt && (
                <>
                  <span className="hidden text-muted-foreground sm:inline">·</span>
                  <span className="text-xs text-muted-foreground">
                    since {new Date(deletionStats.resetAt).toLocaleDateString()}
                  </span>
                </>
              )}
            </div>
            <div className="ml-auto">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
                    onClick={(e) => { e.stopPropagation(); setConfirmResetStats(true); }}
                    disabled={resettingStats}
                  >
                    <RotateCcw className={`h-3.5 w-3.5 ${resettingStats ? "animate-spin" : ""}`} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Reset deletion stats</TooltipContent>
              </Tooltip>
            </div>
          </div>
        )}

        <TabNav tabs={LIFECYCLE_MEDIA_TYPE_TABS} activeTab={mediaTypeTab} onTabChange={setMediaTypeTab} className="mb-6" />

        {/* Status filter, search + view toggle */}
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <div className="flex flex-wrap gap-2">
            {STATUS_FILTERS.map((status) => (
              <Button
                key={status}
                variant={statusFilter === status ? "default" : "outline"}
                size="sm"
                onClick={() => setStatusFilter(status)}
              >
                {STATUS_LABELS[status] ?? status}
              </Button>
            ))}
          </div>
          {/* On a phone the search box shares its row with the view toggle,
              so the toolbar keeps the height it had without it and the first
              rule set's Execute All stays on screen (e2e/mobile-layout.spec.ts). */}
          <div className="flex w-full items-center gap-2 sm:w-auto">
            <ListSearchInput
              value={search.query}
              onChange={search.setQuery}
              placeholder="Search…"
              label="Search actions"
              className="min-w-0 flex-1 sm:w-72 sm:flex-none"
            />
            {viewMode === "cards" && <CardSizeControl size={cardSize} onChange={setCardSize} />}
            <div className="flex rounded-md border">
              <Button variant={viewMode === "table" ? "secondary" : "ghost"} size="icon" className="h-8 w-8 rounded-r-none" onClick={() => setViewMode("table")} aria-label="Table view" title="Table view"><TableProperties className="h-4 w-4" /></Button>
              <Button variant={viewMode === "cards" ? "secondary" : "ghost"} size="icon" className="h-8 w-8 rounded-l-none" onClick={() => setViewMode("cards")} aria-label="Card view" title="Card view"><LayoutGrid className="h-4 w-4" /></Button>
            </div>
          </div>
        </div>

        {loading ? (
          <div className="flex justify-center py-12">
            <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
          </div>
        ) : listError ? (
          <EmptyState
            icon={AlertTriangle}
            title="Couldn't load actions"
            description="The list could not be read. Try again in a moment."
            action={
              <Button variant="outline" size="sm" onClick={() => void fetchActions()}>
                <RotateCcw className="mr-2 h-4 w-4" />
                Retry
              </Button>
            }
          />
        ) : filteredGroups.length === 0 ? (
          <EmptyState
            icon={statusFilter === "FAILED" ? CheckCircle2 : Inbox}
            title={
              statusFilter === "FAILED"
                ? "No failed actions"
                : statusFilter === "COMPLETED"
                  ? "No completed actions yet"
                  : statusFilter === "PENDING"
                    ? "No pending actions"
                    : "No actions"
            }
            description={
              statusFilter === "FAILED"
                ? "Everything ran cleanly. Failed actions will appear here if any rule execution fails."
                : statusFilter === "COMPLETED"
                  ? "Completed actions will appear here once your rules start running."
                  : statusFilter === "PENDING"
                    ? "Lifecycle rules will queue up actions here when items match."
                    : "No actions matching this filter."
            }
          />
        ) : search.searching && shownGroups.length === 0 ? (
          <EmptyState
            icon={Search}
            title="No actions found"
            description={`Nothing matched "${search.query.trim()}".`}
          />
        ) : (
          <div className="space-y-4">
            {shownGroups.map(({ group, items }) => {
              const isExpanded = search.isExpanded(group.ruleSet.id);
              const isExecuting = executingRules.has(group.ruleSet.id);
              const result = executeResults[group.ruleSet.id];

              // Held since an edit changed what the rule set matches, or for
              // per-episode criteria at series scope: the rows it holds
              // (pending, failed) can't run until detection re-checks them, or
              // until the rule set is edited.
              const heldCount = heldActionCount(group);
              const heldReason = heldCount > 0 ? holdReasonOf(group.ruleSet) : null;

              // Per-rule deletion stats — contextual to active tab
              const rs = ruleSetStatsMap.get(group.ruleSet.id);
              const showPending = statusFilter === "PENDING" || statusFilter === "ALL";
              const showDeleted = statusFilter !== "PENDING";
              const stats =
                rs && ((showPending && rs.pendingCount > 0) || (showDeleted && rs.deletedCount > 0)) ? (
                  <div className="flex items-center gap-3 text-xs text-muted-foreground">
                    {showPending && rs.pendingCount > 0 && (
                      <span>
                        <span className="text-amber">{formatFileSize(rs.pendingBytes)}</span> pending
                      </span>
                    )}
                    {showDeleted && rs.deletedCount > 0 && (
                      <span>
                        {formatFileSize(rs.deletedBytes)} deleted ({rs.deletedCount})
                      </span>
                    )}
                  </div>
                ) : null;

              return (
                <RuleSetGroupCard
                  key={group.ruleSet.id}
                  ruleSet={group.ruleSet}
                  banner={
                    <ExecuteProgressBanner
                      runs={Object.entries(executeProgress)
                        .filter(([key]) => key === group.ruleSet.id || key.startsWith(`${group.ruleSet.id}:`))
                        .map(([key, run]) => ({ key, ...run }))}
                    />
                  }
                  countLabel={
                    search.searching
                      ? `${items.length} of ${group.count} item${group.count !== 1 ? "s" : ""}`
                      : `${group.count} item${group.count !== 1 ? "s" : ""}`
                  }
                  expanded={isExpanded}
                  onToggle={() => search.toggle(group.ruleSet.id)}
                  meta={
                    heldReason || group.ruleSet.wholeSeasons ? (
                      <>
                        {heldReason && <HeldChip reason={heldReason} />}
                        {group.ruleSet.wholeSeasons && <WholeSeasonsChip />}
                        {stats}
                      </>
                    ) : stats
                  }
                  actions={
                    // Execute All button (only for PENDING filter, not for deleted rule sets)
                    isPending && group.count > 0 && !group.ruleSet.deleted ? (
                      <div className="flex flex-wrap items-center gap-2">
                        {result && <ExecuteResultChip result={result} onShowDetails={showActionResult} />}
                        <ExecuteAllButton
                          held={heldCount}
                          heldReason={heldReason}
                          heldLabel={heldCountLabel(heldCount, group.ruleSet)}
                          executing={isExecuting}
                          onExecuteAll={() => setConfirmExecuteRuleSetId(group.ruleSet.id)}
                        />
                      </div>
                    ) : undefined
                  }
                >
                  {items.length > 0 ? (
                    viewMode === "table" ? (
                      <VirtualizedActionTable
                        items={items}
                        ruleSetId={group.ruleSet.id}
                        hold={group.ruleSet}
                        isPending={isPending}
                        executingItems={executingItems}
                        retryingItems={retryingItems}
                        excludingItems={excludingItems}
                        exceptedItemIds={exceptedItemIds}
                        onExecuteItem={executeItem}
                        onRemoveAction={removeAction}
                        onRetryAction={(action) => retryAction(action)}
                        onExclude={excludeItem}
                        onItemClick={openDetailPanel}
                        isDeletedRuleSet={group.ruleSet.deleted}
                        positionMemory={listPositions}
                        listId={`${statusFilter}:${group.ruleSet.id}`}
                      />
                    ) : (
                      <PendingActionCardGrid
                        items={items}
                        ruleSetType={group.ruleSet.type}
                        hold={group.ruleSet}
                        onItemClick={openDetailPanel}
                        exceptedItemIds={exceptedItemIds}
                        positionMemory={listPositions}
                        listId={`${statusFilter}:${group.ruleSet.id}`}
                      />
                    )
                  ) : (
                    <p className="flex items-center justify-center gap-2 py-4 text-sm text-muted-foreground">
                      <Inbox className="h-4 w-4" />
                      No items in this group.
                    </p>
                  )}
                </RuleSetGroupCard>
              );
            })}
          </div>
        )}

        {/* Execute All confirmation dialog */}
        {actionResultDialog}
        <ConfirmDialog
          open={!!confirmExecuteRuleSetId}
          onOpenChange={(open) => { if (!open) setConfirmExecuteRuleSetId(null); }}
          title="Execute All Actions"
          description={
            confirmExecuteGroup
              ? `This will immediately execute ${formatActionTypeLabel(confirmExecuteGroup.ruleSet.actionType ?? "DO_NOTHING", confirmExecuteGroup.ruleSet.targetQualityProfileId)} on ${confirmExecuteGroup.count} item${confirmExecuteGroup.count !== 1 ? "s" : ""} for "${confirmExecuteGroup.ruleSet.name}". This action cannot be undone.`
              : "Are you sure?"
          }
          confirmLabel="Execute"
          onConfirm={() => {
            if (confirmExecuteRuleSetId) void executeAll(confirmExecuteRuleSetId);
          }}
        />

        {/* Reset deletion stats confirmation */}
        <ConfirmDialog
          open={confirmResetStats}
          onOpenChange={setConfirmResetStats}
          title="Reset Deletion Stats"
          description="This will reset the deletion stats counter. Historical action records will not be affected — only the stats display will start counting from now."
          confirmLabel="Reset"
          pending={resettingStats}
          onConfirm={handleResetStats}
        />

        {/* Force retry confirmation dialog */}
        <ConfirmDialog
          open={!!confirmRetryAction}
          onOpenChange={(open) => { if (!open) setConfirmRetryAction(null); }}
          title="Force Retry Action"
          description={
            <>
              Retry {formatActionTypeLabel(confirmRetryAction?.actionType ?? "", confirmRetryAction?.targetQualityProfileId)} for &quot;{confirmRetryAction?.mediaItem.title}&quot;?
            </>
          }
          confirmLabel="Retry"
          onConfirm={() => {
            void executeRetry();
          }}
        >
          {confirmRetryAction?.error?.includes("title mismatch") && (() => {
            const arrTitleMatch = confirmRetryAction.error?.match(/Arr returned "([^"]+)"/);
            return (
              <div className="space-y-2">
                {arrTitleMatch && (
                  <p className="text-sm text-amber">
                    Arr title: &quot;{arrTitleMatch[1]}&quot;
                  </p>
                )}
                <label className="flex items-center gap-2 cursor-pointer">
                  <Checkbox
                    checked={retrySkipTitle}
                    onCheckedChange={(checked) => setRetrySkipTitle(checked === true)}
                  />
                  <span className="text-sm">Skip title validation check</span>
                </label>
              </div>
            );
          })()}
        </ConfirmDialog>
      </div>

      {detailPanel.panelProps && <MediaDetailSidePanel {...detailPanel.panelProps} />}

      <ExcludeReasonDialog
        itemLabel={excludePromptAction ? actionItemTitle(excludePromptAction.mediaItem) : null}
        onCancel={() => setExcludePromptAction(null)}
        onConfirm={(reason) => {
          const action = excludePromptAction;
          setExcludePromptAction(null);
          if (action) void confirmExclude(action, reason);
        }}
      />
    </TooltipProvider>
  );
}
