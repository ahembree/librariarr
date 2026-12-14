"use client";

import { memo, useMemo, useState } from "react";
import Link from "next/link";
import { Film, History, Inbox } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { ColorChip } from "@/components/color-chip";
import { DotSeparated } from "@/components/dot-separated";
import { InsightCard, InsightEmpty } from "@/components/dashboard/insight-card";
import { CustomCardSlot } from "@/components/dashboard/custom-card-slot";
import { CardGridFrame } from "@/components/card-grid-frame";
import { UserAvatar, seerrAvatarUrl } from "@/components/user-avatar";
import {
  SeerrRequestsBrowser,
  pctTone,
  seerrRequestCounts,
  useSeerrUserRequests,
} from "@/components/seerr-user-requests";
import {
  ACTIVITY_MEDIA_TYPES,
  ACTIVITY_TYPE_SERIES,
  ActivityLineChart,
  activityBucketLabel,
} from "@/components/activity-line-chart";
import { useApiResource } from "@/hooks/use-api-resource";
import { useLocalStorage } from "@/hooks/use-local-storage";
import { useStoredSet } from "@/hooks/use-stored-set";
import { MEDIA_TYPE_BADGE_COLORS, MEDIA_TYPE_LABELS } from "@/lib/theme/media-type-colors";
import { decisionChipClass, type StreamDecisionKind } from "@/lib/media/stream-decision";
import { formatMediaItemTitle } from "@/lib/media/display-title";
import { formatRelativeDate, formatWatchedAt } from "@/lib/format";
import { mediaUserHistoryUrl } from "@/lib/media/user-url";
import { isCustomCardId, type CardEntry, type CustomCardConfig } from "@/lib/dashboard/card-registry";
import type { CardDisplay } from "@/lib/dashboard/card-display";
import type { CustomCardUserScope } from "@/lib/dashboard/custom-card-data";
import {
  getUserPageCardDefinition,
  userPageCardChrome,
  userPageCardLimits,
} from "@/lib/user-page/card-registry";
import { PROFILE_EVENTS, plural, type BreakdownEntry, type Profile, type TopTitle } from "./types";

interface RecentPlay {
  id: string;
  watchedAt: string | null;
  deviceName: string | null;
  platform: string | null;
  mediaItem: {
    id: string;
    title: string;
    parentTitle: string | null;
    seasonNumber: number | null;
    episodeNumber: number | null;
    type: string;
  };
  server: { id: string; name: string; type: string };
}

interface Requester {
  userKey: string;
  seerrUsername: string;
  avatar: string | null;
  requestCount: number;
}

interface RequestersAnswer {
  configured: boolean;
  partial: boolean;
  requesters: Requester[];
}

const selectRecent = (body: { items?: RecentPlay[] }) => body.items ?? [];

/** How many of the latest plays Recent History lists before "View All History". */
const RECENT_PLAYS = 10;

const DECISIONS: Array<{ key: keyof Profile["streams"]; kind: StreamDecisionKind; label: string }> = [
  { key: "directPlay", kind: "direct-play", label: "Direct Play" },
  { key: "directStream", kind: "direct-stream", label: "Direct Stream" },
  { key: "transcode", kind: "transcode", label: "Transcode" },
];

const linkClass =
  "rounded-sm transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** A play's item page: the episode, the track or the movie. */
function playHref(item: RecentPlay["mediaItem"]): string {
  if (item.type === "SERIES") return `/library/series/episode/${item.id}`;
  if (item.type === "MUSIC") return `/library/music/track/${item.id}`;
  return `/library/movies/${item.id}`;
}

/** A built-in card's icon and title, from the registry. */
function chromeOf(id: string): { icon: LucideIcon; title: string } {
  const def = getUserPageCardDefinition(id);
  return { icon: def?.icon ?? Film, title: def?.label ?? "Card" };
}

/** Everything the user page's cards read besides their own entries. */
export interface UserCardContext {
  profile: Profile;
  username: string;
  /** The time filter as words ("the last 30 days"), or null for all time. */
  rangePhrase: string | null;
  multiServer: boolean;
  /** The media types this user played (in the figures' scope): a custom card's type choices. */
  availableTypes: string[];
  /** What a custom card counts: this account's played items, since the time filter. */
  userScope: CustomCardUserScope;
  onConfigChange?: (cardId: string, config: CustomCardConfig) => void;
  onDisplayChange?: (cardId: string, display: CardDisplay | undefined) => void;
}

// ── Cards ───────────────────────────────────────────────────────────

/** One choice of the Activity chart's switches: the view, or a media type's line. */
function ChartToggle({
  pressed,
  onClick,
  disabled,
  title,
  children,
}: {
  pressed: boolean;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      disabled={disabled}
      title={title}
      onClick={onClick}
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed",
        pressed ? "bg-brand-dim text-brand-bright" : "text-muted-foreground hover:bg-surface-2 hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

type ActivityMode = "combined" | "type";

/**
 * Plays per day, week or month as a line, scaled to the busiest point: one
 * line for every play, or one per media type with a toggle (and legend entry)
 * for each. The view and the hidden types are remembered in this browser.
 */
function ActivityCard({ profile }: { profile: Profile }) {
  const { unit, buckets } = profile.activity;
  const [storedMode, setMode] = useLocalStorage<ActivityMode>("user-activity-mode", "combined");
  const mode: ActivityMode = storedMode === "type" ? "type" : "combined";
  const [hiddenTypes, hiddenActions] = useStoredSet("user-activity-hidden-types");
  const total = buckets.reduce((sum, b) => sum + b.plays, 0);
  // Only the types this range holds plays of get a line and a toggle.
  const present = ACTIVITY_MEDIA_TYPES.filter((t) => buckets.some((b) => b.byType[t] > 0));
  const chosen = new Set(ACTIVITY_MEDIA_TYPES.filter((t) => hiddenTypes.has(t) || !present.includes(t)));
  // The choice is remembered across users: one that would hide every type
  // this user has falls back to showing them all.
  const hidden = present.some((t) => !chosen.has(t))
    ? chosen
    : new Set(ACTIVITY_MEDIA_TYPES.filter((t) => !present.includes(t)));
  const visibleCount = present.filter((t) => !hidden.has(t)).length;
  const first = buckets[0];
  const sub = profile.range === "all" && first
    ? `${plural(total, "play")} · per ${unit} since ${activityBucketLabel(unit, first.start, true).replace(/^Week of /, "")}`
    : `${plural(total, "play")} · per ${unit}`;
  const { icon, title } = chromeOf("activity");
  return (
    <InsightCard
      icon={icon}
      title={title}
      sub={sub}
      controls={
        <>
          {mode === "type" && present.length > 0 && (
            <div role="group" aria-label="Media types shown" className="inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-lg border p-0.5">
              {present.map((t) => {
                const shown = !hidden.has(t);
                // The last line drawn cannot be hidden: the chart would be empty.
                const last = shown && visibleCount === 1;
                return (
                  <ChartToggle
                    key={t}
                    pressed={shown}
                    disabled={last}
                    title={last ? "At least one type stays shown" : shown ? `Hide ${ACTIVITY_TYPE_SERIES[t].label}` : `Show ${ACTIVITY_TYPE_SERIES[t].label}`}
                    onClick={() => hiddenActions.toggle(t)}
                  >
                    <span
                      className={cn("size-2 rounded-full", !shown && "opacity-40")}
                      style={{ backgroundColor: ACTIVITY_TYPE_SERIES[t].color }}
                      aria-hidden
                    />
                    {ACTIVITY_TYPE_SERIES[t].label}
                  </ChartToggle>
                );
              })}
            </div>
          )}
          <div role="group" aria-label="Activity view" className="inline-flex items-center gap-1 rounded-lg border p-0.5">
            <ChartToggle pressed={mode === "combined"} onClick={() => setMode("combined")}>Combined</ChartToggle>
            <ChartToggle pressed={mode === "type"} onClick={() => setMode("type")}>By Type</ChartToggle>
          </div>
        </>
      }
    >
      <ActivityLineChart points={buckets} unit={unit} mode={mode} hidden={hidden} />
    </InsightCard>
  );
}

/** A small poster, or the list's icon where the image cannot be loaded. */
function Poster({ src, icon: Icon }: { src: string; icon: LucideIcon }) {
  const [failed, setFailed] = useState(false);
  return (
    <span className="relative grid h-[54px] w-9 shrink-0 place-items-center overflow-hidden rounded-[5px] border border-white/5 bg-muted">
      {failed ? (
        <Icon className="h-3.5 w-3.5 text-muted-foreground" />
      ) : (
        // eslint-disable-next-line @next/next/no-img-element -- a small same-origin poster; next/image adds nothing here
        <img src={src} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover" onError={() => setFailed(true)} />
      )}
    </span>
  );
}

/** How each Most Played card reads its rows and links them. */
const TOP_LISTS = {
  "top-shows": {
    rows: (p: Profile) => p.topShows,
    empty: "No shows played",
    hrefOf: (row: TopTitle) => `/library/series/show/${row.mediaItemId}`,
    imageOf: (row: TopTitle) => `/api/media/${row.mediaItemId}/image?type=parent`,
    unitOf: (row: TopTitle): string | null => plural(row.items, "episode"),
  },
  "top-movies": {
    rows: (p: Profile) => p.topMovies,
    empty: "No movies played",
    hrefOf: (row: TopTitle) => `/library/movies/${row.mediaItemId}`,
    imageOf: (row: TopTitle) => `/api/media/${row.mediaItemId}/image`,
    unitOf: (row: TopTitle): string | null => (row.year ? String(row.year) : null),
  },
  "top-artists": {
    rows: (p: Profile) => p.topArtists,
    empty: "No artists played",
    hrefOf: (row: TopTitle) => `/library/music/artist/${row.mediaItemId}`,
    imageOf: (row: TopTitle) => `/api/media/${row.mediaItemId}/image?type=parent`,
    unitOf: (row: TopTitle): string | null => plural(row.items, "track"),
  },
} as const;

type TopListId = keyof typeof TOP_LISTS;

function TopListCard({ id, profile }: { id: TopListId; profile: Profile }) {
  const list = TOP_LISTS[id];
  const rows = list.rows(profile);
  const { icon: Icon, title } = chromeOf(id);
  return (
    <InsightCard icon={Icon} title={title} sub={rows.length > 0 ? `top ${rows.length}` : undefined} contentClassName="px-2">
      {rows.length === 0 ? (
        <InsightEmpty icon={Icon} message={list.empty} />
      ) : (
        <ol className="space-y-0.5">
          {rows.map((row, i) => {
            const unit = list.unitOf(row);
            return (
              <li key={row.mediaItemId}>
                <Link
                  href={list.hrefOf(row)}
                  className="group flex min-w-0 items-center gap-3 rounded-md px-2 py-1.5 transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <span className="w-5 shrink-0 text-right font-mono text-[11px] tabular-nums text-faint">{i + 1}</span>
                  <Poster src={list.imageOf(row)} icon={Icon} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium group-hover:text-primary" title={row.title}>
                      {row.title}
                    </span>
                    <DotSeparated className="mt-0.5 font-mono text-[10.5px] text-faint">
                      {unit && <span>{unit}</span>}
                      {row.lastPlayedAt && <span>{formatRelativeDate(row.lastPlayedAt).toLowerCase()}</span>}
                    </DotSeparated>
                  </span>
                  <span className="shrink-0 font-mono text-[12px] tabular-nums text-foreground/85">{plural(row.plays, "play")}</span>
                </Link>
              </li>
            );
          })}
        </ol>
      )}
    </InsightCard>
  );
}

function BreakdownCard({ id, rows, empty }: { id: string; rows: BreakdownEntry[]; empty: string }) {
  const { icon, title } = chromeOf(id);
  const max = Math.max(1, ...rows.map((r) => r.plays));
  return (
    <InsightCard icon={icon} title={title}>
      {rows.length === 0 ? (
        <InsightEmpty icon={icon} message={empty} />
      ) : (
        <ul className="space-y-2.5">
          {rows.map((row) => (
            <li key={row.name} className="min-w-0">
              <div className="flex min-w-0 items-baseline justify-between gap-3 text-[13px]">
                <span className="truncate" title={row.name}>{row.name}</span>
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">{row.plays.toLocaleString()}</span>
              </div>
              <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-muted/40">
                <div className="h-full rounded-full bg-chart-1" style={{ width: `${(row.plays / max) * 100}%` }} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </InsightCard>
  );
}

function StreamDecisionsCard({ profile }: { profile: Profile }) {
  const { icon, title } = chromeOf("stream-decisions");
  const { streams } = profile;
  const decided = streams.directPlay + streams.directStream + streams.transcode;
  return (
    <InsightCard icon={icon} title={title} sub={decided > 0 ? `of ${plural(decided, "play")} with stream detail` : undefined}>
      {decided === 0 ? (
        <InsightEmpty icon={icon} message="No stream detail recorded" />
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {DECISIONS.filter((d) => streams[d.key] > 0).map((d) => (
            <ColorChip key={d.key} className={decisionChipClass(d.kind)}>
              {d.label}
              <span className="ml-1.5 font-mono tabular-nums opacity-80">{Math.round((streams[d.key] / decided) * 100)}%</span>
            </ColorChip>
          ))}
        </div>
      )}
    </InsightCard>
  );
}

function RecentHistoryCard({ ctx }: { ctx: UserCardContext }) {
  const { username, profile, rangePhrase } = ctx;
  const serverId = profile.serverId;
  const multiServer = ctx.multiServer && !serverId;
  const historyHref = mediaUserHistoryUrl(username, serverId);
  // `user`, not `username`: the route splits `username` on "|", which an account name may hold.
  const params = new URLSearchParams({ user: username, limit: String(RECENT_PLAYS), sortBy: "watchedAt", sortOrder: "desc" });
  if (serverId) params.set("serverId", serverId);
  if (profile.since) params.set("since", profile.since);
  const { data: plays, loading } = useApiResource<RecentPlay[], { items?: RecentPlay[] }>(`/api/media/history?${params}`, {
    select: selectRecent,
    realtime: PROFILE_EVENTS,
    // A new range swaps the rows in place once they arrive.
    keepPrevious: true,
  });
  const { icon, title } = chromeOf("recent-history");

  return (
    <InsightCard
      icon={icon}
      title={title}
      controls={
        historyHref && (
          <Button variant="outline" size="sm" asChild>
            <Link href={historyHref}>
              <History />
              View All History
            </Link>
          </Button>
        )
      }
      contentClassName="px-0"
    >
      {!plays ? (
        loading ? (
          <div className="mx-6 h-40 animate-pulse rounded-xl bg-muted/30" />
        ) : (
          <InsightEmpty icon={History} message="Recent plays could not be loaded." />
        )
      ) : plays.length === 0 ? (
        <InsightEmpty icon={History} message={rangePhrase ? `No plays in ${rangePhrase}.` : "No plays recorded."} />
      ) : (
        <ul className="divide-y divide-white/5">
          {plays.map((play) => (
            <li key={play.id} className="flex min-w-0 items-center gap-3 px-6 py-2.5 text-sm">
              <ColorChip className={MEDIA_TYPE_BADGE_COLORS[play.mediaItem.type]}>
                {MEDIA_TYPE_LABELS[play.mediaItem.type] ?? play.mediaItem.type}
              </ColorChip>
              <div className="min-w-0 flex-1">
                <Link href={playHref(play.mediaItem)} className={cn("block truncate font-medium", linkClass)}>
                  {play.mediaItem.type === "MUSIC" && play.mediaItem.parentTitle
                    ? `${play.mediaItem.parentTitle} — ${play.mediaItem.title}`
                    : formatMediaItemTitle(play.mediaItem)}
                </Link>
                <DotSeparated className="mt-0.5 text-xs text-muted-foreground">
                  {play.deviceName && <span>{play.deviceName}</span>}
                  {play.platform && <span>{play.platform}</span>}
                  {multiServer && <span>{play.server.name}</span>}
                </DotSeparated>
              </div>
              {play.watchedAt && (
                <div className="shrink-0 text-right" title={formatWatchedAt(play.watchedAt)}>
                  <div className="text-[13px] text-foreground/85">{formatRelativeDate(play.watchedAt)}</div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </InsightCard>
  );
}

/** One Seerr requester's requests, under the summary line the drill-down dialog shows. */
function RequesterRequests({ requester, showName, since }: { requester: Requester; showName: boolean; since: string | null }) {
  const { data: all, loading, error } = useSeerrUserRequests(requester.userKey);
  // The time filter keeps the requests made inside it.
  const data = useMemo(() => {
    if (!all || !since) return all;
    const from = new Date(since).getTime();
    return { ...all, requests: all.requests.filter((r) => new Date(r.createdAt).getTime() >= from) };
  }, [all, since]);
  const counts = seerrRequestCounts(data);
  return (
    <div className="rounded-lg border border-border">
      <div className="flex min-w-0 items-center gap-3 border-b border-border px-4 py-3">
        {showName && (
          <>
            <UserAvatar name={requester.seerrUsername} src={seerrAvatarUrl(requester.userKey, requester.avatar)} />
            <span className="truncate text-sm font-semibold">{requester.seerrUsername}</span>
          </>
        )}
        <DotSeparated className="font-mono text-[10.5px] text-faint">
          <span>{plural(data ? counts.total : requester.requestCount, "request")}</span>
          {data && <span>{plural(counts.movies, "movie")}</span>}
          {data && <span>{counts.series} series</span>}
          {counts.watchedPct != null && (
            <span>
              <span className={pctTone(counts.watchedPct)}>{counts.watchedPct}%</span> watched
            </span>
          )}
        </DotSeparated>
      </div>
      <SeerrRequestsBrowser
        data={data}
        loading={loading}
        error={error}
        counts={counts}
        toolbarClassName="border-b border-border px-4 py-3"
        listClassName="max-h-[32rem] overflow-y-auto px-2 py-2"
      />
    </div>
  );
}

/** The account's Seerr requests; also drawn by the page when the account has no plays. */
export function RequestsCard({
  username,
  since,
  onlyWhenConfigured,
}: {
  username: string;
  since: string | null;
  /** Draw nothing until Seerr has answered, nor where it is not set up (outside the grid, where the card cannot be removed). */
  onlyWhenConfigured?: boolean;
}) {
  const { data, loading } = useApiResource<RequestersAnswer>(`/api/users/requests?${new URLSearchParams({ username })}`);
  const { icon, title } = chromeOf("requests");
  if (onlyWhenConfigured && !data?.configured) return null;
  const total = data?.requesters.reduce((sum, r) => sum + r.requestCount, 0) ?? 0;
  return (
    // The requesters' totals are all-time: under a time filter each requester counts its own.
    <InsightCard icon={icon} title={title} sub={data && data.requesters.length > 0 && !since ? plural(total, "request") : undefined}>
      {!data ? (
        loading ? <div className="h-24 animate-pulse rounded-xl bg-muted/30" /> : <InsightEmpty icon={Inbox} message="Requests could not be loaded." />
      ) : !data.configured ? (
        <InsightEmpty icon={Inbox} message="Seerr is not set up." />
      ) : data.requesters.length === 0 ? (
        <InsightEmpty
          icon={Inbox}
          message={
            data.partial
              ? "Seerr could not be read in full: an instance did not answer."
              : "No Seerr user is linked to this media-server account."
          }
        />
      ) : (
        <div className="space-y-4">
          {data.requesters.map((requester) => (
            <RequesterRequests key={requester.userKey} requester={requester} showName={data.requesters.length > 1} since={since} />
          ))}
        </div>
      )}
    </InsightCard>
  );
}

// ── Grid ────────────────────────────────────────────────────────────

function renderUserPageCard(card: CardEntry, ctx: UserCardContext): React.ReactNode {
  const { profile } = ctx;
  if (isCustomCardId(card.id)) {
    if (!card.config) return null;
    return (
      <CustomCardSlot
        config={card.config}
        serverId={profile.serverId ?? undefined}
        availableTypes={ctx.availableTypes}
        userScope={ctx.userScope}
        // The profile is re-read on every play and sync event: the card asks again with it.
        refreshKey={profile}
        display={card.display}
        onDisplayChange={ctx.onDisplayChange && ((next) => ctx.onDisplayChange?.(card.id, next))}
        onEditConfig={ctx.onConfigChange && ((config) => ctx.onConfigChange?.(card.id, config))}
      />
    );
  }
  switch (card.id) {
    case "activity":
      return <ActivityCard profile={profile} />;
    case "top-shows":
    case "top-movies":
    case "top-artists":
      return <TopListCard id={card.id} profile={profile} />;
    case "platforms":
      return <BreakdownCard id="platforms" rows={profile.platforms} empty="No platform recorded" />;
    case "devices":
      return <BreakdownCard id="devices" rows={profile.devices} empty="No device recorded" />;
    case "stream-decisions":
      return <StreamDecisionsCard profile={profile} />;
    case "recent-history":
      return <RecentHistoryCard ctx={ctx} />;
    case "requests":
      return <RequestsCard username={ctx.username} since={profile.since} />;
    default:
      return null;
  }
}

/** The user page's customizable cards, laid out as the saved layout says (one layout for every user). */
export const UserPageCardGrid = memo(function UserPageCardGrid({
  cards,
  editMode,
  profile,
  username,
  rangePhrase,
  availableTypes,
  userScope,
  onConfigChange,
  onDisplayChange,
  onLayoutChange,
  onCardRemove,
}: Omit<UserCardContext, "multiServer"> & {
  cards: CardEntry[];
  editMode: boolean;
  onLayoutChange: (cards: CardEntry[]) => void;
  onCardRemove: (cardId: string) => void;
}) {
  const ctx = useMemo<UserCardContext>(
    () => ({
      profile,
      username,
      rangePhrase,
      multiServer: profile.servers.length > 1,
      availableTypes,
      userScope,
      onConfigChange,
      onDisplayChange,
    }),
    [profile, username, rangePhrase, availableTypes, userScope, onConfigChange, onDisplayChange],
  );
  return (
    <CardGridFrame
      cards={cards}
      editMode={editMode}
      ctx={ctx}
      renderCard={renderUserPageCard}
      limitsOf={userPageCardLimits}
      chromeOf={userPageCardChrome}
      onLayoutChange={onLayoutChange}
      onCardRemove={onCardRemove}
    />
  );
});
