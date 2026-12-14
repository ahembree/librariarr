"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { ArrowLeft, Check, History, Pencil, RotateCcw, UserRoundSearch } from "lucide-react";
import { cn, generateId } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { DotSeparated } from "@/components/dot-separated";
import { InsightsSkeleton, MediaGridSkeleton } from "@/components/skeletons";
import { StatTile, STAT_TILE_GRID_CLASS } from "@/components/media-stat-tiles";
import { UserAvatar, mediaServerAvatarUrl } from "@/components/user-avatar";
import { lazyComponent } from "@/components/lazy-component";
import { RequestsCard, UserPageCardGrid } from "@/components/user-page/user-page-cards";
import { PROFILE_EVENTS, plural, type Profile } from "@/components/user-page/types";
import { useApiResource } from "@/hooks/use-api-resource";
import { useUserPageLayout } from "@/hooks/use-user-page-layout";
import { DEFAULT_SERVER_STYLE, SERVER_TYPE_STYLES } from "@/lib/server-styles";
import { MEDIA_TYPE_BADGE_COLORS, MEDIA_TYPE_LABELS } from "@/lib/theme/media-type-colors";
import { formatDate, formatDurationLarge, formatRelativeDate, formatWatchedAt } from "@/lib/format";
import { CUSTOM_CARD_DEFINITION, isCustomCardId, type CardEntry, type CustomCardConfig } from "@/lib/dashboard/card-registry";
import type { CardDisplay } from "@/lib/dashboard/card-display";
import type { CustomCardUserScope } from "@/lib/dashboard/custom-card-data";
import {
  USER_PAGE_CARDS,
  getDefaultUserPageCards,
  getUserPageCardDefinition,
  userPageCardChrome,
} from "@/lib/user-page/card-registry";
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

// Needed only while customizing: the add-card menu while editing, the custom
// card dialog once a custom card is edited.
const AddCardDropdown = lazyComponent(
  () => import("@/components/add-card-dropdown").then((m) => m.AddCardDropdown),
  () => null,
);
const CustomCardDialog = lazyComponent(
  () => import("@/components/custom-card-dialog").then((m) => m.CustomCardDialog),
  () => null,
);

const selectProfile = (body: { profile: Profile }) => body.profile;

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

/** The built-in cards the add-card menu offers. */
const ADD_CARD_OPTIONS = USER_PAGE_CARDS.map(({ id, label, description, icon }) => ({ id, label, description, icon }));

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

  // ── The customizable cards: one saved layout, drawn for every user ──
  const { cards, settled: layoutSettled, update } = useUserPageLayout();
  const [editMode, setEditMode] = useState(false);
  const [editingCustomCard, setEditingCustomCard] = useState<{ cardId: string; config: CustomCardConfig } | null>(null);
  // The edit dialog's code loads from the first edit on, then stays mounted.
  const [customCardDialogUsed, setCustomCardDialogUsed] = useState(false);
  if (editingCustomCard !== null && !customCardDialogUsed) setCustomCardDialogUsed(true);

  // The cards as last rendered, for the editing callbacks: they stay the same
  // functions across edits (the grid and its cards are memoised on them) and
  // still start from the current cards.
  const cardsRef = useRef(cards);
  useLayoutEffect(() => {
    cardsRef.current = cards;
  }, [cards]);
  const updateCards = useCallback(
    (next: CardEntry[]) => {
      cardsRef.current = next;
      update(next);
    },
    [update],
  );

  /** A custom card's display choices (type pick, hidden values), saved with the layout. */
  const handleDisplayChange = useCallback(
    (cardId: string, display: CardDisplay | undefined) => {
      updateCards(
        cardsRef.current.map((c) => {
          if (c.id !== cardId) return c;
          const { display: _old, ...rest } = c;
          void _old;
          return display ? { ...rest, display } : rest;
        }),
      );
    },
    [updateCards],
  );

  /** Remove a card, with an Undo that puts it back where it was. */
  const handleCardRemove = useCallback(
    (cardId: string) => {
      const current = cardsRef.current;
      const index = current.findIndex((c) => c.id === cardId);
      if (index === -1) return;
      const removed = current[index];
      updateCards(current.filter((c) => c.id !== cardId));
      toast(`Removed ${userPageCardChrome(removed).label}`, {
        action: {
          label: "Undo",
          onClick: () => {
            const now = cardsRef.current;
            if (now.some((c) => c.id === removed.id)) return;
            const at = Math.min(index, now.length);
            updateCards([...now.slice(0, at), removed, ...now.slice(at)]);
          },
        },
      });
    },
    [updateCards],
  );

  /** Put the default cards back, with an Undo that restores the layout it replaced. */
  const handleResetLayout = useCallback(() => {
    const previous = cardsRef.current;
    updateCards(getDefaultUserPageCards());
    toast("User page reset to the default layout", {
      action: { label: "Undo", onClick: () => updateCards(previous) },
    });
  }, [updateCards]);

  const handleAddCard = useCallback(
    (cardId: string) => {
      const def = getUserPageCardDefinition(cardId);
      if (!def || cardsRef.current.some((c) => c.id === cardId)) return;
      updateCards([...cardsRef.current, { id: cardId, size: def.defaultSize }]);
    },
    [updateCards],
  );

  const handleAddCustom = useCallback(
    (config: CustomCardConfig) => {
      updateCards([...cardsRef.current, { id: `custom-${generateId()}`, size: CUSTOM_CARD_DEFINITION.defaultSize, config }]);
    },
    [updateCards],
  );

  const handleConfigChange = useCallback((cardId: string, config: CustomCardConfig) => {
    if (isCustomCardId(cardId)) setEditingCustomCard({ cardId, config });
  }, []);

  const handleConfigSave = useCallback(
    (config: CustomCardConfig) => {
      if (!editingCustomCard) return;
      updateCards(cardsRef.current.map((c) => (c.id === editingCustomCard.cardId ? { ...c, config } : c)));
      setEditingCustomCard(null);
    },
    [editingCustomCard, updateCards],
  );

  const profileServerId = profile?.serverId ?? null;
  const since = profile?.since ?? null;
  // What a custom card counts: the items this account played in the figures' scope.
  const userScope = useMemo<CustomCardUserScope>(() => ({ username, since }), [username, since]);
  const availableTypes = useMemo(() => typeChips.map((t) => t.type as string), [typeChips]);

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
            <div className="mt-6 flex flex-col">
              <RequestsCard username={username} since={null} onlyWhenConfigured />
            </div>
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

      <section className="mt-8">
        <div className="mb-3 flex min-h-8 flex-wrap items-center justify-between gap-2">
          <h2 className="text-xl font-bold font-display">Stats</h2>
          <div className="flex flex-wrap items-center gap-2">
            {editMode && (
              <Button variant="outline" onClick={handleResetLayout} title="Put the default cards back (you can undo it)">
                <RotateCcw className="mr-2 h-4 w-4" />
                Reset
              </Button>
            )}
            {editMode && (
              <AddCardDropdown
                options={ADD_CARD_OPTIONS}
                existingCards={cards.map((c) => c.id)}
                onAdd={handleAddCard}
                onAddCustom={handleAddCustom}
                serverId={profile.serverId ?? undefined}
                availableTypes={availableTypes}
                userScope={userScope}
              />
            )}
            <Button
              variant="outline"
              disabled={!layoutSettled}
              onClick={() => setEditMode(!editMode)}
              title={editMode ? undefined : "Arrange the cards of every user's page"}
            >
              {editMode ? <Check className="mr-2 h-4 w-4" /> : <Pencil className="mr-2 h-4 w-4" />}
              {editMode ? "Done" : "Customize"}
            </Button>
          </div>
        </div>
        {!layoutSettled ? (
          <InsightsSkeleton />
        ) : cards.length === 0 && !editMode ? (
          <EmptyState icon={Pencil} title="No cards" description="Customize to add cards to every user's page." />
        ) : (
          <UserPageCardGrid
            cards={cards}
            editMode={editMode}
            profile={profile}
            username={username}
            rangePhrase={rangePhrase}
            availableTypes={availableTypes}
            userScope={userScope}
            onConfigChange={handleConfigChange}
            onDisplayChange={handleDisplayChange}
            onLayoutChange={updateCards}
            onCardRemove={handleCardRemove}
          />
        )}
      </section>
      </div>

      {/* Edit custom card dialog — mounted from the first edit on */}
      {customCardDialogUsed && (
        <CustomCardDialog
          open={editingCustomCard !== null}
          onOpenChange={(open) => {
            if (!open) setEditingCustomCard(null);
          }}
          onConfirm={handleConfigSave}
          initialConfig={editingCustomCard?.config}
          serverId={profileServerId ?? undefined}
          availableTypes={availableTypes}
          userScope={userScope}
        />
      )}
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
