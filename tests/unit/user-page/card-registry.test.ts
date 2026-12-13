import { describe, it, expect } from "vitest";
import {
  MAX_USER_PAGE_CARDS,
  USER_PAGE_CARDS,
  getDefaultUserPageCards,
  isValidUserPageLayout,
  resolveUserPageCards,
  userPageCardChrome,
  userPageCardLimits,
} from "@/lib/user-page/card-registry";
import { CUSTOM_CARD_DEFINITION, MAX_CARD_HEIGHT } from "@/lib/dashboard/card-registry";

const CUSTOM = { id: "custom-1", size: 6, config: { chartType: "bar" as const, dimension: "genre" as const, title: "Genres" } };

describe("user page card registry", () => {
  it("defaults to every built-in card at its own size", () => {
    expect(getDefaultUserPageCards()).toEqual(USER_PAGE_CARDS.map((c) => ({ id: c.id, size: c.defaultSize })));
    expect(isValidUserPageLayout({ cards: getDefaultUserPageCards() })).toBe(true);
  });

  it("names and sizes built-in and custom cards", () => {
    expect(userPageCardChrome({ id: "activity" }).label).toBe("Activity");
    expect(userPageCardChrome(CUSTOM).label).toBe("Genres");
    expect(userPageCardChrome({ id: "gone" }).label).toBe("Card");
    expect(userPageCardLimits({ id: "top-movies" })).toEqual({ minSize: 3, maxSize: 12 });
    expect(userPageCardLimits(CUSTOM)).toEqual({ minSize: CUSTOM_CARD_DEFINITION.minSize, maxSize: CUSTOM_CARD_DEFINITION.maxSize });
  });

  describe("resolveUserPageCards", () => {
    it("draws the default when nothing (or nothing usable) was saved", () => {
      expect(resolveUserPageCards(null)).toEqual(getDefaultUserPageCards());
      expect(resolveUserPageCards({ main: [] })).toEqual(getDefaultUserPageCards());
      expect(resolveUserPageCards("cards")).toEqual(getDefaultUserPageCards());
    });

    it("keeps a saved empty layout empty", () => {
      expect(resolveUserPageCards({ cards: [] })).toEqual([]);
    });

    it("drops unknown, repeated and malformed cards, and clamps sizes and heights", () => {
      const cards = resolveUserPageCards({
        cards: [
          { id: "activity", size: 1 },
          { id: "activity", size: 12 },
          { id: "stats", size: 12 },
          { id: "custom-bad", size: 6, config: { chartType: "bar" } },
          { id: "devices", size: 99, heightPx: 5000, display: { hidden: ["A"], bogus: 1 } },
          { ...CUSTOM, size: "wide" },
          null,
          "text",
        ],
      });
      expect(cards).toEqual([
        { id: "activity", size: 4 },
        { id: "devices", size: 12, heightPx: MAX_CARD_HEIGHT, display: { hidden: ["A"] } },
        { id: "custom-1", size: CUSTOM_CARD_DEFINITION.defaultSize, config: CUSTOM.config },
      ]);
    });

    it("keeps at most the card limit", () => {
      const many = Array.from({ length: MAX_USER_PAGE_CARDS + 5 }, (_, i) => ({ ...CUSTOM, id: `custom-${i}` }));
      expect(resolveUserPageCards({ cards: many })).toHaveLength(MAX_USER_PAGE_CARDS);
    });
  });

  describe("isValidUserPageLayout", () => {
    it("accepts built-in and custom cards with heights and display choices", () => {
      expect(
        isValidUserPageLayout({
          cards: [{ id: "activity", size: 12, heightPx: 300 }, { ...CUSTOM, display: { type: "MOVIE" } }],
        }),
      ).toBe(true);
    });

    it.each([
      ["not an object", []],
      ["no cards", {}],
      ["another key", { cards: [], extra: 1 }],
      ["an unknown card", { cards: [{ id: "stats", size: 12 }] }],
      ["a repeated card", { cards: [{ id: "devices", size: 6 }, { id: "devices", size: 6 }] }],
      ["a fractional size", { cards: [{ id: "devices", size: 6.5 }] }],
      ["a size below the minimum", { cards: [{ id: "activity", size: 3 }] }],
      ["a height out of range", { cards: [{ id: "activity", size: 12, heightPx: 50 }] }],
      ["bad display choices", { cards: [{ id: "activity", size: 12, display: { topN: 7 } }] }],
      ["a custom card without a valid config", { cards: [{ id: "custom-2", size: 6, config: { dimension: "genre" } }] }],
      ["a config on a built-in card", { cards: [{ id: "activity", size: 12, config: CUSTOM.config }] }],
      ["too many cards", { cards: Array.from({ length: MAX_USER_PAGE_CARDS + 1 }, (_, i) => ({ ...CUSTOM, id: `custom-${i}` })) }],
    ])("refuses %s", (_label, layout) => {
      expect(isValidUserPageLayout(layout)).toBe(false);
    });
  });
});
