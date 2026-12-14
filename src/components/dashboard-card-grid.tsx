"use client";

import { memo, useMemo } from "react";
import { useChipColors } from "@/components/chip-color-provider";
import { CardGridFrame } from "@/components/card-grid-frame";
import { StatsCards } from "@/components/stats-cards";
import { SyncStatus } from "@/components/sync-status";
import { QualityChart } from "@/components/quality-chart";
import { BreakdownChart } from "@/components/breakdown-chart";
import { TopPlayed } from "@/components/top-played";
import { RecentlyAdded } from "@/components/recently-added";
import { SeerrRequestStats } from "@/components/seerr-request-stats";
import {
  getCardDefinition,
  isCustomCardId,
  CUSTOM_CARD_DEFINITION,
  type CardEntry,
  type CustomCardConfig,
} from "@/lib/dashboard/card-registry";
import type { CardDisplay } from "@/lib/dashboard/card-display";
import type { BreakdownFilter } from "@/lib/dashboard/breakdown-query";
import { CustomCardSlot } from "@/components/dashboard/custom-card-slot";
import { formatChannels } from "@/lib/format";

function cardLimits(card: CardEntry): { minSize: number; maxSize: number } {
  const def = isCustomCardId(card.id) ? CUSTOM_CARD_DEFINITION : getCardDefinition(card.id);
  return { minSize: def?.minSize ?? 2, maxSize: def?.maxSize ?? 12 };
}

interface Stats {
  movieCount: number;
  seriesCount: number;
  seasonCount: number;
  musicCount: number;
  artistCount: number;
  albumCount: number;
  episodeCount: number;
  totalSize: string;
  movieSize: string;
  seriesSize: string;
  musicSize: string;
  movieDuration: number;
  seriesDuration: number;
  musicDuration: number;
  qualityBreakdown: {
    resolution: string | null;
    type: string;
    _count: number;
  }[];
  topMovies: {
    id: string;
    title: string;
    year: number | null;
    playCount: number;
  }[];
  topSeries: {
    parentTitle: string;
    totalPlays: number;
    mediaItemId: string | null;
  }[];
  topMusic: {
    parentTitle: string;
    totalPlays: number;
    mediaItemId: string | null;
  }[];
  videoCodecBreakdown: {
    videoCodec: string | null;
    type: string;
    _count: number;
  }[];
  audioCodecBreakdown: {
    audioCodec: string | null;
    type: string;
    _count: number;
  }[];
  contentRatingBreakdown: {
    contentRating: string | null;
    type: string;
    _count: number;
  }[];
  dynamicRangeBreakdown: {
    dynamicRange: string | null;
    type: string;
    _count: number;
  }[];
  audioChannelsBreakdown: {
    audioChannels: number | null;
    type: string;
    _count: number;
  }[];
  genreBreakdown: {
    value: string | null;
    type: string;
    _count: number;
  }[];
}

type MediaType = "MOVIE" | "SERIES" | "MUSIC";

/** Whose figures a searching card shows: the page's stats, or its own read. */
export type BreakdownSearchSource = "stats" | "card";

/** The types the video-only breakdown cards count: they leave music out. */
const VIDEO_TYPES: MediaType[] = ["MOVIE", "SERIES"];

interface DashboardCardGridProps {
  cards: CardEntry[];
  stats: Stats;
  editMode: boolean;
  filterType?: MediaType;
  lockedFilterType?: boolean;
  serverId?: string;
  servers?: { id: string; name: string; type?: string }[];
  availableTypes?: string[];
  onLayoutChange: (cards: CardEntry[]) => void;
  /** A card's display choices changed (saved with the layout). */
  onDisplayChange?: (cardId: string, display: CardDisplay | undefined) => void;
  /** A card was removed in the editor; without it the card is simply dropped from the layout. */
  onCardRemove?: (cardId: string) => void;
  onMovieClick: (movieId: string) => void;
  onSeriesClick: (seriesName: string) => void;
  onArtistClick: (mediaItemId: string) => void;
  onEpisodeClick: (episodeId: string) => void;
  onTrackClick: (trackId: string) => void;
  onSeasonClick?: (mediaItemId: string) => void;
  onAlbumClick?: (mediaItemId: string) => void;
  onConfigChange?: (cardId: string, config: CustomCardConfig) => void;
  /**
   * A breakdown card's value was clicked in search mode: open the Query page
   * for it. `source` says whose figures the card shows: the page's stats
   * (built-in cards) or the card's own read (custom cards).
   */
  onBreakdownSearch?: (
    filters: BreakdownFilter | BreakdownFilter[],
    mediaTypes: MediaType[],
    source: BreakdownSearchSource,
  ) => void;
}

/** Everything a card's content reads besides its own entry, built once per change of any of it. */
type CardContext = Omit<DashboardCardGridProps, "cards" | "editMode" | "onLayoutChange" | "onCardRemove"> & {
  noMusicTypes?: string[];
  dynamicRangeHex: Record<string, string>;
  audioCodecHex: Record<string, string>;
};

function renderCard(card: CardEntry, ctx: CardContext): React.ReactNode {
  const {
    stats, filterType, lockedFilterType, serverId, servers, availableTypes, noMusicTypes,
    dynamicRangeHex, audioCodecHex, onConfigChange,
  } = ctx;
  const display = card.display;
  const onDisplayChange = ctx.onDisplayChange
    ? (next: CardDisplay | undefined) => ctx.onDisplayChange?.(card.id, next)
    : undefined;

  if (isCustomCardId(card.id) && card.config) {
    return (
      <CustomCardSlot
        config={card.config}
        filterType={filterType}
        lockedFilterType={lockedFilterType}
        serverId={serverId}
        availableTypes={availableTypes}
        onEditConfig={onConfigChange ? (newConfig) => onConfigChange(card.id, newConfig) : undefined}
        display={display}
        onDisplayChange={onDisplayChange}
        onSearch={ctx.onBreakdownSearch && ((filters, types) => ctx.onBreakdownSearch?.(filters, types, "card"))}
      />
    );
  }

  const onStatsSearch = ctx.onBreakdownSearch
    ? (filter: BreakdownFilter, types: MediaType[]) => ctx.onBreakdownSearch?.(filter, types, "stats")
    : undefined;
  const breakdownProps = { filterType, lockedFilterType, display, onDisplayChange, onSearch: onStatsSearch };

  switch (card.id) {
    case "stats":
      return <StatsCards stats={stats} availableTypes={availableTypes} />;
    case "sync-status":
      // The stats refresh during and after a sync is the page's own.
      return <SyncStatus />;
    case "quality-breakdown":
      return (
        <QualityChart
          breakdown={stats.qualityBreakdown.filter((b) => b.type !== "MUSIC")}
          availableTypes={noMusicTypes}
          countedTypes={VIDEO_TYPES}
          {...breakdownProps}
        />
      );
    case "video-codec":
      return (
        <BreakdownChart
          title="Video Codec Breakdown"
          icon={getCardDefinition("video-codec")?.icon}
          breakdown={stats.videoCodecBreakdown
            .filter((b) => b.type !== "MUSIC")
            .map((b) => ({
              value: b.videoCodec,
              type: b.type,
              _count: b._count,
            }))}
          nullLabel="Unknown"
          availableTypes={noMusicTypes}
          searchField="videoCodec"
          countedTypes={VIDEO_TYPES}
          {...breakdownProps}
        />
      );
    case "audio-codec":
      return (
        <BreakdownChart
          title="Audio Codec Breakdown"
          icon={getCardDefinition("audio-codec")?.icon}
          breakdown={stats.audioCodecBreakdown.map((b) => ({
            value: b.audioCodec,
            type: b.type,
            _count: b._count,
          }))}
          nullLabel="Unknown"
          // Codecs are upper-cased by the default label transform, which is
          // how the chip-colour keys are spelled.
          hexColors={audioCodecHex}
          availableTypes={availableTypes}
          searchField="audioCodec"
          {...breakdownProps}
        />
      );
    case "content-rating":
      return (
        <BreakdownChart
          title="Content Rating Breakdown"
          icon={getCardDefinition("content-rating")?.icon}
          breakdown={stats.contentRatingBreakdown
            .filter((b) => b.type !== "MUSIC")
            .map((b) => ({
              value: b.contentRating,
              type: b.type,
              _count: b._count,
            }))}
          nullLabel="Not Rated"
          availableTypes={noMusicTypes}
          searchField="contentRating"
          countedTypes={VIDEO_TYPES}
          {...breakdownProps}
        />
      );
    case "top-played":
      return (
        <TopPlayed
          topMovies={stats.topMovies ?? []}
          topSeries={stats.topSeries ?? []}
          topMusic={stats.topMusic ?? []}
          filterType={filterType}
          availableTypes={availableTypes}
          serverId={serverId}
          display={display}
          onDisplayChange={onDisplayChange}
          onMovieClick={ctx.onMovieClick}
          onSeriesClick={ctx.onSeriesClick}
          onArtistClick={ctx.onArtistClick}
        />
      );
    case "dynamic-range":
      return (
        <BreakdownChart
          title="Dynamic Range Breakdown"
          icon={getCardDefinition("dynamic-range")?.icon}
          breakdown={(stats.dynamicRangeBreakdown ?? [])
            .filter((b) => b.type !== "MUSIC")
            .map((b) => ({
              value: b.dynamicRange,
              type: b.type,
              _count: b._count,
            }))}
          nullLabel="Unknown"
          hexColors={dynamicRangeHex}
          // Dynamic-range values are normalized at sync time ("Dolby
          // Vision", "HDR10+", …) and the chip-color keys match them
          // case-sensitively — the default toUpperCase transform would
          // break the lookup (and shout "DOLBY VISION").
          labelTransform={(v) => v}
          availableTypes={noMusicTypes}
          searchField="dynamicRange"
          countedTypes={VIDEO_TYPES}
          {...breakdownProps}
        />
      );
    case "audio-channels":
      return (
        <BreakdownChart
          title="Audio Channels Breakdown"
          icon={getCardDefinition("audio-channels")?.icon}
          breakdown={(stats.audioChannelsBreakdown ?? []).map((b) => ({
            value: b.audioChannels == null ? null : formatChannels(b.audioChannels, { verbose: true }),
            type: b.type,
            _count: b._count,
            searchValue: b.audioChannels == null ? null : String(b.audioChannels),
          }))}
          nullLabel="Unknown"
          // formatChannels already returns display labels ("Stereo (2.0)");
          // the default upper-casing would shout them.
          labelTransform={(v) => v}
          availableTypes={availableTypes}
          searchField="audioChannels"
          {...breakdownProps}
        />
      );
    case "genre":
      return (
        <BreakdownChart
          title="Genre Breakdown"
          icon={getCardDefinition("genre")?.icon}
          breakdown={stats.genreBreakdown ?? []}
          nullLabel="Unknown"
          availableTypes={availableTypes}
          labelTransform={(v) => v.charAt(0).toUpperCase() + v.slice(1).toLowerCase()}
          searchField="genre"
          searchPerShow
          {...breakdownProps}
        />
      );
    case "recently-added":
      return (
        <RecentlyAdded
          filterType={filterType}
          lockedFilterType={lockedFilterType}
          serverId={serverId}
          servers={servers}
          availableTypes={availableTypes}
          onMovieClick={ctx.onMovieClick}
          onEpisodeClick={ctx.onEpisodeClick}
          onTrackClick={ctx.onTrackClick}
          onSeasonClick={ctx.onSeasonClick}
          onAlbumClick={ctx.onAlbumClick}
        />
      );
    case "seerr-requests":
      return <SeerrRequestStats display={display} onDisplayChange={onDisplayChange} />;
    default:
      return null;
  }
}

export const DashboardCardGrid = memo(function DashboardCardGrid({
  cards,
  stats,
  editMode,
  filterType,
  lockedFilterType,
  serverId,
  servers,
  availableTypes,
  onLayoutChange,
  onDisplayChange,
  onCardRemove,
  onMovieClick,
  onSeriesClick,
  onArtistClick,
  onEpisodeClick,
  onTrackClick,
  onSeasonClick,
  onAlbumClick,
  onConfigChange,
  onBreakdownSearch,
}: DashboardCardGridProps) {
  const { colors: chipColors } = useChipColors();
  const dynamicRangeHex = chipColors.dynamicRange;
  const audioCodecHex = chipColors.audioCodec;

  const ctx = useMemo<CardContext>(
    () => ({
      stats, filterType, lockedFilterType, serverId, servers, availableTypes,
      noMusicTypes: availableTypes?.filter((t) => t !== "MUSIC"),
      dynamicRangeHex, audioCodecHex,
      onDisplayChange, onMovieClick, onSeriesClick, onArtistClick, onEpisodeClick, onTrackClick,
      onSeasonClick, onAlbumClick, onConfigChange, onBreakdownSearch,
    }),
    [
      stats, filterType, lockedFilterType, serverId, servers, availableTypes, dynamicRangeHex, audioCodecHex,
      onDisplayChange, onMovieClick, onSeriesClick, onArtistClick, onEpisodeClick, onTrackClick,
      onSeasonClick, onAlbumClick, onConfigChange, onBreakdownSearch,
    ],
  );

  return (
    <CardGridFrame
      cards={cards}
      editMode={editMode}
      ctx={ctx}
      renderCard={renderCard}
      limitsOf={cardLimits}
      onLayoutChange={onLayoutChange}
      onCardRemove={onCardRemove}
    />
  );
});
