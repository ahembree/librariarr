"use client";

import { useCallback, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ArrowLeft,
  Disc3,
  Film,
  History,
  Inbox,
  Monitor,
  MonitorSmartphone,
  Tv,
  UserRoundSearch,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { ColorChip } from "@/components/color-chip";
import { DotSeparated } from "@/components/dot-separated";
import { MediaGridSkeleton } from "@/components/skeletons";
import { SectionHeading, DetailSections } from "@/components/media-detail-parts";
import { StatTile, STAT_TILE_GRID_CLASS } from "@/components/media-stat-tiles";
import { UserAvatar, mediaServerAvatarUrl, seerrAvatarUrl } from "@/components/user-avatar";
import {
  SeerrRequestsBrowser,
  pctTone,
  seerrRequestCounts,
  useSeerrUserRequests,
} from "@/components/seerr-user-requests";
import { useApiResource } from "@/hooks/use-api-resource";
import { DEFAULT_SERVER_STYLE, SERVER_TYPE_STYLES } from "@/lib/server-styles";
import { MEDIA_TYPE_BADGE_COLORS, MEDIA_TYPE_LABELS } from "@/lib/theme/media-type-colors";
import { decisionChipClass, type StreamDecisionKind } from "@/lib/media/stream-decision";
import { formatMediaItemTitle } from "@/lib/media/display-title";
import { formatDate, formatDurationLarge, formatRelativeDate, formatWatchedAt } from "@/lib/format";
import {
  ACTIVITY_MEDIA_TYPES,
  ACTIVITY_TYPE_SERIES,
  ActivityLineChart,
  activityBucketLabel,
  type ActivityPoint,
} from "@/components/activity-line-chart";
import { useLocalStorage } from "@/hooks/use-local-storage";
import { useStoredSet } from "@/hooks/use-stored-set";
import {
  USER_NAME_PARAM,
  USER_RANGE_PARAM,
  USER_RANGES,
  USER_SERVER_PARAM,
  parseUserRange,
  type UserRange,
  mediaUserHistoryUrl,
  mediaUserUrl,
} from "@/lib/media/user-url";

// ── Types (the JSON of GET /api/users/profile) ─────────────────────

interface ProfileServer {
  id: string;
  name: string;
  type: string;
  plays: number;
  firstPlayedAt: string | null;
  lastPlayedAt: string | null;
}

interface TopTitle {
  mediaItemId: string;
  title: string;
  year: number | null;
  plays: number;
  items: number;
  lastPlayedAt: string | null;
  seriesKey: string | null;
}

interface BreakdownEntry {
  name: string;
  plays: number;
}

interface Profile {
  username: string;
  servers: ProfileServer[];
  totals: {
    plays: number;
    completedPlays: number;
    items: number;
    movies: number;
    episodes: number;
    shows: number;
    tracks: number;
    artists: number;
    watchTimeMs: number;
    firstPlayedAt: string | null;
    lastPlayedAt: string | null;
  };
  playsByType: { MOVIE: number; SERIES: number; MUSIC: number };
  range: UserRange;
  serverId: string | null;
  since: string | null;
  activity: { unit: "day" | "week" | "month"; buckets: ActivityPoint[] };
  topMovies: TopTitle[];
  topShows: TopTitle[];
  topArtists: TopTitle[];
  platforms: BreakdownEntry[];
  devices: BreakdownEntry[];
  streams: { directPlay: number; directStream: number; transcode: number; unknown: number };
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

const PROFILE_EVENTS = ["watch-history:updated", "server:changed", "sync:completed"] as const;
const selectProfile = (body: { profile: Profile }) => body.profile;
const selectRecent = (body: { items?: RecentPlay[] }) => body.items ?? [];

/** How many of the latest plays the page lists before "View All History". */
const RECENT_PLAYS = 10;

const DECISIONS: Array<{ key: keyof Profile["streams"]; kind: StreamDecisionKind; label: string }> = [
  { key: "directPlay", kind: "direct-play", label: "Direct Play" },
  { key: "directStream", kind: "direct-stream", label: "Direct Stream" },
  { key: "transcode", kind: "transcode", label: "Transcode" },
];

const linkClass =
  "rounded-sm transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function plural(n: number, one: string, many: string = `${one}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

/** A play's item page: the episode, the track or the movie. */
function playHref(item: RecentPlay["mediaItem"]): string {
  if (item.type === "SERIES") return `/library/series/episode/${item.id}`;
  if (item.type === "MUSIC") return `/library/music/track/${item.id}`;
  return `/library/movies/${item.id}`;
}

/** The text colour of a chip's classes (`text-…`), to colour a tile's value as the chip was. */
function textClassOf(classes: string | undefined): string | undefined {
  return classes?.split(/\s+/).find((c) => c.startsWith("text-"));
}

/** The identity row's columns: one per tile, on a phone too (at most four, two a row on a phone). */
const IDENTITY_GRID_COLUMNS: Record<number, string> = {
  1: "grid-cols-1 sm:grid-cols-1",
  2: "grid-cols-2 sm:grid-cols-2",
  3: "grid-cols-3 sm:grid-cols-3",
  4: "grid-cols-2 sm:grid-cols-4",
};

// ── Sections ────────────────────────────────────────────────────────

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
function ActivitySection({ activity, range }: { activity: Profile["activity"]; range: UserRange }) {
  const { unit, buckets } = activity;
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
  const count = range === "all" && first
    ? `${plural(total, "play")} · per ${unit} since ${activityBucketLabel(unit, first.start, true).replace(/^Week of /, "")}`
    : `${plural(total, "play")} · per ${unit}`;
  return (
    <section>
      <SectionHeading title="Activity" count={count}>
        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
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
        </div>
      </SectionHeading>
      <div className="rounded-xl border border-white/6 bg-card p-4 shadow-[var(--shadow-card)]">
        <ActivityLineChart points={buckets} unit={unit} mode={mode} hidden={hidden} />
      </div>
    </section>
  );
}

/** A small poster, or the list's icon where the image cannot be loaded. */
function Poster({ src, icon: Icon }: { src: string; icon: typeof Film }) {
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

function TopList({
  title,
  icon: Icon,
  rows,
  hrefOf,
  imageOf,
  unitOf,
}: {
  title: string;
  icon: typeof Film;
  rows: TopTitle[];
  hrefOf: (row: TopTitle) => string;
  imageOf: (row: TopTitle) => string;
  /** The line under the title beside the plays: "12 episodes", "2019". */
  unitOf: (row: TopTitle) => string | null;
}) {
  if (rows.length === 0) return null;
  return (
    <div className="min-w-0 rounded-xl border border-white/6 bg-card p-2 shadow-[var(--shadow-card)]">
      <p className="eyebrow flex items-center gap-1.5 px-2 pt-1.5 pb-2">
        <Icon className="h-3.5 w-3.5" />
        {title}
      </p>
      <ol className="space-y-0.5">
        {rows.map((row, i) => (
          <li key={row.mediaItemId}>
            <Link
              href={hrefOf(row)}
              className="group flex min-w-0 items-center gap-3 rounded-md px-2 py-1.5 transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <span className="w-5 shrink-0 text-right font-mono text-[11px] tabular-nums text-faint">{i + 1}</span>
              <Poster src={imageOf(row)} icon={Icon} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium group-hover:text-primary" title={row.title}>
                  {row.title}
                </span>
                <DotSeparated className="mt-0.5 font-mono text-[10.5px] text-faint">
                  {unitOf(row) && <span>{unitOf(row)}</span>}
                  {row.lastPlayedAt && <span>{formatRelativeDate(row.lastPlayedAt).toLowerCase()}</span>}
                </DotSeparated>
              </span>
              <span className="shrink-0 font-mono text-[12px] tabular-nums text-foreground/85">{plural(row.plays, "play")}</span>
            </Link>
          </li>
        ))}
      </ol>
    </div>
  );
}

function BreakdownList({ title, icon: Icon, rows }: { title: string; icon: typeof Monitor; rows: BreakdownEntry[] }) {
  if (rows.length === 0) return null;
  const max = Math.max(1, ...rows.map((r) => r.plays));
  return (
    <div className="min-w-0 rounded-xl border border-white/6 bg-card p-4 shadow-[var(--shadow-card)]">
      <p className="eyebrow mb-3 flex items-center gap-1.5">
        <Icon className="h-3.5 w-3.5" />
        {title}
      </p>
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
    </div>
  );
}

function RecentHistorySection({
  username,
  serverId,
  since,
  rangePhrase,
  multiServer,
}: {
  username: string;
  serverId: string | null;
  /** The time filter's first instant (the profile's own), or null for all time. */
  since: string | null;
  rangePhrase: string | null;
  multiServer: boolean;
}) {
  const historyHref = mediaUserHistoryUrl(username, serverId);
  // `user`, not `username`: the route splits `username` on "|", which an account name may hold.
  const params = new URLSearchParams({ user: username, limit: String(RECENT_PLAYS), sortBy: "watchedAt", sortOrder: "desc" });
  if (serverId) params.set("serverId", serverId);
  if (since) params.set("since", since);
  const { data: plays, loading } = useApiResource<RecentPlay[], { items?: RecentPlay[] }>(`/api/media/history?${params}`, {
    select: selectRecent,
    realtime: PROFILE_EVENTS,
    // A new range swaps the rows in place once they arrive.
    keepPrevious: true,
  });

  return (
    <section>
      <SectionHeading title="Recent History">
        {historyHref && (
          <Button variant="outline" size="sm" asChild className="ml-auto">
            <Link href={historyHref}>
              <History />
              View All History
            </Link>
          </Button>
        )}
      </SectionHeading>
      {!plays ? (
        loading ? <div className="h-40 animate-pulse rounded-xl bg-muted/30" /> : <EmptyState icon={History} title="Recent plays could not be loaded." />
      ) : plays.length === 0 ? (
        <EmptyState icon={History} title={rangePhrase ? `No plays in ${rangePhrase}.` : "No plays recorded."} />
      ) : (
        <ul className="divide-y divide-white/5 overflow-hidden rounded-xl border border-white/6 bg-card shadow-[var(--shadow-card)]">
          {plays.map((play) => (
            <li key={play.id} className="flex min-w-0 items-center gap-3 px-4 py-2.5 text-sm">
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
    </section>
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
    <div className="rounded-xl border border-white/6 bg-card shadow-[var(--shadow-card)]">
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

function RequestsSection({ username, since }: { username: string; since: string | null }) {
  const { data } = useApiResource<RequestersAnswer>(`/api/users/requests?${new URLSearchParams({ username })}`);
  // Nothing to say where Seerr is not set up, or before it has answered.
  if (!data || !data.configured) return null;
  const total = data.requesters.reduce((sum, r) => sum + r.requestCount, 0);
  return (
    <section>
      {/* The requesters' totals are all-time: under a time filter each card counts its own. */}
      <SectionHeading title="Requests" count={data.requesters.length > 0 && !since ? total.toLocaleString() : undefined} />
      {data.requesters.length === 0 ? (
        <EmptyState
          icon={Inbox}
          title={data.partial ? "Seerr could not be read in full." : "No Seerr requests."}
          description={
            data.partial
              ? "An instance did not answer; try again shortly."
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
    </section>
  );
}

// ── Page ────────────────────────────────────────────────────────────

/** One choice of the server switch. */
function Segment({ active, href, children }: { active: boolean; href: string; children: React.ReactNode }) {
  return (
    <Link
      href={href}
      replace
      scroll={false}
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-[13px] font-medium whitespace-nowrap transition-colors sm:px-3",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        active ? "bg-brand-dim text-brand-bright" : "text-muted-foreground hover:bg-surface-2 hover:text-foreground",
      )}
    >
      {children}
    </Link>
  );
}

function UserView({ username, serverId, range }: { username: string; serverId: string | null; range: UserRange }) {
  const router = useRouter();
  const params = new URLSearchParams({ [USER_NAME_PARAM]: username });
  if (serverId) params.set(USER_SERVER_PARAM, serverId);
  if (range !== "all") params.set(USER_RANGE_PARAM, range);
  // A new range or server keeps the figures on screen (dimmed) until its own
  // arrive, instead of dropping back to the skeleton.
  const { data: profile, loading, error, stale } = useApiResource<Profile, { profile: Profile }>(`/api/users/profile?${params}`, {
    select: selectProfile,
    realtime: PROFILE_EVENTS,
    keepPrevious: true,
  });
  // Text about the figures follows the figures on screen, not the range just picked.
  const shownRange = profile?.range ?? range;
  const rangePhrase = USER_RANGES.find((r) => r.key === shownRange)?.phrase ?? null;

  const goBack = useCallback(() => {
    // A page opened directly has nowhere to go back to.
    if (window.history.length > 1) router.back();
    else router.push("/library/history");
  }, [router]);

  const typeChips = useMemo(() => {
    if (!profile) return [];
    return (["MOVIE", "SERIES", "MUSIC"] as const)
      .filter((type) => profile.playsByType[type] > 0)
      .map((type) => ({ type, plays: profile.playsByType[type] }));
  }, [profile]);

  const backButton = (
    <Button variant="ghost" size="sm" onClick={goBack} className="-ml-2 text-muted-foreground">
      <ArrowLeft />
      Back
    </Button>
  );
  const back = <div className="mb-3">{backButton}</div>;

  if (!profile) {
    // No play recorded under the name (yet: a first stream before history
    // syncs, or a Seerr requester who never watched) is not an unknown user:
    // the name and their requests are still worth a page.
    const noPlays = error === "Not found";
    return (
      <div className="p-4 sm:p-6 lg:p-8">
        {back}
        {loading && !error ? (
          <MediaGridSkeleton />
        ) : noPlays ? (
          <>
            <PageHeader
              className="mb-4"
              title={
                <span className="flex items-center gap-3">
                  <UserAvatar name={username} src={mediaServerAvatarUrl(username, serverId)} size="lg" className="h-12 w-12 text-lg sm:h-14 sm:w-14" />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{username}</span>
                </span>
              }
            />
            <EmptyState
              icon={History}
              title="No plays recorded"
              description={
                serverId
                  ? "No play on this server is recorded under this account."
                  : "No play on your servers is recorded under this account yet. Plays appear after the next watch-history sync."
              }
              action={
                serverId ? (
                  <Button variant="outline" asChild>
                    <Link href={mediaUserUrl(username) ?? "/library/history"}>All Servers</Link>
                  </Button>
                ) : undefined
              }
            />
            <DetailSections>
              <RequestsSection username={username} since={null} />
            </DetailSections>
          </>
        ) : (
          <EmptyState icon={UserRoundSearch} title="User not found" description="This user could not be loaded." />
        )}
      </div>
    );
  }

  const { totals } = profile;
  const avatarServerId = serverId ?? profile.servers[0]?.id ?? null;
  const historyHref = mediaUserHistoryUrl(username, serverId);
  const multiServer = profile.servers.length > 1;
  const decided = profile.streams.directPlay + profile.streams.directStream + profile.streams.transcode;
  // The server the figures on screen cover (a server just picked shows once its figures arrive).
  const shownServer = profile.serverId
    ? profile.servers.find((server) => server.id === profile.serverId)
    : multiServer ? null : profile.servers[0];
  const serverTile = shownServer ? (
    <StatTile
      label="Server"
      value={shownServer.name}
      title={shownServer.name}
      tone={textClassOf((SERVER_TYPE_STYLES[shownServer.type] ?? DEFAULT_SERVER_STYLE).classes)}
    />
  ) : (
    <StatTile
      label="Servers"
      value={plural(profile.servers.length, "server")}
      title={profile.servers.map((server) => server.name).join(", ")}
    />
  );

  return (
    <div className="p-4 sm:p-6 lg:p-8">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        {backButton}
        {/* The page's filters, at the top right: the server switch (several servers), then the time filter. */}
        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
          {multiServer && (
            <div role="group" aria-label="Server" className="inline-flex h-9 max-w-full items-center gap-1 overflow-x-auto rounded-lg border p-1">
              <Segment active={serverId == null} href={mediaUserUrl(username, null, range) ?? ""}>All Servers</Segment>
              {profile.servers.map((server) => (
                <Segment key={server.id} active={serverId === server.id} href={mediaUserUrl(username, server.id, range) ?? ""}>
                  {server.name}
                  <span className="font-mono text-[11px] tabular-nums opacity-70">{server.plays.toLocaleString()}</span>
                </Segment>
              ))}
            </div>
          )}
          <div role="group" aria-label="Time" className="inline-flex h-9 max-w-full items-center gap-1 overflow-x-auto rounded-lg border p-1">
            {USER_RANGES.map((r) => (
              <Segment key={r.key} active={range === r.key} href={mediaUserUrl(username, serverId, r.key) ?? ""}>
                {r.label}
              </Segment>
            ))}
          </div>
        </div>
      </div>
      <div aria-busy={stale} className={cn("transition-opacity duration-200", stale && "opacity-60")}>
      <PageHeader
        className="mb-4"
        title={
          <span className="flex items-center gap-3">
            <UserAvatar
              name={username}
              src={mediaServerAvatarUrl(username, avatarServerId)}
              size="lg"
              className="h-12 w-12 text-lg sm:h-14 sm:w-14"
            />
            <span className="min-w-0 [overflow-wrap:anywhere]">{username}</span>
          </span>
        }
        meta={
          <DotSeparated className="font-mono text-xs text-faint">
            <span>{plural(totals.plays, "play")}{rangePhrase && ` in ${rangePhrase}`}</span>
            {totals.firstPlayedAt && <span>first played {formatDate(totals.firstPlayedAt)}</span>}
            {totals.lastPlayedAt && <span>last played {formatRelativeDate(totals.lastPlayedAt).toLowerCase()}</span>}
          </DotSeparated>
        }
        actions={
          historyHref && (
            <Button variant="outline" asChild>
              <Link href={historyHref}>
                <History />
                View All History
              </Link>
            </Button>
          )
        }
      />

      {/* Where and what: the server(s), then the plays per media type. */}
      <div className={cn(STAT_TILE_GRID_CLASS, IDENTITY_GRID_COLUMNS[Math.min(1 + typeChips.length, 4)], "mb-3")}>
        {serverTile}
        {typeChips.map(({ type, plays }) => (
          <StatTile
            key={type}
            label={`${MEDIA_TYPE_LABELS[type] ?? type} Plays`}
            value={plays.toLocaleString()}
            tone={textClassOf(MEDIA_TYPE_BADGE_COLORS[type])}
          />
        ))}
      </div>

      <div className={STAT_TILE_GRID_CLASS}>
        <StatTile label="Plays" value={totals.plays.toLocaleString()} tone={totals.plays > 0 ? "text-green" : undefined} />
        <StatTile
          label="Watch Time"
          value={totals.watchTimeMs > 0 ? formatDurationLarge(totals.watchTimeMs) : "-"}
          title="Recorded watch time where the play has one, else the runtime of a completed play"
        />
        <StatTile
          label="Titles"
          value={totals.items.toLocaleString()}
          title={[
            plural(totals.movies, "movie"),
            `${plural(totals.episodes, "episode")} of ${plural(totals.shows, "show")}`,
            `${plural(totals.tracks, "track")} by ${plural(totals.artists, "artist")}`,
          ].join(" · ")}
        />
        <StatTile
          label="Last Played"
          value={totals.lastPlayedAt ? formatRelativeDate(totals.lastPlayedAt) : "Never"}
          title={totals.lastPlayedAt ? formatWatchedAt(totals.lastPlayedAt) : undefined}
        />
      </div>

      <DetailSections>
        <ActivitySection activity={profile.activity} range={profile.range} />

        {(profile.topShows.length > 0 || profile.topMovies.length > 0 || profile.topArtists.length > 0) && (
          <section>
            <SectionHeading title="Most Played" />
            <div className="grid items-start gap-4 lg:grid-cols-2 2xl:grid-cols-3">
              <TopList
                title="Shows"
                icon={Tv}
                rows={profile.topShows}
                hrefOf={(row) => `/library/series/show/${row.mediaItemId}`}
                imageOf={(row) => `/api/media/${row.mediaItemId}/image?type=parent`}
                unitOf={(row) => plural(row.items, "episode")}
              />
              <TopList
                title="Movies"
                icon={Film}
                rows={profile.topMovies}
                hrefOf={(row) => `/library/movies/${row.mediaItemId}`}
                imageOf={(row) => `/api/media/${row.mediaItemId}/image`}
                unitOf={(row) => (row.year ? String(row.year) : null)}
              />
              <TopList
                title="Artists"
                icon={Disc3}
                rows={profile.topArtists}
                hrefOf={(row) => `/library/music/artist/${row.mediaItemId}`}
                imageOf={(row) => `/api/media/${row.mediaItemId}/image?type=parent`}
                unitOf={(row) => plural(row.items, "track")}
              />
            </div>
          </section>
        )}

        {(profile.platforms.length > 0 || profile.devices.length > 0 || decided > 0) && (
          <section>
            <SectionHeading title="Playback" />
            <div className="grid items-start gap-4 md:grid-cols-2">
              <BreakdownList title="Platforms" icon={MonitorSmartphone} rows={profile.platforms} />
              <BreakdownList title="Devices" icon={Monitor} rows={profile.devices} />
            </div>
            {decided > 0 && (
              <div className="mt-4 flex flex-wrap items-center gap-2">
                <span className="eyebrow mr-1">Stream</span>
                {DECISIONS.filter((d) => profile.streams[d.key] > 0).map((d) => (
                  <ColorChip key={d.key} className={decisionChipClass(d.kind)}>
                    {d.label}
                    <span className="ml-1.5 font-mono tabular-nums opacity-80">
                      {Math.round((profile.streams[d.key] / decided) * 100)}%
                    </span>
                  </ColorChip>
                ))}
                <span className="text-xs text-muted-foreground">of {plural(decided, "play")} with stream detail</span>
              </div>
            )}
          </section>
        )}

        <RecentHistorySection
          username={username}
          serverId={profile.serverId}
          since={profile.since}
          rangePhrase={rangePhrase}
          multiServer={multiServer && !profile.serverId}
        />

        <RequestsSection username={username} since={profile.since} />
      </DetailSections>
      </div>
    </div>
  );
}

export default function UserPage() {
  const searchParams = useSearchParams();
  const username = searchParams.get(USER_NAME_PARAM) ?? "";
  const serverId = searchParams.get(USER_SERVER_PARAM) || null;
  // An unknown range in a hand-edited link reads as all time.
  const range = parseUserRange(searchParams.get(USER_RANGE_PARAM)) ?? "all";
  if (!username) {
    return (
      <div className="p-4 sm:p-6 lg:p-8">
        <EmptyState icon={UserRoundSearch} title="No user named" description="Open a user from History, a play list or the Stream Manager." />
      </div>
    );
  }
  // Keyed by the user: another user's page starts from its own state.
  return <UserView key={username} username={username} serverId={serverId} range={range} />;
}
