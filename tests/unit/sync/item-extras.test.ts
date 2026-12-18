import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import { buildItemExtras, ITEM_EXTRA_COLUMNS } from "@/lib/sync/item-extras";
import type { MediaMetadataItem } from "@/lib/media-server/types";

const BASE: MediaMetadataItem = { ratingKey: "1", key: "/library/metadata/1", type: "episode", title: "Episode 1" };

describe("buildItemExtras", () => {
  it("maps the item's remaining artwork, flags and counts", () => {
    const extras = buildItemExtras({
      ...BASE,
      guid: "plex://episode/1",
      subtype: "clip",
      banner: "/b",
      hero: "/h",
      theme: "/t",
      composite: "/c",
      parentHero: "/season-hero",
      grandparentArt: "/show-art",
      grandparentHero: "/show-hero",
      grandparentTheme: "/show-theme",
      primaryExtraKey: "/library/metadata/2",
      skipChildren: true,
      skipParent: false,
      leafCount: 10,
      viewedLeafCount: 3,
      childCount: 2,
    });
    expect(extras).toMatchObject({
      guid: "plex://episode/1",
      subtype: "clip",
      bannerUrl: "/b",
      heroUrl: "/h",
      themeUrl: "/t",
      compositeUrl: "/c",
      seasonHeroUrl: "/season-hero",
      parentArtUrl: "/show-art",
      parentHeroUrl: "/show-hero",
      parentThemeUrl: "/show-theme",
      primaryExtraKey: "/library/metadata/2",
      skipChildren: true,
      skipParent: false,
      leafCount: 10,
      viewedLeafCount: 3,
      childCount: 2,
    });
  });

  it("keeps the Image and Rating arrays and every tag as sent", () => {
    const extras = buildItemExtras({
      ...BASE,
      Image: [{ type: "background", url: "/art" }],
      Rating: [{ image: "rottentomatoes://image.rating.ripe", value: 9.1, type: "critic" }],
      Genre: [{ id: 1, tag: "Drama", filter: "genre=1" }],
      Label: [{ tag: "Favourite" }],
      Director: [{ tag: "Alice", tagKey: "abc", thumb: "https://example.com/a.jpg" }],
    });
    expect(JSON.parse(extras.images!)).toEqual([{ type: "background", url: "/art" }]);
    expect(JSON.parse(extras.ratings!)).toEqual([{ image: "rottentomatoes://image.rating.ripe", value: 9.1, type: "critic" }]);
    expect(JSON.parse(extras.tagDetails!)).toEqual({
      genres: [{ id: 1, tag: "Drama", filter: "genre=1" }],
      labels: [{ tag: "Favourite" }],
      directors: [{ tag: "Alice", tagKey: "abc", thumb: "https://example.com/a.jpg" }],
    });
  });

  it("is all null for an item with none of it", () => {
    const extras = buildItemExtras({ ...BASE, Image: [], Genre: [] });
    for (const column of ITEM_EXTRA_COLUMNS) expect(extras[column]).toBeNull();
  });
});
