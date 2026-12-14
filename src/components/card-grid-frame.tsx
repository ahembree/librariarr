"use client";

import { createContext, memo, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { LucideIcon } from "lucide-react";
import { CARD_HOST_CLASS, StaticDashboardCard } from "@/components/dashboard-card-cell";
import { lazyComponent } from "@/components/lazy-component";
import type { CardEntry } from "@/lib/dashboard/card-registry";
import { sameCardDisplay } from "@/lib/dashboard/card-display";

/**
 * The DOM node each card's content renders into (through a portal) for as
 * long as the card is on the grid. A cell — plain, or the layout editor's
 * frame — only holds it, so entering or leaving the editor moves the node
 * into the new cell instead of re-creating the card: the card keeps its own
 * state and its data. (Re-created, every card would fetch again and lose what
 * its own controls had set, on every Customize and Done.)
 */
class CardHosts {
  private readonly hosts = new Map<string, HTMLDivElement>();

  get(id: string): HTMLDivElement | null {
    if (typeof document === "undefined") return null;
    let host = this.hosts.get(id);
    if (!host) {
      host = document.createElement("div");
      host.className = CARD_HOST_CLASS;
      this.hosts.set(id, host);
    }
    return host;
  }

  /** Forget the hosts of cards no longer on the grid (a card added again starts afresh). */
  keepOnly(ids: ReadonlySet<string>): void {
    for (const id of [...this.hosts.keys()]) if (!ids.has(id)) this.hosts.delete(id);
  }
}

/** Where a card's host sits in a cell: moved in on mount, never re-created. */
function CardSlot({ host }: { host: HTMLDivElement | null }) {
  const attach = useCallback(
    (el: HTMLDivElement | null) => {
      if (el && host && host.parentNode !== el) el.appendChild(host);
    },
    [host],
  );
  return <div ref={attach} className="contents" />;
}

/** What the grid draws while the edit-mode grid's code loads: the cards as they were. */
const StaticGridContext = createContext<{ cards: CardEntry[]; renderCard: (card: CardEntry) => React.ReactNode } | null>(null);

function StaticCards({ cards, renderCard }: { cards: CardEntry[]; renderCard: (card: CardEntry) => React.ReactNode }) {
  return (
    <>
      {cards.map((card) => (
        <StaticDashboardCard key={card.id} size={card.size} heightPx={card.heightPx}>
          {renderCard(card)}
        </StaticDashboardCard>
      ))}
    </>
  );
}

function StaticCardsFallback() {
  const grid = useContext(StaticGridContext);
  return grid ? <StaticCards {...grid} /> : null;
}

// Loaded on demand: drag-and-drop is needed only while customizing, and
// imported here the library (~55 KB of minified script) loaded with every
// page that has a card grid. Until it arrives the cards stay as they are.
const SortableCardGrid = lazyComponent(
  () => import("@/components/sortable-card-grid").then((m) => m.SortableCardGrid),
  StaticCardsFallback,
);

/** Draws one card's content from its entry and the grid's shared context. Must be a stable function. */
export type RenderCard<Ctx> = (card: CardEntry, ctx: Ctx) => React.ReactNode;

/**
 * One card's content. Redrawn only when what it shows changes — the shared
 * context, or its own config or display choices — not when the card is moved
 * or resized, the editor opens, or a drag's marker moves (each of which
 * redrew every chart on the grid).
 */
const CardBody = memo(
  function CardBody({ card, ctx, render }: { card: CardEntry; ctx: unknown; render: RenderCard<unknown> }) {
    return render(card, ctx);
  },
  (prev, next) =>
    prev.ctx === next.ctx &&
    prev.render === next.render &&
    prev.card.id === next.card.id &&
    sameCardDisplay(prev.card.display, next.card.display) &&
    (prev.card.config === next.card.config || JSON.stringify(prev.card.config) === JSON.stringify(next.card.config)),
);

export interface CardGridFrameProps<Ctx> {
  cards: CardEntry[];
  editMode: boolean;
  /** Everything the cards read besides their own entries; memoise it, as every card redraws when it changes. */
  ctx: Ctx;
  renderCard: RenderCard<Ctx>;
  /** Each card's size limits, from its definition. */
  limitsOf: (card: CardEntry) => { minSize: number; maxSize: number };
  /** A card's name and icon for the editor's drag label; the dashboard's cards' by default. */
  chromeOf?: (card: CardEntry) => { label: string; icon: LucideIcon };
  onLayoutChange: (cards: CardEntry[]) => void;
  /** A card was removed in the editor; without it the card is simply dropped from the layout. */
  onCardRemove?: (cardId: string) => void;
}

/**
 * A 12-column grid of cards the user lays out: moved, resized and removed in
 * edit mode (the drag-and-drop grid, loaded then), each card's content kept
 * mounted across entering and leaving the editor. The dashboard's Insights
 * grid and the media-server user page both draw through it.
 */
function CardGridFrameInner<Ctx>({
  cards,
  editMode,
  ctx,
  renderCard,
  limitsOf,
  chromeOf,
  onLayoutChange,
  onCardRemove,
}: CardGridFrameProps<Ctx>) {
  const [hosts] = useState(() => new CardHosts());
  const ids = useMemo(() => new Set(cards.map((c) => c.id)), [cards]);
  useEffect(() => hosts.keepOnly(ids), [hosts, ids]);

  const renderSlot = useCallback((card: CardEntry) => <CardSlot host={hosts.get(card.id)} />, [hosts]);
  const removeCard = useCallback(
    (cardId: string) =>
      onCardRemove ? onCardRemove(cardId) : onLayoutChange(cards.filter((c) => c.id !== cardId)),
    [cards, onCardRemove, onLayoutChange],
  );
  const staticGrid = useMemo(() => ({ cards, renderCard: renderSlot }), [cards, renderSlot]);

  return (
    <>
      <div className="grid grid-cols-1 md:grid-cols-12 gap-6">
        {editMode ? (
          <StaticGridContext.Provider value={staticGrid}>
            <SortableCardGrid
              cards={cards}
              limitsOf={limitsOf}
              renderCard={renderSlot}
              onLayoutChange={onLayoutChange}
              onRemove={removeCard}
              chromeOf={chromeOf}
            />
          </StaticGridContext.Provider>
        ) : (
          <StaticCards cards={cards} renderCard={renderSlot} />
        )}
      </div>
      {cards.map((card) => {
        const host = hosts.get(card.id);
        return host
          ? createPortal(<CardBody card={card} ctx={ctx} render={renderCard as RenderCard<unknown>} />, host, card.id)
          : null;
      })}
    </>
  );
}

export const CardGridFrame = memo(CardGridFrameInner) as typeof CardGridFrameInner;
