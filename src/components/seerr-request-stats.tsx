"use client";

import { useEffect, useMemo, useState } from "react";
import { InsightCard, InsightEmpty } from "@/components/dashboard/insight-card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ListSearchInput } from "@/components/list-search-input";
import { SegmentedToggle } from "@/components/dashboard/insight-card";
import { useDashboardCardDisplay } from "@/hooks/use-dashboard-card-display";
import {
  defaultSortDir,
  type CardDisplay,
  type SeerrSortColumn as SortColumn,
  type SortDir,
} from "@/lib/dashboard/card-display";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  Inbox,
  Film,
  Tv,
  EyeOff,
  List,
  Table2,
  ArrowUp,
  ArrowDown,
  ArrowUpDown,
  Search,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { UserAvatar, seerrAvatarUrl } from "@/components/user-avatar";
import { Skeleton } from "@/components/ui/skeleton";
import { lazyComponent } from "@/components/lazy-component";

interface UserStats {
  userKey: string;
  seerrUsername: string;
  plexUsername: string | null;
  avatar: string | null;
  requestCount: number;
  movieCount: number;
  seriesCount: number;
  distinctSeriesCount: number;
  moviesWatched: number;
  seriesWithAnyEpisodeWatched: number;
  episodesWatched: number;
  episodesAvailable: number;
  correlatable: boolean;
}

interface Response {
  configured: boolean;
  /** An instance's request list could not be read — counts cover the rest. */
  partial?: boolean;
  users: UserStats[];
  totals: {
    requestCount: number;
    movieCount: number;
    seriesCount: number;
    moviesWatched: number;
    episodesWatched: number;
    episodesAvailable: number;
  };
}


function pct(num: number, denom: number): number | null {
  return denom > 0 ? Math.round((num / denom) * 100) : null;
}

interface Scores {
  moviePct: number | null;
  seriesPct: number | null;
  overallPct: number | null;
  overallNum: number;
  overallDenom: number;
}

function watchedScores(u: UserStats): Scores {
  // A user whose plays can't be matched has no measurable watch rate — '—',
  // never 0% (which also sorted them among users who watched nothing).
  if (!u.correlatable) {
    return { moviePct: null, seriesPct: null, overallPct: null, overallNum: 0, overallDenom: 0 };
  }
  const overallNum = u.moviesWatched + u.episodesWatched;
  const overallDenom = u.movieCount + u.episodesAvailable;
  return {
    moviePct: pct(u.moviesWatched, u.movieCount),
    seriesPct: pct(u.episodesWatched, u.episodesAvailable),
    overallPct: pct(overallNum, overallDenom),
    overallNum,
    overallDenom,
  };
}

function fmtPct(p: number | null): string {
  return p == null ? "—" : `${p}%`;
}

function pctTone(p: number | null): string {
  if (p == null) return "text-muted-foreground";
  if (p >= 75) return "text-green";
  if (p >= 40) return "text-foreground";
  if (p > 0) return "text-amber";
  return "text-muted-foreground";
}

function ProgressBar({ value, className }: { value: number | null; className?: string }) {
  const v = value ?? 0;
  return (
    <div className={cn("relative h-1.5 w-full overflow-hidden rounded-full bg-muted/40", className)}>
      <div
        className={cn(
          "h-full rounded-full transition-[width] duration-300",
          v >= 75 ? "bg-green/70" : v >= 40 ? "bg-primary/70" : v > 0 ? "bg-amber/70" : "bg-muted-foreground/30"
        )}
        style={{ width: `${Math.max(0, Math.min(100, v))}%` }}
      />
    </div>
  );
}

function SortIcon({ column, active, dir }: { column: SortColumn; active: SortColumn | null; dir: SortDir }) {
  if (active !== column) return <ArrowUpDown className="inline h-3 w-3 opacity-40" />;
  return dir === "asc" ? <ArrowUp className="inline h-3 w-3" /> : <ArrowDown className="inline h-3 w-3" />;
}

function SortableHeader({
  children,
  column,
  sortColumn,
  sortDir,
  align = "left",
  className,
  onClick,
}: {
  children: React.ReactNode;
  column: SortColumn;
  sortColumn: SortColumn | null;
  sortDir: SortDir;
  align?: "left" | "right";
  className?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "inline-flex items-center gap-1 select-none hover:text-foreground focus:outline-none focus-visible:text-foreground focus-visible:ring-1 focus-visible:ring-ring rounded-sm px-0.5",
        align === "right" && "justify-end ml-auto",
        className
      )}
    >
      {children}
      <SortIcon column={column} active={sortColumn} dir={sortDir} />
    </button>
  );
}

function sortAria(active: boolean, dir: SortDir): "ascending" | "descending" | "none" {
  if (!active) return "none";
  return dir === "asc" ? "ascending" : "descending";
}

function sortValue(u: UserStats, col: SortColumn): number | string {
  const s = watchedScores(u);
  switch (col) {
    case "user":
      return u.seerrUsername.toLowerCase();
    case "total":
      return u.requestCount;
    case "movies":
      return u.movieCount;
    case "moviePct":
      return s.moviePct ?? -1;
    case "series":
      return u.seriesCount;
    case "seriesPct":
      return s.seriesPct ?? -1;
    case "overallPct":
      return s.overallPct ?? -1;
  }
}

function searchNeedle(query: string): string {
  return query.trim().toLowerCase();
}

/** A search matches the Seerr name or the linked Plex name, ignoring case. */
function userMatches(u: UserStats, needle: string): boolean {
  return (
    !needle ||
    u.seerrUsername.toLowerCase().includes(needle) ||
    (u.plexUsername?.toLowerCase().includes(needle) ?? false)
  );
}

// The per-user drill-down loads when a user is first opened: it is most of
// this card's code, and the card is on the dashboard by default.
const SeerrUserRequestsDialog = lazyComponent(
  () => import("@/components/seerr-user-requests-dialog").then((m) => m.SeerrUserRequestsDialog),
  () => null,
);

export function SeerrRequestStats({
  display,
  onDisplayChange,
}: {
  /** The card's saved display choices (view, Top N, table sort) and their setter. */
  display?: CardDisplay;
  onDisplayChange?: (next: CardDisplay | undefined) => void;
} = {}) {
  const [choices, updateChoices] = useDashboardCardDisplay(display, onDisplayChange, undefined);
  const showAll = choices.view === "table";
  const topN = choices.topN === undefined ? 5 : choices.topN;
  const sortColumn: SortColumn = choices.sortBy ?? "total";
  const sortDir: SortDir = choices.sortDir ?? defaultSortDir(sortColumn);
  const [data, setData] = useState<Response | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [openUserKey, setOpenUserKey] = useState<string | null>(null);
  // Mounted from the first open on, so its closing animation plays.
  const [dialogUsed, setDialogUsed] = useState(false);
  if (openUserKey !== null && !dialogUsed) setDialogUsed(true);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const res = await fetch("/api/seerr/request-stats");
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const json = (await res.json()) as Response;
        if (!cancelled) setData(json);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load");
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  const needle = searchNeedle(query);
  const matchesQuery = (u: UserStats) => userMatches(u, needle);

  // A user's place by request count, kept while a search narrows the list.
  const rankOf = useMemo(
    () => new Map((data?.users ?? []).map((u, i) => [u.userKey, i + 1])),
    [data],
  );

  const sortedUsers = useMemo(() => {
    if (!data) return [];
    const q = searchNeedle(query);
    const arr = data.users.filter((u) => userMatches(u, q));
    arr.sort((a, b) => {
      const av = sortValue(a, sortColumn);
      const bv = sortValue(b, sortColumn);
      if (typeof av === "string" && typeof bv === "string") {
        return sortDir === "asc" ? av.localeCompare(bv) : bv.localeCompare(av);
      }
      const an = av as number;
      const bn = bv as number;
      return sortDir === "asc" ? an - bn : bn - an;
    });
    return arr;
  }, [data, sortColumn, sortDir, query]);

  // Only users whose watch history can be matched: the totals include every
  // requester's movies, so an unmatchable user's requests counted as unwatched.
  const overallAvgPct = useMemo(() => {
    if (!data) return null;
    let num = 0;
    let denom = 0;
    for (const u of data.users) {
      const s = watchedScores(u);
      num += s.overallNum;
      denom += s.overallDenom;
    }
    return pct(num, denom);
  }, [data]);

  function toggleSort(col: SortColumn) {
    if (sortColumn === col) {
      updateChoices({ sortBy: col, sortDir: sortDir === "asc" ? "desc" : "asc" });
    } else {
      updateChoices({ sortBy: col, sortDir: defaultSortDir(col) });
    }
  }

  const sub = data?.configured
    ? [
        `${data.totals.requestCount.toLocaleString()} ${data.totals.requestCount === 1 ? "request" : "requests"}`,
        `${data.users.length} ${data.users.length === 1 ? "user" : "users"}`,
        ...(overallAvgPct != null ? [`${overallAvgPct}% watched`] : []),
      ].join(" · ")
    : undefined;

  const searchable = !!data?.configured && data.users.length > 1;
  // The view toggle shows whenever there is anyone to list: a saved table view
  // must stay switchable even once a single requester is left.
  const hasUsers = !!data?.configured && data.users.length > 0;
  const controls =
    data?.configured && (data.partial || hasUsers) ? (
      <>
        {data.partial && (
          <span
            className="inline-flex h-6 items-center rounded-md border border-amber/25 bg-amber-dim px-2 font-mono text-[10.5px] text-amber"
            title="A Seerr instance could not be read — these counts cover the others"
          >
            Incomplete
          </span>
        )}
        {searchable && !showAll && (
          <Select
            value={topN === null ? "all" : String(topN)}
            onValueChange={(v) => updateChoices({ topN: v === "all" ? null : Number(v) })}
          >
            <SelectTrigger size="sm" className="w-22 min-w-0 max-w-full text-xs" aria-label="Users listed">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="5">Top 5</SelectItem>
              <SelectItem value="10">Top 10</SelectItem>
              <SelectItem value="15">Top 15</SelectItem>
              <SelectItem value="20">Top 20</SelectItem>
              <SelectItem value="all">All</SelectItem>
            </SelectContent>
          </Select>
        )}
        {hasUsers && (
          <SegmentedToggle
            value={showAll ? "table" : "list"}
            onChange={(next) => updateChoices({ view: next === "table" ? "table" : undefined })}
            options={[
              { value: "list", icon: List, label: "Ranked list" },
              { value: "table", icon: Table2, label: "Table of every user" },
            ]}
          />
        )}
      </>
    ) : undefined;

  // In the body, not the header: beside the Top N and view controls it left
  // the summary line and its own placeholder cut short on a half-width card.
  const searchBox = searchable ? (
    <ListSearchInput
      size="sm"
      value={query}
      onChange={setQuery}
      placeholder="Search users…"
      label="Search users"
      className="mb-2 shrink-0 sm:w-full"
    />
  ) : null;

  const card = (body: React.ReactNode, contentClassName?: string) => (
    <InsightCard
      icon={Inbox}
      title="Seerr Requests"
      sub={sub}
      controls={controls}
      contentClassName={contentClassName}
    >
      {searchBox && contentClassName === "px-0" ? <div className="px-4">{searchBox}</div> : searchBox}
      {body}
    </InsightCard>
  );

  if (loading) {
    return card(
      <div className="space-y-0.5">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="flex items-center gap-2.5 px-2 py-1.5">
            <Skeleton className="h-3 w-5" />
            <Skeleton className="h-7 w-7 rounded-full" />
            <Skeleton className="h-3.5 flex-1" />
            <Skeleton className="h-3.5 w-12" />
          </div>
        ))}
      </div>,
    );
  }

  if (error) {
    return card(<InsightEmpty icon={Inbox} message={`Could not load Seerr stats: ${error}`} />);
  }

  if (!data?.configured) {
    return card(
      <InsightEmpty
        icon={Inbox}
        message="Connect a Seerr instance in Settings → Integrations to see request statistics."
      />,
    );
  }

  if (data.users.length === 0) {
    return card(
      <InsightEmpty
        icon={Inbox}
        message={
          data.partial
            ? "Couldn't read Seerr's requests — an instance didn't answer. Try again shortly."
            : "No Seerr requests found yet."
        }
      />,
    );
  }

  const dialog = dialogUsed ? (
    <SeerrUserRequestsDialog
      userKey={openUserKey}
      open={openUserKey !== null}
      onClose={() => setOpenUserKey(null)}
    />
  ) : null;

  const openOnKey = (userKey: string) => (e: React.KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      setOpenUserKey(userKey);
    }
  };

  const unlinkedIcon = (
    <Tooltip>
      <TooltipTrigger asChild>
        <EyeOff className="h-3 w-3 shrink-0 text-muted-foreground" />
      </TooltipTrigger>
      <TooltipContent>
        No linked Plex or Jellyfin account — watch history can&apos;t be correlated.
      </TooltipContent>
    </Tooltip>
  );

  const noMatch = needle !== "" && !data.users.some(matchesQuery);
  if (noMatch) {
    return (
      <>
        {card(<InsightEmpty icon={Search} message={`No users match "${query.trim()}".`} />)}
        {dialog}
      </>
    );
  }

  if (showAll) {
    const head = (column: SortColumn, label: React.ReactNode, align: "left" | "right" = "right", className?: string) => (
      <TableHead
        className={cn("eyebrow h-9 text-[10px]! font-normal! tracking-[0.04em]!", align === "right" && "text-right", className)}
        aria-sort={sortAria(sortColumn === column, sortDir)}
      >
        <SortableHeader column={column} sortColumn={sortColumn} sortDir={sortDir} align={align} onClick={() => toggleSort(column)}>
          {label}
        </SortableHeader>
      </TableHead>
    );
    return (
      <>
        {card(
          <TooltipProvider delayDuration={200}>
            <Table>
              <TableHeader className="sticky top-0 z-10 bg-card">
                <TableRow className="hover:bg-transparent">
                  {head("user", "User", "left", "pl-4")}
                  {head("total", "Total")}
                  {head("movies", <Film className="h-3.5 w-3.5" aria-label="Movies" />)}
                  {head("moviePct", "Movie %")}
                  {head("series", <Tv className="h-3.5 w-3.5" aria-label="Series" />)}
                  {head("seriesPct", "Series %")}
                  {head("overallPct", "Overall", "right", "pr-4")}
                </TableRow>
              </TableHeader>
              <TableBody>
                {sortedUsers.map((u) => {
                  const score = watchedScores(u);
                  return (
                    <TableRow
                      key={u.userKey}
                      role="button"
                      tabIndex={0}
                      onClick={() => setOpenUserKey(u.userKey)}
                      onKeyDown={openOnKey(u.userKey)}
                      className="cursor-pointer hover:bg-muted/50 focus:outline-none focus-visible:bg-muted/50 focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      <TableCell className="pl-4 text-[13px] font-medium">
                        <div className="flex min-w-0 items-center gap-2">
                          <UserAvatar name={u.seerrUsername} src={seerrAvatarUrl(u.userKey, u.avatar)} size="sm" />
                          <span className="truncate">{u.seerrUsername}</span>
                          {!u.correlatable && unlinkedIcon}
                        </div>
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs tabular-nums">
                        {u.requestCount.toLocaleString()}
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                        {u.movieCount.toLocaleString()}
                      </TableCell>
                      <TableCell className={cn("text-right font-mono text-xs tabular-nums", pctTone(score.moviePct))}>
                        {u.correlatable && u.movieCount > 0 ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span>{fmtPct(score.moviePct)}</span>
                            </TooltipTrigger>
                            <TooltipContent>
                              {u.moviesWatched} of {u.movieCount} movies watched
                            </TooltipContent>
                          </Tooltip>
                        ) : (
                          <span className="text-faint">—</span>
                        )}
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                        {u.seriesCount.toLocaleString()}
                      </TableCell>
                      <TableCell className={cn("text-right font-mono text-xs tabular-nums", pctTone(score.seriesPct))}>
                        {u.correlatable && u.episodesAvailable > 0 ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span>{fmtPct(score.seriesPct)}</span>
                            </TooltipTrigger>
                            <TooltipContent>
                              {u.episodesWatched} of {u.episodesAvailable} requested episodes watched
                              {u.seriesWithAnyEpisodeWatched > 0 &&
                                ` · ${u.seriesWithAnyEpisodeWatched} of ${u.distinctSeriesCount} series started`}
                            </TooltipContent>
                          </Tooltip>
                        ) : (
                          <span className="text-faint">—</span>
                        )}
                      </TableCell>
                      <TableCell className="pr-4 text-right">
                        {u.correlatable && score.overallDenom > 0 ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <div className="flex items-center justify-end gap-2">
                                <ProgressBar value={score.overallPct} className="hidden w-12 @2xl:block" />
                                <span className={cn("w-9 text-right font-mono text-xs tabular-nums", pctTone(score.overallPct))}>
                                  {fmtPct(score.overallPct)}
                                </span>
                              </div>
                            </TooltipTrigger>
                            <TooltipContent>
                              {score.overallNum} of {score.overallDenom} units watched (movies + episodes)
                            </TooltipContent>
                          </Tooltip>
                        ) : (
                          <span className="font-mono text-xs text-faint">—</span>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </TooltipProvider>,
          "px-0",
        )}
        {dialog}
      </>
    );
  }

  // A search lists its first Top-N matches; bars stay scaled to the top requester.
  const matching = data.users.filter(matchesQuery);
  const topUsers = topN === null ? matching : matching.slice(0, topN);
  const maxRequests = data.users[0]?.requestCount ?? 0;

  return (
    <>
      {card(
        <TooltipProvider delayDuration={200}>
          <ul className="space-y-0.5">
            {topUsers.map((u) => {
              const score = watchedScores(u);
              const fillPct = maxRequests > 0 ? (u.requestCount / maxRequests) * 100 : 0;
              return (
                <li
                  key={u.userKey}
                  role="button"
                  tabIndex={0}
                  onClick={() => setOpenUserKey(u.userKey)}
                  onKeyDown={openOnKey(u.userKey)}
                  className="relative flex cursor-pointer items-center gap-2.5 overflow-hidden rounded-md px-2 py-1.5 transition-colors hover:bg-muted/50 focus:outline-none focus-visible:bg-muted/50 focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <div
                    className="absolute inset-y-0 left-0 rounded-md bg-brand-faint"
                    style={{ width: `${fillPct}%` }}
                  />
                  <span className="relative w-5 shrink-0 text-right font-mono text-[11px] text-faint">
                    {rankOf.get(u.userKey)}
                  </span>
                  <span className="relative">
                    <UserAvatar name={u.seerrUsername} src={seerrAvatarUrl(u.userKey, u.avatar)} />
                  </span>
                  <div className="relative min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium">{u.seerrUsername}</span>
                      {!u.correlatable && unlinkedIcon}
                    </div>
                    <div className="mt-0.5 flex items-center gap-2.5 font-mono text-[10.5px] text-faint">
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span className="inline-flex items-center gap-1">
                            <Film className="h-3 w-3" />
                            <span className="tabular-nums">{u.movieCount}</span>
                            {u.correlatable && u.movieCount > 0 && (
                              <span className={cn("tabular-nums", pctTone(score.moviePct))}>
                                {fmtPct(score.moviePct)}
                              </span>
                            )}
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>
                          {u.correlatable && u.movieCount > 0
                            ? `${u.moviesWatched} of ${u.movieCount} movies watched`
                            : `${u.movieCount} ${u.movieCount === 1 ? "movie" : "movies"} requested`}
                        </TooltipContent>
                      </Tooltip>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span className="inline-flex items-center gap-1">
                            <Tv className="h-3 w-3" />
                            <span className="tabular-nums">{u.seriesCount}</span>
                            {u.correlatable && u.episodesAvailable > 0 && (
                              <span className={cn("tabular-nums", pctTone(score.seriesPct))}>
                                {fmtPct(score.seriesPct)}
                              </span>
                            )}
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>
                          {u.correlatable && u.episodesAvailable > 0
                            ? `${u.episodesWatched} of ${u.episodesAvailable} requested episodes watched`
                            : `${u.seriesCount} series requested`}
                        </TooltipContent>
                      </Tooltip>
                    </div>
                  </div>
                  {u.correlatable && score.overallDenom > 0 && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="relative hidden shrink-0 items-center gap-2 @md:inline-flex">
                          <ProgressBar value={score.overallPct} className="w-16" />
                          <span className={cn("w-10 text-right font-mono text-xs tabular-nums", pctTone(score.overallPct))}>
                            {fmtPct(score.overallPct)}
                          </span>
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>
                        Overall: {score.overallNum} of {score.overallDenom} units watched (movies + episodes)
                      </TooltipContent>
                    </Tooltip>
                  )}
                  <span className="relative flex w-14 shrink-0 items-center justify-end gap-1 font-mono text-xs tabular-nums text-muted-foreground">
                    <Inbox className="h-3 w-3" />
                    {u.requestCount.toLocaleString()}
                  </span>
                </li>
              );
            })}
          </ul>
        </TooltipProvider>,
      )}
      {dialog}
    </>
  );
}
