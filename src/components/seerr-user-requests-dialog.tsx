"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { ListSearchInput } from "@/components/list-search-input";
import { DotSeparated } from "@/components/dot-separated";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  Film,
  Tv,
  Eye,
  EyeOff,
  Check,
  Clock,
  AlertCircle,
  Loader2,
  ArrowUpRight,
  ExternalLink,
  Inbox,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { UserAvatar, seerrAvatarUrl } from "@/components/user-avatar";
import { formatRelativeDate } from "@/lib/format";
import { QualityChip } from "@/components/quality-chips";
import { ColorChip } from "@/components/color-chip";

interface ResolvedRequest {
  seerrId: number;
  seerrInstanceId: string;
  type: "movie" | "tv";
  status: number;
  mediaStatus: number;
  is4k: boolean;
  createdAt: string;
  tmdbId: number;
  tvdbId: number | null;
  title: string;
  year: number | null;
  posterUrl: string | null;
  /** The request's media page on its Seerr instance, or null without a TMDB id. */
  seerrUrl: string | null;
  mediaItem: { id: string; route: "movie" | "show" } | null;
  /** Library show identity for a TV request in the library. */
  seriesKey: string | null;
  watch: {
    correlatable: boolean;
    watched: boolean;
    episodesWatched: number;
    episodesAvailable: number;
  };
}

interface ResolveResponse {
  user: {
    seerrUsername: string;
    plexUsername: string | null;
    avatar: string | null;
  } | null;
  /** An instance's request list could not be read — the list covers the rest. */
  partial?: boolean;
  requests: ResolvedRequest[];
}

type FilterTab = "all" | "movies" | "series" | "watched" | "pending" | "missing" | "refused";

type SortKey = "newest" | "oldest" | "title" | "status";
const SORT_LABELS: Record<SortKey, string> = {
  newest: "Newest First",
  oldest: "Oldest First",
  title: "Title A–Z",
  status: "Status",
};

// Seerr MediaRequestStatus 3 (DECLINED) and 4 (FAILED): requests that will not arrive.
const isRefused = (r: { status: number }) => r.status === 3 || r.status === 4;

/**
 * Where a request sorts under "Status": what still needs attention first
 * (awaiting approval, refused), then what is on its way, then what arrived,
 * then what is gone. Ties keep the newest first.
 */
function statusRank(r: { status: number; mediaStatus: number }): number {
  if (r.status === 1) return 0; // pending approval
  if (isRefused(r)) return 1;
  switch (r.mediaStatus) {
    case 2: return 2; // pending
    case 3: return 3; // processing
    case 4: return 4; // partially available
    case 5: return 5; // available
    case 7: return 6; // deleted
    case 6: return 7; // blocklisted
    default: return 8;
  }
}

interface MediaStatusInfo {
  label: string;
  chipClass: string;
  icon: typeof Check;
}

// Seerr MediaStatus: 1=UNKNOWN, 2=PENDING, 3=PROCESSING, 4=PARTIALLY_AVAILABLE,
// 5=AVAILABLE, 6=BLOCKLISTED, 7=DELETED (legacy Overseerr used 6 for DELETED)
function mediaStatusInfo(s: number): MediaStatusInfo {
  switch (s) {
    case 5:
      return {
        label: "Available",
        chipClass: "border-green/25 bg-green-dim text-green",
        icon: Check,
      };
    case 4:
      return {
        label: "Partial",
        chipClass: "border-sky/25 bg-sky-dim text-sky",
        icon: Check,
      };
    case 3:
      return {
        label: "Processing",
        chipClass: "border-sky/25 bg-sky-dim text-sky",
        icon: Clock,
      };
    case 2:
      return {
        label: "Pending",
        chipClass: "border-amber/25 bg-amber-dim text-amber",
        icon: Clock,
      };
    case 6:
      return {
        label: "Blocklisted",
        chipClass: "bg-muted/40 text-muted-foreground",
        icon: AlertCircle,
      };
    case 7:
      return {
        label: "Deleted",
        chipClass: "border-red/25 bg-red-dim text-red",
        icon: AlertCircle,
      };
    default:
      return {
        label: "Unknown",
        chipClass: "bg-muted/40 text-muted-foreground",
        icon: AlertCircle,
      };
  }
}

// Seerr MediaRequestStatus: 1=PENDING, 2=APPROVED, 3=DECLINED, 4=FAILED, 5=COMPLETED
function requestStatusLabel(s: number): string | null {
  if (s === 1) return "Pending approval";
  if (s === 3) return "Declined";
  if (s === 4) return "Failed";
  return null;
}

function PosterThumb({ url, type }: { url: string | null; type: "movie" | "tv" }) {
  const Icon = type === "movie" ? Film : Tv;
  const [errored, setErrored] = useState(false);
  const showImage = url && !errored;
  return (
    <div className="relative h-[54px] w-9 shrink-0 overflow-hidden rounded-[5px] border border-white/5 bg-muted">
      {showImage ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={url}
          alt=""
          className="h-full w-full object-cover"
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setErrored(true)}
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center">
          <Icon className="h-3.5 w-3.5 text-muted-foreground" />
        </div>
      )}
    </div>
  );
}

interface Props {
  userKey: string | null;
  open: boolean;
  onClose: () => void;
}

export function SeerrUserRequestsDialog({ userKey, open, onClose }: Props) {
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl">
        {userKey ? (
          <DialogBody key={userKey} userKey={userKey} onClose={onClose} />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function DialogBody({ userKey, onClose }: { userKey: string; onClose: () => void }) {
  const [data, setData] = useState<ResolveResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterTab>("all");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<SortKey>("newest");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/api/seerr/users/${encodeURIComponent(userKey)}/requests`
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as ResolveResponse;
        if (!cancelled) setData(json);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userKey]);

  const filtered = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    const kept = data.requests.filter((r) => {
      if (filter === "movies" && r.type !== "movie") return false;
      if (filter === "series" && r.type !== "tv") return false;
      if (filter === "watched") {
        if (!r.watch.correlatable) return false;
        if (r.type === "movie") {
          if (!r.watch.watched) return false;
        } else if (r.watch.episodesWatched === 0) {
          return false;
        }
      }
      if (filter === "pending" && r.mediaStatus !== 2 && r.mediaStatus !== 3) return false;
      if (filter === "missing" && r.mediaItem != null) return false;
      if (filter === "refused" && !isRefused(r)) return false;
      if (q && !r.title.toLowerCase().includes(q)) return false;
      return true;
    });
    // The route answers newest first; every other order starts from that one.
    const newestFirst = (a: ResolvedRequest, b: ResolvedRequest) =>
      a.createdAt === b.createdAt ? 0 : a.createdAt < b.createdAt ? 1 : -1;
    switch (sort) {
      case "oldest":
        return kept.sort((a, b) => newestFirst(b, a));
      case "title":
        return kept.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" }) || newestFirst(a, b));
      case "status":
        return kept.sort((a, b) => statusRank(a) - statusRank(b) || newestFirst(a, b));
      default:
        return kept.sort(newestFirst);
    }
  }, [data, filter, search, sort]);

  const stats = useMemo(() => {
    if (!data) {
      return { total: 0, movies: 0, series: 0, watched: 0, pending: 0, missing: 0, refused: 0, watchedPct: null as number | null };
    }
    let movies = 0;
    let series = 0;
    let watched = 0;
    let pending = 0;
    let missing = 0;
    let refused = 0;
    let watchNum = 0;
    let watchDenom = 0;
    // A show counts its episodes once however many requests point at it
    // (season batches, HD + 4K, several instances) — same as the stats card.
    const countedShows = new Set<string>();
    for (const r of data.requests) {
      if (r.type === "movie") {
        movies++;
        if (r.watch.correlatable) {
          watchDenom += 1;
          if (r.watch.watched) watchNum += 1;
        }
      } else {
        series++;
        if (
          r.watch.correlatable &&
          r.watch.episodesAvailable > 0 &&
          (r.seriesKey == null || !countedShows.has(r.seriesKey))
        ) {
          if (r.seriesKey != null) countedShows.add(r.seriesKey);
          watchDenom += r.watch.episodesAvailable;
          watchNum += r.watch.episodesWatched;
        }
      }
      if (r.watch.correlatable && (r.type === "movie" ? r.watch.watched : r.watch.episodesWatched > 0)) {
        watched++;
      }
      if (r.mediaStatus === 2 || r.mediaStatus === 3) pending++;
      if (r.mediaItem == null) missing++;
      if (isRefused(r)) refused++;
    }
    return {
      total: data.requests.length,
      movies,
      series,
      watched,
      pending,
      missing,
      refused,
      watchedPct: watchDenom > 0 ? Math.round((watchNum / watchDenom) * 100) : null,
    };
  }, [data]);

  const tabs: { key: FilterTab; label: string; count: number }[] = [
    { key: "all", label: "All", count: stats.total },
    { key: "movies", label: "Movies", count: stats.movies },
    { key: "series", label: "Series", count: stats.series },
    { key: "watched", label: "Watched", count: stats.watched },
    { key: "pending", label: "In progress", count: stats.pending },
    { key: "missing", label: "Not in library", count: stats.missing },
    // Only offered while there is something to show.
    ...(stats.refused > 0 || filter === "refused"
      ? [{ key: "refused" as const, label: "Declined / Failed", count: stats.refused }]
      : []),
  ];

  const displayName = data?.user?.seerrUsername ?? userKey;
  const unlinked = stats.total > 0 && !!data && !data.requests.some((r) => r.watch.correlatable);
  const summary = data
    ? [
        `${stats.total} ${stats.total === 1 ? "request" : "requests"}`,
        `${stats.movies} ${stats.movies === 1 ? "movie" : "movies"}`,
        `${stats.series} series`,
      ]
    : [];

  return (
    <>
      <DialogHeader className="border-b border-border px-5 pt-5 pb-4 pr-12 text-left">
        <div className="flex min-w-0 items-start gap-3">
          <UserAvatar name={displayName} src={seerrAvatarUrl(userKey, data?.user?.avatar)} size="lg" />
          <div className="min-w-0 flex-1">
            <p className="eyebrow">Seerr Requests</p>
            <DialogTitle className="truncate font-display text-lg font-semibold leading-tight tracking-tight">
              {displayName}
            </DialogTitle>
            <DialogDescription className="sr-only">
              Seerr request history for {displayName}.
            </DialogDescription>
            {loading ? (
              <p className="mt-1 font-mono text-[10.5px] text-faint">loading…</p>
            ) : data ? (
              <DotSeparated className="mt-1 font-mono text-[10.5px] text-faint">
                {summary.map((part) => (
                  <span key={part}>{part}</span>
                ))}
                {stats.watchedPct != null && (
                  <span>
                    <span className={pctTone(stats.watchedPct)}>{stats.watchedPct}%</span> watched
                  </span>
                )}
                {unlinked && (
                  <span className="inline-flex items-center gap-1">
                    <EyeOff className="h-3 w-3" />
                    no linked media-server account
                  </span>
                )}
              </DotSeparated>
            ) : null}
          </div>
        </div>
      </DialogHeader>

      {!loading && data && data.requests.length > 0 && (
        <div className="flex flex-col gap-2 border-b border-border px-5 py-3">
          <div className="-mx-1 flex min-w-0 max-w-full flex-1 items-center gap-1 overflow-x-auto px-1 py-0.5">
            {tabs.map((t) => (
              <button
                key={t.key}
                type="button"
                onClick={() => setFilter(t.key)}
                aria-pressed={filter === t.key}
                className={cn(
                  "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors",
                  filter === t.key
                    ? "bg-secondary text-secondary-foreground"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground"
                )}
              >
                {t.label}
                <span className="font-mono text-[10.5px] tabular-nums text-faint">{t.count}</span>
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <Select value={sort} onValueChange={(v) => setSort(v as SortKey)}>
              <SelectTrigger size="sm" className="w-32 min-w-0 shrink-0 text-xs" aria-label="Sort requests">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(SORT_LABELS) as SortKey[]).map((k) => (
                  <SelectItem key={k} value={k}>
                    {SORT_LABELS[k]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <ListSearchInput
              size="sm"
              value={search}
              onChange={setSearch}
              placeholder="Filter by title…"
              label="Filter by title"
              className="ml-auto min-w-0 flex-1 sm:w-56 sm:flex-none"
            />
          </div>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {!loading && !error && data?.partial && data.requests.length > 0 && (
          <p className="mx-2 mb-3 flex items-center gap-2 rounded-md border border-amber/25 bg-amber-dim px-3 py-2 text-xs text-amber">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            A Seerr instance could not be read — this list may be missing some of this user&apos;s requests.
          </p>
        )}
        {loading ? (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        ) : error ? (
          <EmptyState message={`Could not load requests: ${error}`} />
        ) : !data || data.requests.length === 0 ? (
          <EmptyState
            message={
              data?.partial
                ? "Couldn't read Seerr's requests — an instance didn't answer. Try again shortly."
                : "No requests found for this user."
            }
          />
        ) : filtered.length === 0 ? (
          <EmptyState message="No requests match the current filter." />
        ) : (
          <TooltipProvider delayDuration={200}>
            <ul className="space-y-0.5">
              {filtered.map((r) => (
                <RequestRow key={`${r.seerrInstanceId}:${r.seerrId}`} req={r} onClose={onClose} />
              ))}
            </ul>
          </TooltipProvider>
        )}
      </div>
    </>
  );
}

function EmptyState({ message }: { message: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-12 text-muted-foreground">
      <Inbox className="h-6 w-6" />
      <p className="text-center text-sm">{message}</p>
    </div>
  );
}

function pctTone(p: number): string {
  if (p >= 75) return "text-green";
  if (p >= 40) return "text-foreground";
  if (p > 0) return "text-amber";
  return "text-muted-foreground";
}

function WatchProgress({ watched, total }: { watched: number; total: number }) {
  const pct = total > 0 ? Math.round((watched / total) * 100) : 0;
  const tone =
    pct >= 75 ? "bg-green/70" : pct >= 40 ? "bg-primary/70" : pct > 0 ? "bg-amber/70" : "bg-muted-foreground/30";
  return (
    <div className="flex items-center gap-2">
      <div className="relative hidden h-1.5 w-14 overflow-hidden rounded-full bg-muted/40 sm:block">
        <div className={cn("h-full rounded-full", tone)} style={{ width: `${pct}%` }} />
      </div>
      <span className={cn("font-mono text-[11px] tabular-nums", pctTone(pct))}>
        {watched}/{total}
      </span>
    </div>
  );
}

function RequestRow({ req, onClose }: { req: ResolvedRequest; onClose: () => void }) {
  const TypeIcon = req.type === "movie" ? Film : Tv;
  const statusInfo = mediaStatusInfo(req.mediaStatus);
  const StatusIcon = statusInfo.icon;
  const reqStatus = requestStatusLabel(req.status);
  const isClickable = req.mediaItem != null;

  const inner = (
    <>
      <PosterThumb url={req.posterUrl} type={req.type} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[13px] font-medium">
            {req.title}
            {req.year && <span className="ml-1 font-normal text-muted-foreground">({req.year})</span>}
          </span>
          {req.is4k && (
            <QualityChip chip={{ category: "resolution", label: "4K" }} title="Requested in 4K" />
          )}
          {isClickable && (
            <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-faint transition-colors group-hover:text-primary" />
          )}
        </div>
        <DotSeparated className="mt-1 font-mono text-[10.5px] text-faint">
          <span className="inline-flex items-center gap-1">
            <TypeIcon className="h-3 w-3" />
            {req.type === "movie" ? "movie" : "series"}
          </span>
          <span>{formatRelativeDate(req.createdAt).toLowerCase()}</span>
          {reqStatus && <span className={req.status === 1 ? "text-amber" : "text-red"}>{reqStatus.toLowerCase()}</span>}
          {!isClickable && <span>not in library</span>}
        </DotSeparated>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1.5">
        <ColorChip className={statusInfo.chipClass}>
          <StatusIcon className="mr-1 h-3 w-3" />
          {statusInfo.label}
        </ColorChip>
        {req.watch.correlatable && req.type === "movie" && req.watch.watched && (
          <span className="inline-flex items-center gap-1 font-mono text-[11px] text-green">
            <Eye className="h-3 w-3" />
            watched
          </span>
        )}
        {req.watch.correlatable && req.type === "tv" && req.watch.episodesAvailable > 0 && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span>
                <WatchProgress watched={req.watch.episodesWatched} total={req.watch.episodesAvailable} />
              </span>
            </TooltipTrigger>
            <TooltipContent side="left">
              {req.watch.episodesWatched} of {req.watch.episodesAvailable} episodes watched
            </TooltipContent>
          </Tooltip>
        )}
      </div>
    </>
  );

  const baseClasses = "group flex min-w-0 flex-1 items-center gap-3 rounded-md px-2 py-1.5 transition-colors";

  // A sibling of the row's own link, never inside it (no <a> in an <a>).
  const seerrButton = req.seerrUrl ? (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-sm" className="shrink-0 text-muted-foreground" asChild>
          <a
            href={req.seerrUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open ${req.title} in Seerr`}
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">Open in Seerr</TooltipContent>
    </Tooltip>
  ) : (
    // Keeps the status column aligned with the rows that have a link.
    <span className="w-8 shrink-0" aria-hidden />
  );

  if (isClickable && req.mediaItem) {
    const href =
      req.mediaItem.route === "movie"
        ? `/library/movies/${req.mediaItem.id}`
        : `/library/series/show/${req.mediaItem.id}`;
    return (
      <li className="flex items-center gap-1">
        <Link
          href={href}
          onClick={onClose}
          className={cn(
            baseClasses,
            "cursor-pointer hover:bg-muted/50 focus:outline-none focus-visible:bg-muted/50 focus-visible:ring-1 focus-visible:ring-ring",
          )}
        >
          {inner}
        </Link>
        {seerrButton}
      </li>
    );
  }
  return (
    <li className="flex items-center gap-1">
      <div className={baseClasses}>{inner}</div>
      {seerrButton}
    </li>
  );
}
