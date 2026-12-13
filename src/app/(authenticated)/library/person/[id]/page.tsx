"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, Calendar, Clapperboard, Columns3, Film, Layers, PenLine, Tv, UserRound, UserRoundSearch } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { LibraryToolbar } from "@/components/library-toolbar";
import { ListSearchInput } from "@/components/list-search-input";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { UserAvatar } from "@/components/user-avatar";
import { MediaCard, MediaCardPlaceholder } from "@/components/media-card";
import { MediaHoverPopover, hoverDataFromListItem, hoverDataFromSeriesGroup, hoverSummaryUrl } from "@/components/media-hover-popover";
import { MetadataLine, MetadataItem } from "@/components/metadata-line";
import { MediaGridSkeleton } from "@/components/skeletons";
import { DataTable, type DataTableColumn } from "@/components/data-table";
import { QualityChips } from "@/components/quality-chips";
import { VirtualCardGrid, type GridCardContext } from "@/components/virtual-card-grid";
import { useChipColors } from "@/components/chip-color-provider";
import { qualityChips, qualitySegments } from "@/lib/media/quality-chips";
import { formatDate, formatDuration, formatFileSize } from "@/lib/format";
import { selectListItems } from "@/lib/media/paged-list";
import { useApiResource } from "@/hooks/use-api-resource";
import { useCardSize } from "@/hooks/use-card-size";
import { useCardDisplay } from "@/hooks/use-card-display";
import { useHashTab } from "@/hooks/use-hash-tab";
import { useLocalStorage } from "@/hooks/use-local-storage";
import { useStoredSet } from "@/hooks/use-stored-set";
import { useLibraryList } from "@/hooks/use-library-list";
import type { LibraryViewMode } from "@/hooks/use-library-list-state";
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

type SortOrder = "asc" | "desc";
const flip = (order: SortOrder): SortOrder => (order === "asc" ? "desc" : "asc");

const muted = "text-muted-foreground";

/** How the person is credited on the row's title: "as Lead", "Director", "Guest · 3 ep". */
function creditText(credit: TitleCredit[] | undefined): string {
  return credit && credit.length > 0 ? formatTitleCredits(credit) : "-";
}

// Module-level: built inline, the columns would be new on every render. Each
// sortable column's id is a sort its route answers: the table shows the
// server's order, since the page holds only the pages read.
const MOVIE_TABLE_COLUMNS: DataTableColumn<PersonMovie>[] = [
  { id: "title", header: "Title", defaultWidth: 260, accessor: (m) => <span className="font-medium">{m.title}</span>, sortValue: (m) => m.title, className: "max-w-[320px] truncate" },
  { id: "credit", header: "Credit", defaultWidth: 200, accessor: (m) => creditText(m.credit), className: `max-w-[260px] truncate ${muted}` },
  { id: "year", header: "Year", defaultWidth: 80, accessor: (m) => m.year ?? "-", sortValue: (m) => m.year ?? 0, className: muted },
  { id: "duration", header: "Duration", defaultWidth: 100, accessor: (m) => formatDuration(m.duration) || "-", sortValue: (m) => m.duration ?? 0, className: muted },
  { id: "fileSize", header: "Size", defaultWidth: 100, accessor: (m) => formatFileSize(m.fileSize) || "-", sortValue: (m) => Number(m.fileSize ?? 0), className: muted },
  { id: "quality", header: "Quality", defaultWidth: 200, accessor: (m) => <QualityChips chips={qualityChips(m, "video")} /> },
  { id: "lastPlayedAt", header: "Last Played", defaultWidth: 120, accessor: (m) => formatDate(m.lastPlayedAt, "Never"), sortValue: (m) => (m.lastPlayedAt ? new Date(m.lastPlayedAt).getTime() : 0), className: muted },
  { id: "addedAt", header: "Added", defaultWidth: 100, accessor: (m) => formatDate(m.addedAt), sortValue: (m) => (m.addedAt ? new Date(m.addedAt).getTime() : 0), className: muted },
];

const SERIES_TABLE_COLUMNS: DataTableColumn<PersonSeries>[] = [
  { id: "parentTitle", header: "Title", defaultWidth: 260, accessor: (s) => <span className="font-medium">{s.parentTitle}</span>, sortValue: (s) => s.parentTitle, className: "max-w-[320px] truncate" },
  { id: "credit", header: "Credit", defaultWidth: 200, accessor: (s) => creditText(s.credit), className: `max-w-[260px] truncate ${muted}` },
  { id: "seasonCount", header: "Seasons", defaultWidth: 90, accessor: (s) => s.seasonCount, sortValue: (s) => s.seasonCount, className: muted },
  { id: "episodeCount", header: "Episodes", defaultWidth: 90, accessor: (s) => s.episodeCount, sortValue: (s) => s.episodeCount, className: muted },
  { id: "totalSize", header: "Size", defaultWidth: 100, accessor: (s) => formatFileSize(s.totalSize), sortValue: (s) => Number(s.totalSize), className: muted },
  { id: "quality", header: "Quality", defaultWidth: 200, accessor: (s) => <QualityChips chips={qualityChips({ qualityCounts: s.qualityCounts }, "video")} /> },
  { id: "lastPlayed", header: "Last Watched", defaultWidth: 120, accessor: (s) => formatDate(s.lastPlayed, "Never"), sortValue: (s) => (s.lastPlayed ? new Date(s.lastPlayed).getTime() : 0), className: muted },
  { id: "addedAt", header: "Added", defaultWidth: 100, accessor: (s) => formatDate(s.addedAt), sortValue: (s) => (s.addedAt ? new Date(s.addedAt).getTime() : 0), className: muted },
];

// The table's popover carries the poster as its hero, since a row shows none;
// the card's passes the same fields.
function movieTableHover(movie: PersonMovie) {
  return <MediaHoverPopover summaryUrl={hoverSummaryUrl(movie.id)} imageUrl={`/api/media/${movie.id}/image`} data={hoverDataFromListItem(movie)} />;
}
function seriesTableHover(s: PersonSeries) {
  return <MediaHoverPopover imageUrl={`/api/media/${s.mediaItemId}/image?type=parent`} data={hoverDataFromSeriesGroup(s)} />;
}

// The sorts each listing route answers, as the library pages offer them.
const MOVIE_SORT_OPTIONS = [
  { value: "title", label: "Name" },
  { value: "year", label: "Year" },
  { value: "addedAt", label: "Date Added" },
  { value: "lastPlayedAt", label: "Last Played" },
  { value: "fileSize", label: "File Size" },
  { value: "duration", label: "Duration" },
  { value: "rating", label: "Rating" },
];
const SERIES_SORT_OPTIONS = [
  { value: "parentTitle", label: "Name" },
  { value: "seasonCount", label: "Seasons" },
  { value: "episodeCount", label: "Episodes" },
  { value: "totalSize", label: "Size" },
  { value: "lastPlayed", label: "Last Watched" },
  { value: "addedAt", label: "Date Added" },
];

interface ListSort {
  sortBy: string;
  sortOrder: SortOrder;
}
// A filmography reads newest first; shows by name.
const DEFAULT_SORTS: Record<Tab, ListSort> = {
  movies: { sortBy: "year", sortOrder: "desc" },
  series: { sortBy: "parentTitle", sortOrder: "asc" },
};
/** The column a row is named by: always shown. */
const TITLE_COLUMNS: ReadonlySet<string> = new Set(["title", "parentTitle"]);
/** How long typing rests before the list is searched. */
const SEARCH_DEBOUNCE_MS = 300;

interface PersonListProps<T> {
  personId: string;
  role: CreditKind | null;
  serverId: string;
  multiServer: boolean;
  viewMode: LibraryViewMode;
  sort: ListSort;
  onSortChange: (sortBy: string, sortOrder: SortOrder) => void;
  /** The title search in force (already debounced), or "". */
  search: string;
  /** The table's columns, less the ones hidden. */
  columns: DataTableColumn<T>[];
}

const KIND_ICONS: Record<CreditKind, typeof UserRound> = { ACTOR: UserRound, DIRECTOR: Clapperboard, WRITER: PenLine };

/**
 * How the person is credited on the card's title, leading its lines. A part's
 * name is what the page is read for, so it wraps instead of being cut after
 * one line (the card's other facts share the line below): over three lines,
 * or two when the card also draws server chips (`compact`). A longer one is
 * clamped there, with the whole of it as the tooltip.
 */
function CreditLine({ credit, compact }: { credit: TitleCredit[] | undefined; compact: boolean }) {
  if (!credit || credit.length === 0) return null;
  const Icon = KIND_ICONS[credit[0].kind];
  const text = formatTitleCredits(credit);
  return (
    <span className="flex min-w-0 items-start gap-1" title={text}>
      <span className="mt-0.5 shrink-0 opacity-60 [&_svg]:h-3 [&_svg]:w-3"><Icon /></span>
      <span className={cn("break-words", compact ? "line-clamp-2" : "line-clamp-3")}>{text}</span>
    </span>
  );
}

/** The card's other facts on one line ("2015 · 2.00 GB"), so the credit above has two. */
function FactsLine({ icon, facts }: { icon: React.ReactElement; facts: Array<string | number | false | null | undefined> }) {
  const shown = facts.filter((fact) => fact !== false && fact !== null && fact !== undefined && fact !== "");
  if (shown.length === 0) return null;
  return <MetadataItem icon={icon}>{shown.join(" · ")}</MetadataItem>;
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

function listParamsFor(personId: string, role: CreditKind | null, serverId: string, sort: ListSort, search: string) {
  const params = new URLSearchParams({ personId, sortBy: sort.sortBy, sortOrder: sort.sortOrder });
  if (search) params.set("search", search);
  if (role) params.set("creditKind", role);
  if (serverId !== "all") params.set("serverId", serverId);
  return params;
}

function PersonMovies({ personId, role, serverId, multiServer, viewMode, sort, onSortChange, search, columns: tableColumns }: PersonListProps<PersonMovie>) {
  const router = useRouter();
  const { columns } = useCardSize();
  const { getHex } = useChipColors();
  const { show, showServers } = useCardDisplay("MOVIE");
  const { items, loading, requestRange } = useLibraryList({
    url: "/api/media/movies",
    params: listParamsFor(personId, role, serverId, sort, search),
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
    // The grid remounts behind the skeleton and on a view switch.
    layoutKey: `movies:${viewMode}:${loading}`,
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
            <CreditLine credit={movie.credit} compact={serverChips} />
            <FactsLine icon={<Calendar />} facts={[movie.year, formatFileSize(movie.fileSize)]} />
          </MetadataLine>
        }
        qualityBar={qualitySegments(qualityChips(movie, "video"), getHex, (toggle) => show("badges", toggle))}
        servers={serverChips ? movie.servers : undefined}
        hoverContent={<MediaHoverPopover summaryUrl={hoverSummaryUrl(movie.id)} data={hoverDataFromListItem(movie)} />}
      />
    ),
    [show, getHex, serverChips, markChildNavigation],
  );

  const openMovie = useCallback(
    (movie: PersonMovie) => {
      markChildNavigation();
      router.push(`/library/movies/${movie.id}`);
    },
    [markChildNavigation, router],
  );

  if (loading) return <MediaGridSkeleton />;
  if (items.length === 0) return <EmptyState icon={Film} title={search ? `No movies match "${search}".` : "No movies found."} />;
  if (viewMode === "table") {
    return (
      <DataTable<PersonMovie>
        columns={tableColumns}
        data={items}
        keyExtractor={movieKey}
        defaultSortId={sort.sortBy}
        defaultSortOrder={sort.sortOrder}
        onSortChange={onSortChange}
        resizeStorageKey="dt-widths-person-movies"
        onRowClick={openMovie}
        renderHoverContent={movieTableHover}
        onVisibleRange={requestRange}
      />
    );
  }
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

function PersonShows({ personId, role, serverId, multiServer, viewMode, sort, onSortChange, search, columns: tableColumns }: PersonListProps<PersonSeries>) {
  const router = useRouter();
  const { columns } = useCardSize();
  const { getHex } = useChipColors();
  const { show, showServers } = useCardDisplay("SERIES");
  const { items, loading, requestRange } = useLibraryList({
    url: "/api/media/series/grouped",
    params: listParamsFor(personId, role, serverId, sort, search),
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
    layoutKey: `series:${viewMode}:${loading}`,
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
            <CreditLine credit={s.credit} compact={serverChips} />
            <FactsLine
              icon={<Layers />}
              facts={[s.seasonCount > 0 && `${s.seasonCount} ${s.seasonCount === 1 ? "season" : "seasons"}`, `${s.episodeCount} ep`]}
            />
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

  const openShow = useCallback(
    (s: PersonSeries) => {
      markChildNavigation();
      router.push(`/library/series/show/${s.mediaItemId}`);
    },
    [markChildNavigation, router],
  );

  if (loading) return <MediaGridSkeleton />;
  if (items.length === 0) return <EmptyState icon={Tv} title={search ? `No series match "${search}".` : "No series found."} />;
  if (viewMode === "table") {
    return (
      <DataTable<PersonSeries>
        columns={tableColumns}
        data={items}
        keyExtractor={seriesKeyOf}
        defaultSortId={sort.sortBy}
        defaultSortOrder={sort.sortOrder}
        onSortChange={onSortChange}
        resizeStorageKey="dt-widths-person-series"
        onRowClick={openShow}
        renderHoverContent={seriesTableHover}
        onVisibleRange={requestRange}
      />
    );
  }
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
  // Cards or a table, remembered as the library pages remember theirs.
  const [storedViewMode, setViewMode] = useLocalStorage<LibraryViewMode>("person-view-mode", "cards");
  const viewMode: LibraryViewMode = storedViewMode === "table" ? "table" : "cards";
  const { size: cardSize, setSize: setCardSize } = useCardSize();

  // Each list keeps its own sort; the toolbar and the table's headings both set it.
  const [sorts, setSorts] = useState<Record<Tab, ListSort>>(DEFAULT_SORTS);
  const setMovieSort = useCallback((sortBy: string, sortOrder: SortOrder) => setSorts((all) => ({ ...all, movies: { sortBy, sortOrder } })), []);
  const setSeriesSort = useCallback((sortBy: string, sortOrder: SortOrder) => setSorts((all) => ({ ...all, series: { sortBy, sortOrder } })), []);

  // One search for both lists: the title typed, applied once typing rests.
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    const next = searchInput.trim();
    if (!next) return;
    const timer = setTimeout(() => setSearch(next), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput]);
  const onSearchInput = useCallback((value: string) => {
    setSearchInput(value);
    // Clearing the box answers at once.
    if (!value.trim()) setSearch("");
  }, []);

  // The table's hidden columns, remembered per list.
  const [hiddenMovieColumns, movieColumnActions] = useStoredSet("person-movies-hidden-columns");
  const [hiddenSeriesColumns, seriesColumnActions] = useStoredSet("person-series-hidden-columns");
  const movieColumns = useMemo(() => MOVIE_TABLE_COLUMNS.filter((col) => !hiddenMovieColumns.has(col.id)), [hiddenMovieColumns]);
  const seriesColumns = useMemo(() => SERIES_TABLE_COLUMNS.filter((col) => !hiddenSeriesColumns.has(col.id)), [hiddenSeriesColumns]);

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
  const sort = sorts[tab];
  const setSort = tab === "movies" ? setMovieSort : setSeriesSort;
  const allColumns: ReadonlyArray<{ id: string; header: React.ReactNode }> = tab === "movies" ? MOVIE_TABLE_COLUMNS : SERIES_TABLE_COLUMNS;
  const hiddenColumns = tab === "movies" ? hiddenMovieColumns : hiddenSeriesColumns;
  const columnActions = tab === "movies" ? movieColumnActions : seriesColumnActions;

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

      <div className="mb-3 flex flex-wrap items-center gap-3">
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

      <div className="mb-6 flex flex-wrap items-center gap-2 sm:gap-3">
        <LibraryToolbar
          viewMode={viewMode}
          onViewModeChange={setViewMode}
          cardSize={cardSize}
          onCardSizeChange={setCardSize}
          sortOptions={tab === "movies" ? MOVIE_SORT_OPTIONS : SERIES_SORT_OPTIONS}
          sortBy={sort.sortBy}
          sortOrder={sort.sortOrder}
          onSortChange={(field) => setSort(field, field === sort.sortBy ? flip(sort.sortOrder) : "asc")}
          onSortOrderToggle={() => setSort(sort.sortBy, flip(sort.sortOrder))}
        >
          {viewMode === "table" && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="default">
                  <Columns3 className="mr-1.5 h-3.5 w-3.5" />
                  Columns
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52 max-w-[calc(100vw-2rem)]">
                {allColumns.filter((col) => !TITLE_COLUMNS.has(col.id)).map((col) => (
                  <DropdownMenuCheckboxItem
                    key={col.id}
                    checked={!hiddenColumns.has(col.id)}
                    onCheckedChange={() => columnActions.toggle(col.id)}
                    onSelect={(e) => e.preventDefault()}
                  >
                    {col.header}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </LibraryToolbar>
        <ListSearchInput
          value={searchInput}
          onChange={onSearchInput}
          placeholder={tab === "movies" ? "Search movies..." : "Search series..."}
          label={tab === "movies" ? "Search this person's movies" : "Search this person's series"}
          className="w-full sm:w-64"
        />
      </div>

      {tab === "movies" ? (
        <PersonMovies personId={person.id} role={activeRole} serverId={selectedServerId} multiServer={multiServer} viewMode={viewMode}
          sort={sorts.movies} onSortChange={setMovieSort} search={search} columns={movieColumns}
        />
      ) : (
        <PersonShows personId={person.id} role={activeRole} serverId={selectedServerId} multiServer={multiServer} viewMode={viewMode}
          sort={sorts.series} onSortChange={setSeriesSort} search={search} columns={seriesColumns}
        />
      )}
    </div>
  );
}

export default function PersonPage() {
  const { id } = useParams<{ id: string }>();
  // Keyed by the person: a link to a namesake starts from their own tabs and filter.
  return <PersonView key={id} id={id} />;
}
