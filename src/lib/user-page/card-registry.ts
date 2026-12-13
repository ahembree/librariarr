import {
  Disc3,
  Film,
  History,
  Inbox,
  LayoutDashboard,
  LineChart,
  Monitor,
  MonitorSmartphone,
  Shuffle,
  Tv,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import {
  CUSTOM_CARD_DEFINITION,
  CUSTOM_CARD_ICONS,
  clampCardHeight,
  isCustomCardId,
  isValidCustomConfig,
  MAX_CARD_HEIGHT,
  MIN_CARD_HEIGHT,
  type CardEntry,
} from "@/lib/dashboard/card-registry";
import { customCardTitle } from "@/lib/dashboard/custom-dimensions";
import { isValidCardDisplay, normalizeCardDisplay } from "@/lib/dashboard/card-display";

/**
 * The cards of the media-server user page (`/library/user`): its built-in
 * sections and the custom charts the dashboard's Insights grid offers. One
 * layout, saved in `AppSettings.userPageLayout`, is drawn for every user's
 * page. The header and the stat tiles above the grid are fixed.
 */
export interface UserPageCardDefinition {
  id: string;
  label: string;
  description: string;
  icon: LucideIcon;
  minSize: number;
  maxSize: number;
  defaultSize: number;
  /** On a layout that was never saved (and after Reset). */
  inDefault: boolean;
}

export const USER_PAGE_CARDS: UserPageCardDefinition[] = [
  {
    id: "activity",
    label: "Activity",
    description: "Plays per day, week or month, combined or by type",
    icon: LineChart,
    minSize: 4,
    maxSize: 12,
    defaultSize: 12,
    inDefault: true,
  },
  {
    id: "top-shows",
    label: "Most Played Shows",
    description: "The shows this user played most",
    icon: Tv,
    minSize: 3,
    maxSize: 12,
    defaultSize: 4,
    inDefault: true,
  },
  {
    id: "top-movies",
    label: "Most Played Movies",
    description: "The movies this user played most",
    icon: Film,
    minSize: 3,
    maxSize: 12,
    defaultSize: 4,
    inDefault: true,
  },
  {
    id: "top-artists",
    label: "Most Played Artists",
    description: "The artists this user played most",
    icon: Disc3,
    minSize: 3,
    maxSize: 12,
    defaultSize: 4,
    inDefault: true,
  },
  {
    id: "platforms",
    label: "Platforms",
    description: "Plays per platform",
    icon: MonitorSmartphone,
    minSize: 3,
    maxSize: 12,
    defaultSize: 6,
    inDefault: true,
  },
  {
    id: "devices",
    label: "Devices",
    description: "Plays per device",
    icon: Monitor,
    minSize: 3,
    maxSize: 12,
    defaultSize: 6,
    inDefault: true,
  },
  {
    id: "stream-decisions",
    label: "Stream Decisions",
    description: "Direct Play, Direct Stream and Transcode shares",
    icon: Shuffle,
    minSize: 3,
    maxSize: 12,
    defaultSize: 12,
    inDefault: true,
  },
  {
    id: "recent-history",
    label: "Recent History",
    description: "The user's latest plays",
    icon: History,
    minSize: 4,
    maxSize: 12,
    defaultSize: 12,
    inDefault: true,
  },
  {
    id: "requests",
    label: "Requests",
    description: "The user's Seerr requests",
    icon: Inbox,
    minSize: 4,
    maxSize: 12,
    defaultSize: 12,
    inDefault: true,
  },
];

const DEFINITIONS = new Map(USER_PAGE_CARDS.map((c) => [c.id, c]));

/** Most cards a saved layout keeps (custom cards included). */
export const MAX_USER_PAGE_CARDS = 60;

/** The saved shape: an object, so later page-wide choices have a place beside the cards. */
export interface UserPageLayout {
  cards: CardEntry[];
}

export function getUserPageCardDefinition(id: string): UserPageCardDefinition | undefined {
  return DEFINITIONS.get(id);
}

/** A card's size limits: its definition's, or a custom card's. */
export function userPageCardLimits(card: Pick<CardEntry, "id">): { minSize: number; maxSize: number } {
  const def = isCustomCardId(card.id) ? CUSTOM_CARD_DEFINITION : DEFINITIONS.get(card.id);
  return { minSize: def?.minSize ?? 2, maxSize: def?.maxSize ?? 12 };
}

/** A card's name and icon, as the layout editor's drag label and undo notice show them. */
export function userPageCardChrome(card: Pick<CardEntry, "id" | "config">): { label: string; icon: LucideIcon } {
  if (isCustomCardId(card.id)) {
    return {
      label: card.config ? customCardTitle(card.config) : CUSTOM_CARD_DEFINITION.label,
      icon: (card.config?.icon && CUSTOM_CARD_ICONS[card.config.icon]) || CUSTOM_CARD_DEFINITION.icon,
    };
  }
  const def = DEFINITIONS.get(card.id);
  return { label: def?.label ?? "Card", icon: def?.icon ?? LayoutDashboard };
}

export function getDefaultUserPageCards(): CardEntry[] {
  return USER_PAGE_CARDS.filter((c) => c.inDefault).map((c) => ({ id: c.id, size: c.defaultSize }));
}

function clampSize(raw: unknown, limits: { minSize: number; maxSize: number }, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw)
    ? Math.max(limits.minSize, Math.min(limits.maxSize, Math.round(raw)))
    : fallback;
}

/**
 * The cards of a saved layout, read leniently: unknown or repeated cards and
 * malformed custom configs are dropped, sizes and heights clamped, display
 * choices normalised. No saved layout (or a malformed one) is the default; a
 * saved empty list stays empty — every card was removed.
 */
export function resolveUserPageCards(saved: unknown): CardEntry[] {
  if (!saved || typeof saved !== "object" || !Array.isArray((saved as { cards?: unknown }).cards)) {
    return getDefaultUserPageCards();
  }
  const seen = new Set<string>();
  const cards: CardEntry[] = [];
  for (const raw of (saved as { cards: unknown[] }).cards) {
    if (cards.length >= MAX_USER_PAGE_CARDS) break;
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.id !== "string" || seen.has(entry.id)) continue;
    const custom = isCustomCardId(entry.id);
    if (custom ? !isValidCustomConfig(entry.config) : !DEFINITIONS.has(entry.id)) continue;
    seen.add(entry.id);
    const def = custom ? CUSTOM_CARD_DEFINITION : DEFINITIONS.get(entry.id)!;
    const heightPx = clampCardHeight(entry.heightPx);
    const display = normalizeCardDisplay(entry.display);
    cards.push({
      id: entry.id,
      size: clampSize(entry.size, def, def.defaultSize),
      ...(heightPx != null && { heightPx }),
      ...(custom && { config: entry.config as CardEntry["config"] }),
      ...(display && { display }),
    });
  }
  return cards;
}

/** Whether a layout sent to be saved is well formed, as the editor builds it (strict, unlike `resolveUserPageCards`). */
export function isValidUserPageLayout(layout: unknown): layout is UserPageLayout {
  if (!layout || typeof layout !== "object" || Array.isArray(layout)) return false;
  const { cards, ...rest } = layout as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return false;
  if (!Array.isArray(cards) || cards.length > MAX_USER_PAGE_CARDS) return false;
  const seen = new Set<string>();
  for (const raw of cards) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const e = raw as Record<string, unknown>;
    if (typeof e.id !== "string" || e.id.length > 100 || seen.has(e.id)) return false;
    seen.add(e.id);
    const custom = isCustomCardId(e.id);
    const def = custom ? CUSTOM_CARD_DEFINITION : DEFINITIONS.get(e.id);
    if (!def) return false;
    if (typeof e.size !== "number" || !Number.isInteger(e.size) || e.size < def.minSize || e.size > def.maxSize) return false;
    if (e.heightPx !== undefined && (typeof e.heightPx !== "number" || e.heightPx < MIN_CARD_HEIGHT || e.heightPx > MAX_CARD_HEIGHT)) return false;
    if (e.display !== undefined && !isValidCardDisplay(e.display)) return false;
    if (custom ? !isValidCustomConfig(e.config) : e.config !== undefined) return false;
  }
  return true;
}
