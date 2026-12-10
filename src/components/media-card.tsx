"use client";

import { useState, memo } from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import { intentHandlers } from "@/lib/intent-prefetch";
import { prefetchMediaRecord } from "@/lib/media/detail-prefetch";
import { cn } from "@/lib/utils";
import type { QualitySegment } from "@/lib/media/quality-chips";
import { Card } from "@/components/ui/card";
import { Film, Tv, Music, Info } from "lucide-react";
import { ServerChips } from "@/components/server-chips";
import { FadeImage } from "@/components/fade-image";
import { CACHE_WIDTH_GRID, CACHE_WIDTH_GRID_WIDE, withImageWidth } from "@/lib/image-url";
import {
  HoverCard,
  HoverCardTrigger,
  HoverCardContent,
} from "@/components/ui/hover-card";

type FallbackIcon = "movie" | "series" | "music";

interface ServerPresence {
  serverId: string;
  serverName: string;
  serverType: string;
}

/**
 * The thin coloured bar under a card's artwork, one segment per quality chip
 * (`qualitySegments` in `src/lib/media/quality-chips.ts`). Rendered even when
 * empty so a card keeps its height in a virtualized grid.
 */
export function QualityBar({ segments, className }: { segments?: QualitySegment[]; className?: string }) {
  return (
    <div className={cn("flex w-full shrink-0 gap-1 px-2 py-1 bg-card", className)} aria-hidden="true">
      {segments && segments.length > 0 ? (
        segments.map((seg, i) => (
          <div
            key={i}
            className="h-1 min-w-1 rounded-full"
            style={{ backgroundColor: seg.color, flex: seg.weight }}
            title={seg.label}
          />
        ))
      ) : (
        <div className="h-1" />
      )}
    </div>
  );
}

/** Fixed height of the text block under the poster, in px. Exported so the
 *  library pages' virtualizer row math stays in lockstep with the card.
 *  Sized for the stacked icon-row metadata (up to three rows). */
export const CARD_CONTENT_HEIGHT = 138;

/** Artwork width to request per aspect ratio. A card never displays anything
 *  near the proxy's 800px default, so asking for the right variant is the
 *  single biggest cut to first-paint bytes on a library page. */
const GRID_IMAGE_WIDTH = {
  poster: CACHE_WIDTH_GRID,
  square: CACHE_WIDTH_GRID,
  landscape: CACHE_WIDTH_GRID_WIDE,
} as const;

/** Grid rows loaded eagerly at high fetch priority. Everything past this stays
 *  lazy + low: the virtualizer mounts rows above and below the viewport, and
 *  without the split the browser races the visible row against off-screen ones. */
export const PRIORITY_ROWS = 2;

interface MediaCardProps {
  /** Null for an item with no artwork to fetch (one deleted since): the fallback icon shows. */
  imageUrl: string | null;
  title: string;
  href?: string;
  aspectRatio?: "poster" | "square" | "landscape";
  metadata?: ReactNode;
  badges?: ReactNode;
  qualityBar?: QualitySegment[];
  servers?: ServerPresence[];
  onClick?: () => void;
  onInfo?: () => void;
  fallbackIcon?: FallbackIcon;
  hoverContent?: ReactNode;
  /** Set on the first rows of a grid so the artwork the user is actually
   *  looking at loads eagerly instead of queuing behind off-screen cards. */
  priority?: boolean;
  /**
   * The media item the card opens. Its record is fetched when the pointer
   * rests on the card (or it is pressed or focused), so the detail page or
   * panel the click opens finds it already loaded.
   */
  prefetchMediaId?: string;
}

const FALLBACK_ICONS = {
  movie: Film,
  series: Tv,
  music: Music,
} as const;

export const MediaCard = memo(function MediaCard({
  imageUrl,
  title,
  href,
  aspectRatio = "poster",
  metadata,
  badges,
  qualityBar,
  servers,
  onClick,
  onInfo,
  fallbackIcon = "movie",
  hoverContent,
  priority = false,
  prefetchMediaId,
}: MediaCardProps) {
  const [imgError, setImgError] = useState(false);
  const FallbackComponent = FALLBACK_ICONS[fallbackIcon];

  const intent = intentHandlers(prefetchMediaId ? () => prefetchMediaRecord(prefetchMediaId) : undefined);

  // A card with nowhere to go (a deleted item's) is not a control.
  const interactive = !!href || !!onClick;
  const card = (
    <Card
      className={cn(
        "overflow-hidden py-0 gap-0 rounded-xl",
        // The lift, and every `group-hover` inside (title colour, artwork
        // zoom), only on a card that does something when clicked.
        interactive && "group cursor-pointer transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:-translate-y-[5px] hover:shadow-[0_18px_40px_-12px_oklch(0_0_0/0.65)] hover:ring-1 hover:ring-white/10",
        !href && interactive && "focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none",
      )}
      {...(!href && interactive && {
        ...intent,
        onClick,
        onKeyDown: (e: React.KeyboardEvent) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onClick?.();
          }
        },
        role: "button" as const,
        tabIndex: 0,
      })}
      aria-label={title}
    >
      {/* Image */}
      <div
        className={cn(
          "relative w-full overflow-hidden bg-muted",
          aspectRatio === "poster" && "aspect-2/3",
          aspectRatio === "square" && "aspect-square",
          aspectRatio === "landscape" && "aspect-video",
        )}
      >
        {imgError || !imageUrl ? (
          <div className="flex h-full items-center justify-center">
            <FallbackComponent className="h-8 w-8 text-muted-foreground" />
          </div>
        ) : (
          <FadeImage
            src={withImageWidth(imageUrl, GRID_IMAGE_WIDTH[aspectRatio])}
            alt={title}
            loading={priority ? "eager" : "lazy"}
            fetchPriority={priority ? "high" : "low"}
            decoding="async"
            className="absolute inset-0 w-full h-full object-cover transition-transform duration-300 ease-out group-hover:scale-105"
            onError={() => setImgError(true)}
          />
        )}
      </div>

      {/* Quality bar — always rendered for consistent card height in virtualizer */}
      <QualityBar segments={qualityBar} />

      {/* Content block — fixed height for virtualizer stability:
          title (2 lines reserved), stacked icon metadata rows, footer chips. */}
      <div
        className="flex flex-col overflow-hidden px-2.5 pt-1.5 pb-2"
        style={{ height: CARD_CONTENT_HEIGHT }}
      >
        <h3
          className="min-h-[2lh] text-[13px] font-medium leading-snug line-clamp-2 transition-colors group-hover:text-brand-bright"
          title={title}
        >
          {title}
        </h3>

        {/* Metadata — stacked icon rows, clipped if they overflow */}
        <div className="mt-1 min-h-0 flex-1 overflow-hidden text-xs text-muted-foreground">
          {metadata}
        </div>

        {/* Footer: badges + server chips + info button */}
        <div className="flex shrink-0 items-center gap-1 overflow-hidden pt-1">
          {badges}
          {servers && servers.length > 0 && <ServerChips servers={servers} />}
          {onInfo && (
            <button
              className="ml-auto rounded-md border border-border bg-muted/50 p-1 text-muted-foreground hover:bg-accent hover:text-accent-foreground transition-colors"
              title="Summary"
              aria-label={`View summary for ${title}`}
              onClick={(e) => {
                e.stopPropagation();
                e.preventDefault();
                onInfo();
              }}
            >
              <Info className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>
    </Card>
  );

  const wrappedCard = href ? (
    <Link
      href={href}
      onClick={onClick}
      {...intent}
      className="block rounded-xl focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
    >
      {card}
    </Link>
  ) : card;

  if (!hoverContent) return wrappedCard;

  return (
    <HoverCard openDelay={400} closeDelay={150}>
      <HoverCardTrigger asChild>{wrappedCard}</HoverCardTrigger>
      <HoverCardContent
        side="right"
        align="start"
        sideOffset={8}
        className="w-72 p-0 duration-200"
      >
        {hoverContent}
      </HoverCardContent>
    </HoverCard>
  );
});

/**
 * A card whose row has not loaded yet: a library grid reads its listing a
 * page at a time, so the cards past the pages loaded so far stand in as
 * these until their page answers. The same height as a `MediaCard` of the
 * same `aspectRatio` (artwork, quality bar, content block, border), so the
 * virtualizer's rows do not move when the real cards replace them.
 */
export function MediaCardPlaceholder({ aspectRatio = "poster" }: { aspectRatio?: "poster" | "square" | "landscape" }) {
  return (
    <div className="overflow-hidden rounded-xl border bg-card" aria-hidden="true" data-placeholder="">
      <div
        className={cn(
          "w-full animate-pulse bg-muted",
          aspectRatio === "poster" && "aspect-2/3",
          aspectRatio === "square" && "aspect-square",
          aspectRatio === "landscape" && "aspect-video",
        )}
      />
      <QualityBar />
      <div className="space-y-1.5 px-2.5 pt-1.5 pb-2" style={{ height: CARD_CONTENT_HEIGHT }}>
        <div className="h-4 w-3/4 animate-pulse rounded-md bg-muted" />
        <div className="h-3 w-1/2 animate-pulse rounded-md bg-muted" />
      </div>
    </div>
  );
}
