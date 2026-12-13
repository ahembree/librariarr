"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { cn } from "@/lib/utils";
import {
  audioCodecChipLabel,
  audioProfileChipLabel,
  dynamicRangeChipLabel,
  resolutionChipLabel,
} from "@/lib/media/quality-chips";
import { detectStreamAudioProfile, detectStreamDynamicRange } from "@/lib/rules/stream-detection";
import { QualityChip } from "@/components/quality-chips";
import type { ChipColorCategory } from "@/lib/theme/chip-colors";
import { ColorChip } from "@/components/color-chip";
import { Separator } from "@/components/ui/separator";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Loader2, ChevronDown, ChevronRight, Database, History, FileText, Play, Monitor, Volume2, Subtitles, Users } from "lucide-react";
import {
  Carousel,
  CarouselContent,
  CarouselItem,
  CarouselNext,
  CarouselPrevious,
  type CarouselApi,
} from "@/components/ui/carousel";
import { IntegrationsSection } from "@/components/integrations-section";
import { ServerChips } from "@/components/server-chips";
import { formatFileSize, formatDuration, formatDate, formatDateOnly, formatRelativeDate } from "@/lib/format";
import { SERVER_TYPE_STYLES, DEFAULT_SERVER_STYLE } from "@/lib/server-styles";
import { FadeImage } from "@/components/fade-image";
import { CountUp, countUpParts } from "@/components/count-up";
import type { MediaItemWithRelations } from "@/lib/types";
import { detailPrefetch, mediaRecordUrl } from "@/lib/media/detail-prefetch";
import { UserAvatar, mediaServerAvatarUrl } from "@/components/user-avatar";

/** The detected range, or the stream's own value when it names none. */
function streamRangeLabel(raw: string, detected: string): string {
  return detected === "SDR" && raw.trim().toUpperCase() !== "SDR" ? raw.trim() : detected;
}

/** A detail row's value as a quality chip, or "-" when there is none. */
function chipValue(category: ChipColorCategory, label: string | null, raw?: string | null) {
  if (!label) return "-";
  return (
    <QualityChip
      chip={{ category, label }}
      title={raw && raw !== label ? raw : undefined}
    />
  );
}

/** A formatted figure that counts up within its own unit, or the text as it is. */
function countUpText(text: string): React.ReactNode {
  const parts = countUpParts(text);
  return parts ? <CountUp value={parts.value} format={parts.format} /> : text;
}

/** One figure in the side column's at-a-glance grid. */
function StatTile({ label, value, tone, title }: { label: string; value: React.ReactNode; tone?: string; title?: string }) {
  return (
    <div className="bg-card px-4 py-3.5" title={title}>
      <div className="eyebrow">{label}</div>
      <div className={cn("mt-1 truncate font-display text-xl font-semibold tabular-nums", tone)}>{value}</div>
    </div>
  );
}

function DetailRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-border/30 py-1.5 last:border-0">
      <span className="eyebrow shrink-0">{label}</span>
      <span className="text-right font-mono text-[12.5px] text-foreground">{value}</span>
    </div>
  );
}

/** Recursively renders metadata values: arrays as collapsible lists, objects as key/value pairs, primitives as text. */
function MetadataValue({ value, depth = 0 }: { value: unknown; depth?: number }) {
  if (value == null || value === "") return <span className="text-xs text-muted-foreground">-</span>;

  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="text-xs text-muted-foreground">-</span>;
    const isPrimitive = value.every((v) => typeof v !== "object" || v === null);
    return (
      <div className={cn("space-y-0.5", !isPrimitive && "space-y-1")}>
        {isPrimitive
          ? value.map((item, i) => (
              <div key={i} className="text-xs font-medium">{String(item)}</div>
            ))
          : value.map((item, i) => (
              <MetadataArrayItem key={i} index={i} value={item} depth={depth} />
            ))}
      </div>
    );
  }

  if (typeof value === "object") {
    return (
      <div className={cn("space-y-0.5", depth > 0 && "pl-3 border-l border-border/40")}>
        {Object.entries(value as Record<string, unknown>).map(([k, v]) => {
          if (v == null || v === "") return null;
          return <MetadataEntry key={k} label={k} value={v} depth={depth + 1} />;
        })}
      </div>
    );
  }

  return <span className="font-medium text-right break-all text-xs">{String(value)}</span>;
}

/** A single item in a metadata array, rendered as a collapsible when complex. */
function MetadataArrayItem({ index, value, depth }: { index: number; value: unknown; depth: number }) {
  const [open, setOpen] = useState(false);

  // Primitive items render inline
  if (typeof value !== "object" || value === null) {
    return <span className="font-medium text-xs">{String(value)}</span>;
  }

  // For objects, create a summary label from the first string field
  const entries = Object.entries(value as Record<string, unknown>);
  const preview = entries.find(([, v]) => typeof v === "string")?.[1] as string | undefined;
  const label = preview ? preview.slice(0, 40) + (preview.length > 40 ? "..." : "") : `Item ${index + 1}`;

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger asChild>
        <button className="flex w-full items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors py-0.5">
          {open ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
          <span className="truncate font-mono">{label}</span>
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="ml-4 mt-0.5">
          <MetadataValue value={value} depth={depth + 1} />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** A single metadata key/value row. Arrays and objects expand recursively; lists are always collapsible. */
function MetadataEntry({ label, value, depth = 0 }: { label: string; value: unknown; depth?: number }) {
  const [open, setOpen] = useState(false);

  // Arrays: always collapsible, collapsed by default
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return (
        <div className="flex justify-between gap-4 py-1 border-b border-border/50 last:border-0">
          <span className="text-muted-foreground shrink-0 font-mono text-xs">{label}</span>
          <span className="text-xs text-muted-foreground">-</span>
        </div>
      );
    }
    return (
      <div className="py-1 border-b border-border/50 last:border-0">
        <Collapsible open={open} onOpenChange={setOpen}>
          <CollapsibleTrigger asChild>
            <button className="flex w-full items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors">
              {open ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
              <span className="font-mono">{label}</span>
              <span className="text-muted-foreground/60">({value.length})</span>
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="ml-4 mt-1">
              <MetadataValue value={value} depth={depth} />
            </div>
          </CollapsibleContent>
        </Collapsible>
      </div>
    );
  }

  // Objects: render nested key/value pairs
  if (typeof value === "object" && value !== null) {
    return (
      <div className="py-1 border-b border-border/50 last:border-0">
        <span className="text-muted-foreground font-mono text-xs">{label}</span>
        <div className="mt-0.5">
          <MetadataValue value={value} depth={depth} />
        </div>
      </div>
    );
  }

  // Primitive: inline row
  return (
    <div className="flex justify-between gap-4 py-1 border-b border-border/50 last:border-0">
      <span className="text-muted-foreground shrink-0 font-mono text-xs">{label}</span>
      <span className="font-medium text-right break-all text-xs">{String(value ?? "-")}</span>
    </div>
  );
}

interface WatchHistoryEntry {
  username: string;
  playCount: number;
  lastPlayedAt: string | null;
}

interface ServerHistoryEntry {
  serverId: string;
  serverName: string;
  serverType: string;
  users: WatchHistoryEntry[];
}

interface MediaDetailContentProps {
  item: MediaItemWithRelations;
  /** Extra content rendered before the standard sections (e.g. horizontal lists) */
  children?: React.ReactNode;
  /** Hide video section (for music) */
  hideVideo?: boolean;
  /** Compact mode for side panel: 1-column grid, smaller cast, collapsed cards */
  compact?: boolean;
  /** Optional matched criteria section rendered above cast */
  matchedCriteriaSection?: React.ReactNode;
  /** When true, this is a series/artist aggregate — skip episode-level detail fetches */
  isAggregate?: boolean;
  /**
   * Replaces the built-in Watch/Listen History card (the per-user aggregate
   * fetched live from `/api/media/[id]/history`), whose fetch is then skipped.
   * The episode page passes the per-play `SeriesWatchHistory` card here, so an
   * episode has one history section instead of two views of the same plays.
   */
  historySection?: React.ReactNode;
  /**
   * `item` is the full record from `/api/media/[id]` (streams included), so
   * the detail fetch is skipped. The movie, episode and track pages load that
   * record themselves; fetched a second time here, it would put the streams
   * and credits one round trip later.
   */
  detailLoaded?: boolean;
  /**
   * The `/api/media/[id]` record the caller already loaded, exactly as the
   * route sent it: the "All Database Metadata" section shows it without
   * fetching the same record again. (A record this component fetched itself
   * is used the same way.)
   */
  record?: MediaItemWithRelations | null;
}

export function MediaDetailContent({ item, children, hideVideo, compact, matchedCriteriaSection, isAggregate, historySection, detailLoaded, record }: MediaDetailContentProps) {

  // Fetch full detail data (summary, tagline, genres, directors, etc.)
  const [detailData, setDetailData] = useState<Partial<MediaItemWithRelations> | null>(null);
  // With `detailLoaded` the streams are the item's own — the caller may swap a
  // seed for the full record under the same id, so they are read, not copied.
  const [fetchedStreams, setStreams] = useState<MediaItemWithRelations["streams"]>([]);
  const streams = detailLoaded ? item.streams ?? [] : fetchedStreams;
  const [history, setHistory] = useState<WatchHistoryEntry[]>([]);
  const [serverHistories, setServerHistories] = useState<ServerHistoryEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  // The file, video and audio cards start collapsed: the at-a-glance tiles
  // and the hero's chips carry the headline figures, the cards the detail.
  const [fileOpen, setFileOpen] = useState(false);
  const [videoOpen, setVideoOpen] = useState(false);
  const [audioOpen, setAudioOpen] = useState(false);
  const [metadataMap, setMetadataMap] = useState<Record<string, Record<string, unknown> | null>>({});
  const [metadataLoadingMap, setMetadataLoadingMap] = useState<Record<string, boolean>>({});
  const [metadataOpenMap, setMetadataOpenMap] = useState<Record<string, boolean>>({});

  // Merged item (list data + full detail)
  const merged: MediaItemWithRelations = detailData && detailData.id === item.id
    ? { ...item, ...detailData, servers: item.servers, library: item.library }
    : item;

  // Group streams by type
  const videoStreams = streams.filter((s) => s.streamType === 1);
  const audioStreams = streams.filter((s) => s.streamType === 2);
  const subtitleStreams = streams.filter((s) => s.streamType === 3);

  // Credits & cast helpers
  const castRoles = (merged.roles ?? []) as Array<{ tag: string; role: string | null; thumb: string | null }>;
  const hasCredits = (merged.directors && merged.directors.length > 0) || (merged.writers && merged.writers.length > 0) || (merged.countries && merged.countries.length > 0);
  const hasCast = castRoles.length > 0;

  // Token guards against a stale slow response landing after item.id changes
  // and overwriting the current item's detail/history.
  const reqToken = useRef(0);

  const fetchItemDetail = useCallback(async (itemId: string, token: number) => {
    try {
      const { body: data } = await detailPrefetch.fetch<{ item?: MediaItemWithRelations }>(mediaRecordUrl(itemId));
      if (token !== reqToken.current) return;
      if (data?.item) {
        const itemStreams = data.item.streams ?? [];
        setStreams(itemStreams);
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { streams: _st, library: _l, ...rest } = data.item;
        setDetailData(rest as Partial<MediaItemWithRelations>);
      }
    } catch {
      if (token === reqToken.current) setStreams([]);
    }
  }, []);

  const fetchHistory = useCallback(async (itemId: string, token: number) => {
    setHistoryLoading(true);
    try {
      const response = await fetch(`/api/media/${itemId}/history`);
      const data = await response.json();
      if (token !== reqToken.current) return;
      setHistory(data.history || []);
      setServerHistories(data.serverHistories || []);
    } catch {
      if (token !== reqToken.current) return;
      setHistory([]);
      setServerHistories([]);
    } finally {
      if (token === reqToken.current) setHistoryLoading(false);
    }
  }, []);

  // The record already in hand for this item: the caller's, else the one
  // fetched above (which lacks `streams` and `library` — both left out of the
  // metadata list anyway).
  const loadedRecord: Record<string, unknown> | null =
    record && record.id === item.id
      ? (record as unknown as Record<string, unknown>)
      : detailData && detailData.id === item.id
        ? (detailData as Record<string, unknown>)
        : null;

  const fetchAllMetadata = useCallback(async (cacheKey: string, mediaItemId?: string) => {
    const fetchId = mediaItemId ?? cacheKey;
    if (loadedRecord && loadedRecord.id === fetchId) {
      setMetadataMap((prev) => ({ ...prev, [cacheKey]: loadedRecord }));
      return;
    }
    setMetadataLoadingMap((prev) => ({ ...prev, [cacheKey]: true }));
    try {
      const response = await fetch(`/api/media/${fetchId}`);
      const data = await response.json();
      setMetadataMap((prev) => ({ ...prev, [cacheKey]: data.item ?? null }));
    } catch {
      setMetadataMap((prev) => ({ ...prev, [cacheKey]: null }));
    } finally {
      setMetadataLoadingMap((prev) => ({ ...prev, [cacheKey]: false }));
    }
  }, [loadedRecord]);

  // Reset cached detail/history/metadata when the underlying item changes.
  // (set-state-during-render is React 19's idiom for "reset state on prop change" — see
  // https://react.dev/learn/you-might-not-need-an-effect#adjusting-state-when-a-prop-changes)
  const [prevItemId, setPrevItemId] = useState(item.id);
  if (prevItemId !== item.id) {
    setPrevItemId(item.id);
    setDetailData(null);
    setStreams([]);
    setHistory([]);
    setMetadataMap({});
    setMetadataLoadingMap({});
    setMetadataOpenMap({});
    // Each item's cards start collapsed, also when the side panel moves on to
    // another item.
    setFileOpen(false);
    setVideoOpen(false);
    setAudioOpen(false);
  }

  // Which ways the cast row can still scroll: the arrows show, and the right
  // edge fades, only while there is more of it.
  const [castApi, setCastApi] = useState<CarouselApi>();
  const [castScroll, setCastScroll] = useState({ prev: false, next: false });
  useEffect(() => {
    if (!castApi) return;
    const update = () => {
      setCastScroll((was) => {
        const prev = castApi.canScrollPrev();
        const next = castApi.canScrollNext();
        return was.prev === prev && was.next === next ? was : { prev, next };
      });
    };
    castApi.on("init", update).on("reInit", update).on("select", update).on("scroll", update).on("settle", update);
    // The first reading, a frame after mount (the carousel measures first).
    const frame = requestAnimationFrame(update);
    return () => {
      cancelAnimationFrame(frame);
      castApi.off("init", update).off("reInit", update).off("select", update).off("scroll", update).off("settle", update);
    };
  }, [castApi]);

  // A boolean, not the node itself: a fresh element every render would re-run
  // the effect (and refetch) on every parent render.
  const hasHistorySection = Boolean(historySection);

  useEffect(() => {
    if (isAggregate) return;
    const token = ++reqToken.current;
    void (async () => {
      await Promise.all([
        ...(detailLoaded ? [] : [fetchItemDetail(item.id, token)]),
        // The slot brings its own history; the live aggregate would only be
        // fetched to be thrown away.
        ...(hasHistorySection ? [] : [fetchHistory(item.id, token)]),
      ]);
    })();
  }, [item.id, isAggregate, hasHistorySection, detailLoaded, fetchItemDetail, fetchHistory]);

  // The two columns follow the width the page gives the content, not the
  // screen's: with the sidebar open, a screen just past a breakpoint would
  // otherwise squeeze the main column (and the cast row) into a sliver.
  return (
    <div className={compact ? undefined : "@container"}>
      <div
        className={
          compact
            ? "mt-6 space-y-6"
            : "mt-8 grid grid-cols-1 gap-x-10 gap-y-8 @5xl:grid-cols-[minmax(0,1fr)_minmax(20rem,25rem)] @5xl:items-start"
        }
      >
        {/* Main column: the story, the people, the page's own sections and
            the play history. */}
        {/* The sections fade up one after another as the page opens. */}
        <div className={cn("min-w-0", compact ? "space-y-6" : "space-y-10 stagger-children")}>
          {/* Server chips + correlation */}
          {merged.servers && merged.servers.length > 1 && (
            <div className="flex items-center gap-2 flex-wrap">
              <ServerChips servers={merged.servers} />
              {merged.matchedBy && (
                <span className="text-[10px] text-muted-foreground">
                  matched by {merged.matchedBy}
                </span>
              )}
            </div>
          )}

          {/* Summary */}
          {merged.summary && (
            compact ? (
              <p className="text-sm text-muted-foreground leading-relaxed">{merged.summary}</p>
            ) : (
              <section>
                <h2 className="mb-3 text-xl font-bold font-display">Overview</h2>
                <p className="max-w-3xl text-[15px] leading-7 text-foreground/80">{merged.summary}</p>
              </section>
            )
          )}

          {/* Matched criteria (from lifecycle rules, rendered above cast) */}
          {matchedCriteriaSection}

          {/* Credits: who made it, as label / value pairs */}
          {hasCredits && (
            <dl className={cn("grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-6 gap-y-2 text-sm", !compact && "max-w-3xl")}>
              {([
                [merged.directors, "Director", "Directors"],
                [merged.writers, "Writer", "Writers"],
                [merged.countries, "Country", "Countries"],
              ] as const).map(([values, one, many]) =>
                values && values.length > 0 ? (
                  <div key={one} className="contents">
                    <dt className="eyebrow">{values.length === 1 ? one : many}</dt>
                    <dd className="text-foreground/85">{values.join(", ")}</dd>
                  </div>
                ) : null,
              )}
            </dl>
          )}

          {/* Cast carousel */}
          {hasCast && (
            <section>
              {/* The arrows sit by the heading, always visible: the row runs
                  past its column's edge, and they say there is more. */}
              <Carousel opts={{ align: "start", dragFree: true }} setApi={setCastApi} className="w-full">
                <div className="mb-3 flex items-center gap-2">
                  {compact ? (
                    <h3 className="eyebrow flex items-center gap-1.5">
                      <Users className="h-3.5 w-3.5" />
                      Cast
                    </h3>
                  ) : (
                    <h2 className="text-xl font-bold font-display">Cast</h2>
                  )}
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">{castRoles.length}</span>
                  {/* Always mounted so they can fade: hidden (and both
                      disabled, so out of the tab order) when it all fits. */}
                  <div
                    className={cn(
                      "ml-auto flex items-center gap-1.5 transition-opacity duration-200",
                      castScroll.prev || castScroll.next ? "opacity-100" : "pointer-events-none opacity-0",
                    )}
                    aria-hidden={!(castScroll.prev || castScroll.next)}
                  >
                    <CarouselPrevious className="static size-8 translate-y-0 rounded-lg" />
                    <CarouselNext className="static size-8 translate-y-0 rounded-lg" />
                  </div>
                </div>
                {/* A fade at the right edge: the row scrolls, and a card
                    cut by the edge reads as more to come. */}
                <div className="edge-fade-x" data-fade={castScroll.next ? "on" : "off"}>
                  <CarouselContent className="-ml-3 stagger-children">
                    {castRoles.map((actor, i) => (
                      <CarouselItem
                        key={`${actor.tag}-${i}`}
                        className={compact ? "basis-20 pl-3" : "basis-[7.5rem] sm:basis-32 @5xl:basis-36 pl-3"}
                      >
                        <div className="group/actor">
                          <div className="relative aspect-[3/4] overflow-hidden rounded-xl bg-muted ring-1 ring-white/6">
                            {actor.thumb ? (
                              <FadeImage
                                src={`/api/media/${item.id}/image?type=role&index=${i}`}
                                alt={actor.tag}
                                className="h-full w-full object-cover transition-transform duration-300 group-hover/actor:scale-105"
                                loading="lazy"
                                onError={(e) => {
                                  (e.target as HTMLImageElement).style.display = "none";
                                }}
                              />
                            ) : (
                              <div className="flex h-full w-full items-center justify-center font-display text-2xl font-semibold text-muted-foreground">
                                {actor.tag.charAt(0).toUpperCase()}
                              </div>
                            )}
                          </div>
                          <div className="mt-2 min-w-0 px-0.5">
                            <p className="truncate text-[13px] font-semibold leading-tight">{actor.tag}</p>
                            <p className="mt-0.5 truncate text-xs text-muted-foreground">{actor.role || "\u00A0"}</p>
                          </div>
                        </div>
                      </CarouselItem>
                    ))}
                  </CarouselContent>
                </div>
              </Carousel>
            </section>
          )}

          {/* Page-specific children (e.g., horizontal media lists) */}
          {children}

          {/* Integrations: Arr (Sonarr/Radarr/Lidarr) + Seerr in a single area.
              Aggregate series/season views also render: episode records carry show-level
              TVDB/TMDB IDs (propagated by sync), so per-media Arr/Seerr lookups resolve. */}
          {(!isAggregate || merged.type === "SERIES") && (
            <IntegrationsSection itemId={item.id} mediaType={merged.type} compact={compact} />
          )}

          {/* Column 1: Watch/Listen History — the caller's section when given
              (per-play list on the episode page), else the per-user aggregate */}
          {!isAggregate && (
            <>
              {historySection ? historySection : <div className="rounded-xl border border-white/6 bg-card p-5 shadow-[var(--shadow-card)] space-y-3">
                <div className="eyebrow flex items-center gap-1.5">
                  <History className="h-3.5 w-3.5" />
                  {merged.type === "MUSIC" ? "Listen History" : "Watch History"}
                  {!historyLoading && history.length > 0 && (
                    <span className="text-xs font-normal normal-case">
                      ({history.reduce((sum, e) => sum + e.playCount, 0)} plays)
                    </span>
                  )}
                </div>
                {historyLoading ? (
                  <div className="space-y-2">
                    {[0, 1].map((i) => (
                      <div key={i} className="flex animate-pulse items-center justify-between rounded-lg bg-muted/50 px-3 py-2.5">
                        <div className="space-y-1.5">
                          <div className="h-3 w-20 rounded bg-muted-foreground/20" />
                          <div className="h-2 w-28 rounded bg-muted-foreground/10" />
                        </div>
                        <div className="h-2.5 w-12 rounded bg-muted-foreground/10" />
                      </div>
                    ))}
                  </div>
                ) : history.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-white/5 bg-muted/30 px-3 py-6 text-center">
                    <History className="h-5 w-5 text-muted-foreground/50" />
                    <p className="text-xs text-muted-foreground">
                      {merged.type === "MUSIC" ? "No listen history yet" : "No watch history yet"}
                    </p>
                  </div>
                ) : serverHistories.length > 1 ? (
                  <div className="space-y-4">
                    {serverHistories.filter((sh) => sh.users.length > 0).map((sh) => (
                      <div key={sh.serverId} className="space-y-2">
                        <ColorChip className={(SERVER_TYPE_STYLES[sh.serverType] ?? DEFAULT_SERVER_STYLE).classes}>
                          {sh.serverName}
                        </ColorChip>
                        {sh.users.map((entry) => (
                          <div key={`${sh.serverId}-${entry.username}`} className="flex items-center justify-between rounded-lg bg-muted/50 px-3 py-2 text-sm">
                            <div className="flex min-w-0 items-start gap-2">
                              <UserAvatar name={entry.username} src={mediaServerAvatarUrl(entry.username, sh.serverId)} />
                              <div className="min-w-0">
                                <span className="font-medium">{entry.username}</span>
                                {entry.lastPlayedAt && (
                                  <p className="text-xs text-muted-foreground">
                                    Last: {new Date(entry.lastPlayedAt).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })}
                                  </p>
                                )}
                              </div>
                            </div>
                            <span className="font-mono text-xs tabular-nums text-muted-foreground">
                              {entry.playCount} {entry.playCount === 1 ? "play" : "plays"}
                            </span>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {history.map((entry) => (
                      <div key={entry.username} className="flex items-center justify-between rounded-lg bg-muted/50 px-3 py-2 text-sm">
                        <div className="flex min-w-0 items-start gap-2">
                          <UserAvatar name={entry.username} src={mediaServerAvatarUrl(entry.username, serverHistories[0]?.serverId)} />
                          <div className="min-w-0">
                            <span className="font-medium">{entry.username}</span>
                            {entry.lastPlayedAt && (
                              <p className="text-xs text-muted-foreground">
                                Last: {new Date(entry.lastPlayedAt).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })}
                              </p>
                            )}
                          </div>
                        </div>
                        <span className="font-mono text-xs tabular-nums text-muted-foreground">
                          {entry.playCount} {entry.playCount === 1 ? "play" : "plays"}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>}

            </>
          )}
        </div>

        {/* Side column: the file and its streams, at a glance. */}
        <aside className={cn("min-w-0", compact ? "space-y-4" : "grid grid-cols-1 items-start gap-4 stagger-children")}>
          {/* Aggregate items: simplified playback stats (no episode-level detail columns) */}
          {isAggregate && (
            <div className="rounded-xl border border-white/6 bg-card p-5 shadow-[var(--shadow-card)] space-y-3">
              <h3 className="eyebrow mb-2 flex items-center gap-1.5"><Play className="h-3.5 w-3.5" />Playback</h3>
              <div className="text-sm">
                <DetailRow
                  label="Total Play Count"
                  value={
                    <span className={merged.playCount > 0 ? "text-green" : "text-muted-foreground"}>
                      {merged.playCount}
                    </span>
                  }
                />
                <DetailRow label="Last Played" value={formatDate(merged.lastPlayedAt, "Never")} />
                <DetailRow label="Added" value={formatDate(merged.addedAt)} />
                {merged.fileSize && <DetailRow label="Total Size" value={formatFileSize(merged.fileSize)} />}
              </div>
            </div>
          )}

          {!isAggregate && (
            <>
              {/* At a glance: the four figures people look for first. The
                  File and Playback rows below keep the exact values. */}
              {!compact && (
                <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-white/6 bg-white/6 shadow-[var(--shadow-card)] sm:grid-cols-4 @5xl:grid-cols-2">
                  {/* The figures count up as the page opens. */}
                  <StatTile
                    label="Plays"
                    value={<CountUp value={merged.playCount} format={(n) => String(Math.round(n))} />}
                    tone={merged.playCount > 0 ? "text-green" : undefined}
                  />
                  <StatTile
                    label="Last Played"
                    value={
                      <span key={merged.lastPlayedAt ?? "never"} className="animate-fade-in">
                        {merged.lastPlayedAt ? formatRelativeDate(merged.lastPlayedAt) : "Never"}
                      </span>
                    }
                    title={merged.lastPlayedAt ? formatDate(merged.lastPlayedAt) : undefined}
                  />
                  <StatTile label="Size" value={countUpText(merged.fileSize ? formatFileSize(merged.fileSize) : "-")} />
                  <StatTile
                    label="Runtime"
                    value={
                      merged.duration ? (
                        // Whole minutes, so the count reads 0m … 1h 59m … 2h 22m.
                        <CountUp value={merged.duration} format={(n) => (n < 60_000 ? "0m" : formatDuration(n))} />
                      ) : (
                        "-"
                      )
                    }
                  />
                </div>
              )}

              {/* Column 2: File, Playback, Subtitles, Metadata */}
              <div className="rounded-xl border border-white/6 bg-card p-5 shadow-[var(--shadow-card)]">
                <Collapsible open={fileOpen} onOpenChange={setFileOpen}>
                  <CollapsibleTrigger asChild>
                    <button className="eyebrow flex w-full items-center gap-1.5 hover:text-foreground transition-colors">
                      {fileOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                      <FileText className="h-3.5 w-3.5" />
                      File
                    </button>
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <div className="mt-3 space-y-5">
                      {/* File Section */}
                      <section>
                        <div className="text-sm">
                          {/* The page's at-a-glance tiles already show these two. */}
                          {compact && <DetailRow label="Size" value={formatFileSize(merged.fileSize)} />}
                          {compact && <DetailRow label="Duration" value={formatDuration(merged.duration)} />}
                          {merged.filePath && (
                            <div className={cn("space-y-1", compact && "mt-2")}>
                              <span className="eyebrow">Path</span>
                              <p
                                className="wrap-break-word rounded-md border border-white/5 bg-muted/50 px-2.5 py-1.5 text-xs font-mono leading-relaxed text-foreground/80"
                                title={merged.filePath}
                              >
                                {merged.filePath}
                              </p>
                            </div>
                          )}
                        </div>
                      </section>

                      {/* Playback Section */}
                      <section>
                        <h3 className="eyebrow mb-2 flex items-center gap-1.5"><Play className="h-3.5 w-3.5" />Playback</h3>
                        <div className="text-sm">
                          {compact && <DetailRow
                            label="Play Count"
                            value={
                              <span className={merged.playCount > 0 ? "text-green" : "text-muted-foreground"}>
                                {merged.playCount}
                              </span>
                            }
                          />}
                          <DetailRow label="Last Played" value={formatDate(merged.lastPlayedAt, "Never")} />
                          {merged.originallyAvailableAt && <DetailRow label="Released" value={formatDateOnly(merged.originallyAvailableAt)} />}
                          <DetailRow label="Added" value={formatDate(merged.addedAt)} />
                        </div>
                      </section>

                      {/* Subtitles */}
                      {subtitleStreams.length > 0 && (
                        <section>
                          <h3 className="eyebrow mb-2 flex items-center gap-1.5">
                            <Subtitles className="h-3.5 w-3.5" />
                            Subtitles ({subtitleStreams.length})
                          </h3>
                          <div className="flex flex-wrap gap-2">
                            {subtitleStreams.map((sub) => (
                              <ColorChip key={sub.id} className="bg-secondary text-secondary-foreground">
                                {sub.language ?? sub.languageCode ?? "Unknown"}
                                {sub.forced && " (Forced)"}
                                {sub.codec && ` [${sub.codec}]`}
                              </ColorChip>
                            ))}
                          </div>
                        </section>
                      )}

                      <Separator />

                      {/* Database Metadata */}
                      {(() => {
                        const isMultiServer = merged.servers && merged.servers.length > 1;
                        const entries = isMultiServer
                          ? merged.servers!.map((srv) => ({ key: srv.mediaItemId ?? srv.serverId, mediaItemId: srv.mediaItemId ?? merged.id, label: `${srv.serverName} Metadata`, serverType: srv.serverType }))
                          : [{ key: merged.id, mediaItemId: merged.id, label: "All Database Metadata", serverType: null as string | null }];

                        /** Renders a single metadata collapsible that fetches + displays data for one mediaItemId */
                        const renderMetadataCollapsible = (entry: typeof entries[0]) => {
                          const isOpen = metadataOpenMap[entry.key] ?? false;
                          const isLoading = metadataLoadingMap[entry.key] ?? false;
                          const metadata = metadataMap[entry.key];
                          const style = entry.serverType ? (SERVER_TYPE_STYLES[entry.serverType] ?? DEFAULT_SERVER_STYLE) : null;
                          return (
                            <Collapsible key={entry.key} open={isOpen} onOpenChange={(open) => {
                              setMetadataOpenMap((prev) => ({ ...prev, [entry.key]: open }));
                              // `== null` retries after a failed fetch (entry set to null), not just
                              // the never-fetched case (undefined) — otherwise it wedges on "Failed to load".
                              if (open && metadata == null && !isLoading) {
                                fetchAllMetadata(entry.key, entry.mediaItemId);
                              }
                            }}>
                              <CollapsibleTrigger asChild>
                                <button className="eyebrow flex w-full items-center gap-1.5 hover:text-foreground transition-colors">
                                  {isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                                  {!isMultiServer && <Database className="h-3.5 w-3.5" />}
                                  {style ? (
                                    <span className="flex items-center gap-1.5">
                                      <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: style.color }}></span>
                                      {entry.label}
                                    </span>
                                  ) : entry.label}
                                </button>
                              </CollapsibleTrigger>
                              <CollapsibleContent>
                                <div className="mt-2">
                                  {isLoading ? (
                                    <div className="flex items-center gap-2 text-sm text-muted-foreground">
                                      <Loader2 className="h-4 w-4 animate-spin" />
                                      Loading...
                                    </div>
                                  ) : metadata ? (
                                    <div className="space-y-1 text-sm">
                                      {Object.entries(metadata)
                                        .filter(([key]) => key !== "streams" && key !== "library" && key !== "externalIds" && key !== "lifecycleActions")
                                        .map(([key, value]) => {
                                          if (value == null || value === "") return null;
                                          return <MetadataEntry key={key} label={key} value={value} />;
                                        })}
                                      {Array.isArray(metadata.externalIds) && (metadata.externalIds as Array<{ source: string; externalId: string }>).length > 0 && (
                                        <>
                                          <p className="eyebrow mt-3 mb-1">External IDs</p>
                                          {(metadata.externalIds as Array<{ source: string; externalId: string }>).map((ext) => (
                                            <div key={ext.source} className="flex justify-between gap-4 py-1 border-b border-border/50 last:border-0">
                                              <span className="text-muted-foreground font-mono text-xs">{ext.source}</span>
                                              <span className="font-medium text-xs">{ext.externalId}</span>
                                            </div>
                                          ))}
                                        </>
                                      )}
                                    </div>
                                  ) : metadata === null ? (
                                    <p className="text-sm text-muted-foreground">Failed to load metadata.</p>
                                  ) : null}
                                </div>
                              </CollapsibleContent>
                            </Collapsible>
                          );
                        };

                        // Single server: one collapsible directly
                        if (!isMultiServer) {
                          return renderMetadataCollapsible(entries[0]);
                        }

                        // Multi-server: outer "All Database Metadata" wrapping per-server collapsibles
                        const outerOpen = metadataOpenMap["__all__"] ?? false;
                        return (
                          <Collapsible open={outerOpen} onOpenChange={(open) => {
                            setMetadataOpenMap((prev) => ({ ...prev, ["__all__"]: open }));
                          }}>
                            <CollapsibleTrigger asChild>
                              <button className="eyebrow flex w-full items-center gap-1.5 hover:text-foreground transition-colors">
                                {outerOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                                <Database className="h-3.5 w-3.5" />
                                All Database Metadata
                              </button>
                            </CollapsibleTrigger>
                            <CollapsibleContent>
                              <div className="mt-2 ml-4 space-y-1">
                                {entries.map(renderMetadataCollapsible)}
                              </div>
                            </CollapsibleContent>
                          </Collapsible>
                        );
                      })()}
                    </div>
                  </CollapsibleContent>
                </Collapsible>
              </div>

              {/* Column 3: Video */}
              {!hideVideo && merged.type !== "MUSIC" && (
                <div className="rounded-xl border border-white/6 bg-card p-5 shadow-[var(--shadow-card)] space-y-3">
                  <Collapsible open={videoOpen} onOpenChange={setVideoOpen}>
                    <CollapsibleTrigger asChild>
                      <button className="eyebrow flex w-full items-center gap-1.5 hover:text-foreground transition-colors">
                        {videoOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                        <Monitor className="h-3.5 w-3.5" />
                        Video
                        {videoStreams.length > 0 && (
                          <span className="text-xs font-normal normal-case">
                            ({videoStreams.length} {videoStreams.length === 1 ? "stream" : "streams"})
                          </span>
                        )}
                      </button>
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                      <div className="mt-2">
                        {videoStreams.length > 0 ? (
                          <div className="space-y-3">
                            {resolutionChipLabel(merged.resolution) && (
                              <div className="text-sm">
                                <DetailRow label="Resolution" value={chipValue("resolution", resolutionChipLabel(merged.resolution))} />
                              </div>
                            )}
                            {videoStreams.map((vs, i) => (
                              <div key={vs.id} className={cn(videoStreams.length > 1 && "rounded-lg border border-white/5 bg-muted/50 p-3")}>
                                {videoStreams.length > 1 && (
                                  <p className="mb-1 text-xs font-medium text-muted-foreground">
                                    Stream {i + 1}{vs.isDefault ? " (Default)" : ""}
                                  </p>
                                )}
                                <div className="text-sm">
                                  {vs.extendedDisplayTitle && <DetailRow label="Title" value={vs.extendedDisplayTitle} />}
                                  <DetailRow
                                    label="Codec"
                                    value={vs.codec ? `${vs.codec.toUpperCase()}${vs.profile ? ` (${vs.profile})` : ""}` : "-"}
                                  />
                                  {vs.width && vs.height && <DetailRow label="Dimensions" value={`${vs.width}x${vs.height}`} />}
                                  {vs.bitrate != null && <DetailRow label="Bitrate" value={`${(vs.bitrate / 1000).toFixed(1)} Mbps`} />}
                                  {vs.frameRate != null && <DetailRow label="Frame Rate" value={`${vs.frameRate} fps`} />}
                                  {vs.bitDepth != null && <DetailRow label="Bit Depth" value={`${vs.bitDepth}-bit`} />}
                                  {vs.videoRangeType && (
                                    // The stream reports the server's own spelling
                                    // (DOVIWithHDR10, HDR10Plus, PQ); the chip shows the
                                    // range it names, as the item's does. A value that
                                    // names no range ("Unknown") keeps its own spelling
                                    // rather than reading as SDR.
                                    <DetailRow
                                      label="Dynamic Range"
                                      value={chipValue("dynamicRange", streamRangeLabel(vs.videoRangeType, detectStreamDynamicRange(vs)), vs.videoRangeType)}
                                    />
                                  )}
                                  {vs.chromaSubsampling && <DetailRow label="Chroma" value={vs.chromaSubsampling} />}
                                  {vs.colorPrimaries && <DetailRow label="Color Primaries" value={vs.colorPrimaries} />}
                                  {vs.colorRange && <DetailRow label="Color Range" value={vs.colorRange} />}
                                  {vs.scanType && <DetailRow label="Scan Type" value={vs.scanType} />}
                                </div>
                              </div>
                            ))}
                            <div className="text-sm">
                              <DetailRow label="Container" value={merged.container?.toUpperCase() ?? "-"} />
                            </div>
                          </div>
                        ) : (
                          <div className="text-sm">
                            <DetailRow label="Resolution" value={chipValue("resolution", resolutionChipLabel(merged.resolution))} />
                            {merged.videoWidth && merged.videoHeight && (
                              <DetailRow label="Dimensions" value={`${merged.videoWidth}x${merged.videoHeight}`} />
                            )}
                            <DetailRow
                              label="Codec"
                              value={merged.videoCodec ? `${merged.videoCodec.toUpperCase()}${merged.videoProfile ? ` (${merged.videoProfile})` : ""}` : "-"}
                            />
                            <DetailRow label="Bitrate" value={merged.videoBitrate ? `${(merged.videoBitrate / 1000).toFixed(1)} Mbps` : "-"} />
                            {merged.videoFrameRate && <DetailRow label="Frame Rate" value={merged.videoFrameRate} />}
                            {merged.videoBitDepth && <DetailRow label="Bit Depth" value={`${merged.videoBitDepth}-bit`} />}
                            {merged.aspectRatio && <DetailRow label="Aspect Ratio" value={merged.aspectRatio} />}
                            {dynamicRangeChipLabel(merged.dynamicRange) && (
                              <DetailRow label="Dynamic Range" value={chipValue("dynamicRange", dynamicRangeChipLabel(merged.dynamicRange))} />
                            )}
                            {merged.videoChromaSubsampling && <DetailRow label="Chroma" value={merged.videoChromaSubsampling} />}
                            <DetailRow label="Container" value={merged.container?.toUpperCase() ?? "-"} />
                          </div>
                        )}
                      </div>
                    </CollapsibleContent>
                  </Collapsible>
                </div>
              )}

              {/* Column 4: Audio */}
              <div className="rounded-xl border border-white/6 bg-card p-5 shadow-[var(--shadow-card)] space-y-3">
                <Collapsible open={audioOpen} onOpenChange={setAudioOpen}>
                  <CollapsibleTrigger asChild>
                    <button className="eyebrow flex w-full items-center gap-1.5 hover:text-foreground transition-colors">
                      {audioOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                      <Volume2 className="h-3.5 w-3.5" />
                      Audio
                      {audioStreams.length > 0 && (
                        <span className="text-xs font-normal normal-case">
                          ({audioStreams.length} {audioStreams.length === 1 ? "track" : "tracks"})
                        </span>
                      )}
                    </button>
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <div className="mt-2">
                      {audioStreams.length > 0 ? (
                        <div className="space-y-3">
                          {audioStreams.map((as, i) => (
                            <div key={as.id} className={cn(audioStreams.length > 1 && "rounded-lg border border-white/5 bg-muted/50 p-3")}>
                              {audioStreams.length > 1 && (
                                <p className="mb-1 text-xs font-medium text-muted-foreground">
                                  Stream {i + 1}{as.isDefault ? " (Default)" : ""}{as.language ? ` — ${as.language}` : ""}
                                </p>
                              )}
                              <div className="text-sm">
                                {as.extendedDisplayTitle && <DetailRow label="Title" value={as.extendedDisplayTitle} />}
                                <DetailRow label="Codec" value={chipValue("audioCodec", audioCodecChipLabel(as.codec))} />
                                {as.profile && (
                                  // A stream's profile is the codec's own ("LC",
                                  // "ma"); only one naming an audio profile is a chip.
                                  <DetailRow
                                    label="Profile"
                                    value={detectStreamAudioProfile(as)
                                      ? chipValue("audioProfile", detectStreamAudioProfile(as), as.profile)
                                      : as.profile}
                                  />
                                )}
                                <DetailRow label="Channels" value={as.channels ? `${as.channels} ch` : "-"} />
                                {as.audioChannelLayout && <DetailRow label="Layout" value={as.audioChannelLayout} />}
                                {as.bitrate != null && <DetailRow label="Bitrate" value={`${as.bitrate} kbps`} />}
                                {as.samplingRate != null && <DetailRow label="Sample Rate" value={`${(as.samplingRate / 1000).toFixed(1)} kHz`} />}
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="text-sm">
                          <DetailRow label="Codec" value={chipValue("audioCodec", audioCodecChipLabel(merged.audioCodec))} />
                          {audioProfileChipLabel(merged.audioProfile) && (
                            <DetailRow label="Profile" value={chipValue("audioProfile", audioProfileChipLabel(merged.audioProfile))} />
                          )}
                          <DetailRow label="Channels" value={merged.audioChannels ? `${merged.audioChannels} channels` : "-"} />
                          {merged.audioBitrate && <DetailRow label="Bitrate" value={`${merged.audioBitrate} kbps`} />}
                          {merged.audioSamplingRate && <DetailRow label="Sample Rate" value={`${(merged.audioSamplingRate / 1000).toFixed(1)} kHz`} />}
                        </div>
                      )}
                    </div>
                  </CollapsibleContent>
                </Collapsible>
              </div>
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
