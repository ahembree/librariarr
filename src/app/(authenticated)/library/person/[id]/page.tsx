"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, Calendar, Clapperboard, Film, HardDrive, Layers, List, PenLine, Tv, UserRound, UserRoundSearch } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { UserAvatar } from "@/components/user-avatar";
import { MediaCard, MediaCardPlaceholder } from "@/components/media-card";
import { MediaHoverPopover, hoverDataFromListItem, hoverDataFromSeriesGroup, hoverSummaryUrl } from "@/components/media-hover-popover";
import { MetadataLine, MetadataItem } from "@/components/metadata-line";
import { MediaGridSkeleton } from "@/components/skeletons";
import { VirtualCardGrid, type GridCardContext } from "@/components/virtual-card-grid";
import { useChipColors } from "@/components/chip-color-provider";
import { qualityChips, qualitySegments } from "@/lib/media/quality-chips";
import { formatFileSize } from "@/lib/format";
import { selectListItems } from "@/lib/media/paged-list";
import { useApiResource } from "@/hooks/use-api-resource";
import { useCardSize } from "@/hooks/use-card-size";
import { useCardDisplay } from "@/hooks/use-card-display";
import { useHashTab } from "@/hooks/use-hash-tab";
import { useLibraryList } from "@/hooks/use-library-list";
import { useScrollRestoration } from "@/hooks/use-scroll-restoration";
import { useServers } from "@/hooks/use-servers";
import { useVirtualPosterGrid, POSTER_ASPECT } from "@/hooks/use-virtual-poster-grid";
import { LIBRARY_CARD_CONTENT_HEIGHT } from "@/hooks/use-library-grid";
import { isCreditKind } from "@/lib/people/person-key";
import { PERSON_ROLES, formatTitleCredits, personUrl, type CreditKind, type TitleCredit } from "@/lib/people/types";
import type { MediaListItem } from "@/lib/types";

interface Person {
  id: string;
  name: string;
  imageUrl: string | null;
  counts: { movies: number; series: number };
  kinds: Record<CreditKind, { movies: number; series: number }>;
  sameName: Array<{ id: string; name: string; creditCount: number }>;
}

type PersonMovie = MediaListItem & { credit?: TitleCredit[] };

interface PersonSeries {
  parentTitle: string;
  seriesKey: string | null;
  mediaItemId: string;
  episodeCount: number;
  seasonCount: number;
  totalSize: string;
  lastPlayed: string | null;
  addedAt: string | null;
  qualityCounts: Record<string, number>;
  servers?: Array<{ serverId: string; serverName: string; serverType: string }>;
  summary?: string | null;
  genres?: string[] | null;
  studio?: string | null;
  contentRating?: string | null;
  rating?: number | null;
  ratingImage?: string | null;
  audienceRating?: number | null;
  audienceRatingImage?: string | null;
  year?: number | null;
  credit?: TitleCredit[];
}

const TABS = ["movies", "series"] as const;
type Tab = (typeof TABS)[number];

const PERSON_EVENTS = ["sync:completed", "server:changed"] as const;
const selectPerson = (body: { person: Person }) => body.person;
const selectSeries = (body: { series?: PersonSeries[] }) => body.series;
const movieKey = (movie: PersonMovie) => movie.id;
const seriesKeyOf = (s: PersonSeries) => s.seriesKey ?? s.parentTitle;
const POSTER_PLACEHOLDER = <MediaCardPlaceholder aspectRatio="poster" />;

const KIND_ICONS: Record<CreditKind, typeof UserRound> = { ACTOR: UserRound, DIRECTOR: Clapperboard, WRITER: PenLine };

/** How the person is credited on the card's title, as its first line. */
function CreditLine({ credit }: { credit: TitleCredit[] | undefined }) {
  if (!credit || credit.length === 0) return null;
  const Icon = KIND_ICONS[credit[0].kind];
  return <MetadataItem icon={<Icon />}>{formatTitleCredits(credit)}</MetadataItem>;
}

/** One choice of a small segmented switch. */
function Segment({ active, onClick, disabled, children }: { active: boolean; onClick: () => void; disabled?: boolean; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-[13px] font-medium whitespace-nowrap transition-colors sm:px-3",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
        active ? "bg-brand-dim text-brand-bright" : "text-muted-foreground hover:bg-surface-2 hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

function listParamsFor(personId: string, role: CreditKind | null, serverId: string, sort: Record<string, string>) {
  const params = new URLSearchParams({ personId, ...sort });
  if (role) params.set("creditKind", role);
  if (serverId !== "all") params.set("serverId", serverId);
  return params;
}

function PersonMovies({ personId, role, serverId, multiServer }: { personId: string; role: CreditKind | null; serverId: string; multiServer: boolean }) {
  const { columns } = useCardSize();
  const { getHex } = useChipColors();
  const { show, showServers } = useCardDisplay("MOVIE");
  // A filmography: newest first.
  const { items, loading, requestRange } = useLibraryList({
    url: "/api/media/movies",
    params: listParamsFor(personId, role, serverId, { sortBy: "year", sortOrder: "desc" }),
    select: selectListItems<PersonMovie>,
    syncScope: { types: "MOVIE", serverId },
    debounceMs: 0,
  });
  const grid = useVirtualPosterGrid({
    count: items.length,
    columns,
    aspect: POSTER_ASPECT,
    contentHeight: LIBRARY_CARD_CONTENT_HEIGHT,
    scrollElement: "main",
    layoutKey: `movies:${loading}`,
  });
  const { markChildNavigation } = useScrollRestoration(`/library/person/${personId}#movies`, !loading && items.length > 0, undefined, undefined, {
    getFirstVisibleIndex: grid.getFirstVisibleIndex,
    scrollToIndex: grid.scrollToIndex,
  });
  const serverChips = showServers && multiServer;
  const renderCard = useCallback(
    (movie: PersonMovie, { priority }: GridCardContext) => (
      <MediaCard
        priority={priority}
        imageUrl={`/api/media/${movie.id}/image`}
        title={movie.title}
        fallbackIcon="movie"
        href={`/library/movies/${movie.id}`}
        prefetchMediaId={movie.id}
        onClick={markChildNavigation}
        metadata={
          <MetadataLine stacked>
            <CreditLine credit={movie.credit} />
            {movie.year && <MetadataItem icon={<Calendar />}>{movie.year}</MetadataItem>}
            {formatFileSize(movie.fileSize) && <MetadataItem icon={<HardDrive />}>{formatFileSize(movie.fileSize)}</MetadataItem>}
          </MetadataLine>
        }
        qualityBar={qualitySegments(qualityChips(movie, "video"), getHex, (toggle) => show("badges", toggle))}
        servers={serverChips ? movie.servers : undefined}
        hoverContent={<MediaHoverPopover summaryUrl={hoverSummaryUrl(movie.id)} data={hoverDataFromListItem(movie)} />}
      />
    ),
    [show, getHex, serverChips, markChildNavigation],
  );

  if (loading) return <MediaGridSkeleton />;
  if (items.length === 0) return <EmptyState icon={Film} title="No movies found." />;
  return (
    <VirtualCardGrid
      grid={grid}
      items={items}
      getKey={movieKey}
      renderItem={renderCard}
      placeholder={POSTER_PLACEHOLDER}
      onVisibleRange={requestRange}
    />
  );
}

function PersonShows({ personId, role, serverId, multiServer }: { personId: string; role: CreditKind | null; serverId: string; multiServer: boolean }) {
  const { columns } = useCardSize();
  const { getHex } = useChipColors();
  const { show, showServers } = useCardDisplay("SERIES");
  const { items, loading, requestRange } = useLibraryList({
    url: "/api/media/series/grouped",
    params: listParamsFor(personId, role, serverId, { sortBy: "parentTitle", sortOrder: "asc" }),
    select: selectSeries,
    syncScope: { types: "SERIES", serverId },
    debounceMs: 0,
  });
  const grid = useVirtualPosterGrid({
    count: items.length,
    columns,
    aspect: POSTER_ASPECT,
    contentHeight: LIBRARY_CARD_CONTENT_HEIGHT,
    scrollElement: "main",
    layoutKey: `series:${loading}`,
  });
  const { markChildNavigation } = useScrollRestoration(`/library/person/${personId}#series`, !loading && items.length > 0, undefined, undefined, {
    getFirstVisibleIndex: grid.getFirstVisibleIndex,
    scrollToIndex: grid.scrollToIndex,
  });
  const serverChips = showServers && multiServer;
  const renderCard = useCallback(
    (s: PersonSeries, { priority }: GridCardContext) => (
      <MediaCard
        priority={priority}
        imageUrl={`/api/media/${s.mediaItemId}/image?type=parent`}
        title={s.parentTitle}
        fallbackIcon="series"
        href={`/library/series/show/${s.mediaItemId}`}
        prefetchMediaId={s.mediaItemId}
        onClick={markChildNavigation}
        metadata={
          <MetadataLine stacked>
            <CreditLine credit={s.credit} />
            {s.seasonCount > 0 && (
              <MetadataItem icon={<Layers />}>{s.seasonCount} {s.seasonCount === 1 ? "season" : "seasons"}</MetadataItem>
            )}
            <MetadataItem icon={<List />}>{s.episodeCount} ep</MetadataItem>
          </MetadataLine>
        }
        qualityBar={qualitySegments(
          qualityChips({ qualityCounts: s.qualityCounts }, "video"),
          getHex,
          (toggle) => show("badges", toggle),
        )}
        servers={serverChips ? s.servers : undefined}
        hoverContent={<MediaHoverPopover data={hoverDataFromSeriesGroup(s)} />}
      />
    ),
    [show, getHex, serverChips, markChildNavigation],
  );

  if (loading) return <MediaGridSkeleton />;
  if (items.length === 0) return <EmptyState icon={Tv} title="No series found." />;
  return (
    <VirtualCardGrid
      grid={grid}
      items={items}
      getKey={seriesKeyOf}
      renderItem={renderCard}
      placeholder={POSTER_PLACEHOLDER}
      onVisibleRange={requestRange}
    />
  );
}

function PersonView({ id }: { id: string }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { servers, selectedServerId } = useServers();
  const { data: person, loading, error } = useApiResource<Person, { person: Person }>(`/api/people/${encodeURIComponent(id)}`, {
    select: selectPerson,
    realtime: PERSON_EVENTS,
  });
  // The kind of credit listed: all of them, or the one a link asked for
  // (`?role=DIRECTOR` from a director's name).
  const requestedRole = searchParams.get("role");
  const [role, setRole] = useState<CreditKind | null>(isCreditKind(requestedRole) ? requestedRole : null);
  const [hashTab, setTab] = useHashTab<Tab>(TABS, "movies");

  const goBack = useCallback(() => {
    // A page opened directly has nowhere to go back to.
    if (window.history.length > 1) router.back();
    else router.push("/library/movies");
  }, [router]);

  const back = (
    <Button variant="ghost" size="sm" onClick={goBack} className="-ml-2 mb-3 text-muted-foreground">
      <ArrowLeft />
      Back
    </Button>
  );

  if (!person) {
    return (
      <div className="p-4 sm:p-6 lg:p-8">
        {back}
        {loading ? (
          <MediaGridSkeleton />
        ) : (
          <EmptyState
            icon={UserRoundSearch}
            title="Person not found"
            description={
              error === "Not found"
                ? "Nothing in your libraries credits this person. A sync may have found them to be the same person as another entry: open them again from a movie or show."
                : "This person could not be loaded."
            }
          />
        )}
      </div>
    );
  }

  // The kinds this person holds at all, in the filter's order. A role with
  // nothing behind it is not offered, and a role asked for that they do not
  // hold falls back to everything.
  const roles = PERSON_ROLES.filter(({ kind }) => person.kinds[kind].movies + person.kinds[kind].series > 0);
  const activeRole = role && roles.some((r) => r.kind === role) ? role : null;
  const counts = activeRole ? person.kinds[activeRole] : person.counts;
  // The tab on screen: the hash's, unless that list is empty and the other is not.
  const tab: Tab = hashTab === "movies"
    ? (counts.movies === 0 && counts.series > 0 ? "series" : "movies")
    : (counts.series === 0 && counts.movies > 0 ? "movies" : "series");
  const multiServer = servers.length > 1;

  return (
    <div className="p-4 sm:p-6 lg:p-8">
      {back}
      <PageHeader
        className="mb-4"
        title={
          <span className="flex items-center gap-3">
            <UserAvatar name={person.name} src={person.imageUrl} size="lg" className="h-12 w-12 text-lg sm:h-14 sm:w-14" />
            <span className="min-w-0 break-words">{person.name}</span>
          </span>
        }
        meta={
          <span className="font-mono text-xs text-faint">
            {person.counts.movies.toLocaleString()} {person.counts.movies === 1 ? "movie" : "movies"} · {person.counts.series.toLocaleString()} series
          </span>
        }
      />

      {person.sameName.length > 0 && (
        <p className="mb-4 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
          <span className="eyebrow">Others with this name</span>
          {person.sameName.map((other) => (
            <Link
              key={other.id}
              href={personUrl(other.id)}
              className="rounded-sm underline decoration-border underline-offset-4 transition-colors hover:text-primary hover:decoration-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {other.name} ({other.creditCount.toLocaleString()} {other.creditCount === 1 ? "credit" : "credits"})
            </Link>
          ))}
        </p>
      )}

      <div className="mb-6 flex flex-wrap items-center gap-3">
        <div role="group" aria-label="Library" className="inline-flex h-9 max-w-full items-center gap-1 overflow-x-auto rounded-lg border p-1">
          {/* A list with nothing in it under the credit chosen cannot be opened. */}
          <Segment active={tab === "movies"} onClick={() => setTab("movies")} disabled={counts.movies === 0 && counts.series > 0}>
            <Film className="h-3.5 w-3.5" />
            Movies
            <span className="font-mono text-[11px] tabular-nums opacity-70">{counts.movies.toLocaleString()}</span>
          </Segment>
          <Segment active={tab === "series"} onClick={() => setTab("series")} disabled={counts.series === 0 && counts.movies > 0}>
            <Tv className="h-3.5 w-3.5" />
            Series
            <span className="font-mono text-[11px] tabular-nums opacity-70">{counts.series.toLocaleString()}</span>
          </Segment>
        </div>
        {roles.length > 1 && (
          <div role="group" aria-label="Credit" className="inline-flex h-9 max-w-full items-center gap-1 overflow-x-auto rounded-lg border p-1">
            <Segment active={activeRole === null} onClick={() => setRole(null)}>All</Segment>
            {roles.map(({ kind, label }) => (
              <Segment key={kind} active={activeRole === kind} onClick={() => setRole(kind)}>{label}</Segment>
            ))}
          </div>
        )}
      </div>

      {tab === "movies" ? (
        <PersonMovies personId={person.id} role={activeRole} serverId={selectedServerId} multiServer={multiServer} />
      ) : (
        <PersonShows personId={person.id} role={activeRole} serverId={selectedServerId} multiServer={multiServer} />
      )}
    </div>
  );
}

export default function PersonPage() {
  const { id } = useParams<{ id: string }>();
  // Keyed by the person: a link to a namesake starts from their own tabs and filter.
  return <PersonView key={id} id={id} />;
}
