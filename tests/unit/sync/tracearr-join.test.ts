import { describe, it, expect, beforeEach, vi } from "vitest";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: { $queryRawUnsafe: vi.fn() },
}));

vi.mock("@/lib/db", () => ({
  prisma: mockPrisma,
}));

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  buildTracearrJoinIndex,
  canResolveByCanonicalMedia,
  resolveByCanonicalMedia,
  resolveMediaItemId,
  type TracearrJoinIndex,
  type TracearrJoinRecord,
} from "@/lib/sync/tracearr-join";
import type { TracearrMediaResource } from "@/lib/tracearr/tracearr-client";

interface ItemRow {
  id: string;
  ratingKey: string;
  type: "MOVIE" | "SERIES" | "MUSIC";
  seasonNumber: number | null;
  episodeNumber: number | null;
  /** The show's rating key — an episode's only same-granularity identifier. */
  grandparentRatingKey?: string | null;
}

interface ExternalIdRow {
  mediaItemId: string;
  source: string;
  externalId: string;
}

/** Serve the two index queries by matching on their SQL. */
async function buildIndex(
  items: ItemRow[],
  externalIds: ExternalIdRow[] = [],
): Promise<TracearrJoinIndex> {
  mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM "MediaItemExternalId"')) return externalIds;
    if (sql.includes('FROM "MediaItem" mi')) return items;
    return [];
  });
  return buildTracearrJoinIndex("server-1");
}

function record(
  overrides: Partial<TracearrJoinRecord> = {},
): TracearrJoinRecord {
  return {
    media_type: "movie",
    rating_key: null,
    grandparent_rating_key: null,
    season_number: null,
    episode_number: null,
    tvdb_id: null,
    tmdb_id: null,
    imdb_id: null,
    ...overrides,
  };
}

const movie = (id: string, ratingKey: string): ItemRow => ({
  id,
  ratingKey,
  type: "MOVIE",
  seasonNumber: null,
  episodeNumber: null,
  grandparentRatingKey: null,
});

const episode = (
  id: string,
  ratingKey: string,
  seasonNumber: number,
  episodeNumber: number,
): ItemRow => ({
  id,
  ratingKey,
  type: "SERIES",
  seasonNumber,
  episodeNumber,
  grandparentRatingKey: null,
});

describe("buildTracearrJoinIndex", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("indexes a server's items in two queries, not one per record", async () => {
    const index = await buildIndex(
      [movie("item-1", "100"), movie("item-2", "200")],
      [{ mediaItemId: "item-1", source: "TMDB", externalId: "550" }],
    );

    expect(index.itemCount).toBe(2);
    expect(index.externalIdCount).toBe(1);
    // Two queries for the whole sync, not one per record: a first Tracearr
    // import is tens of thousands of records. Both are scoped to the server.
    expect(mockPrisma.$queryRawUnsafe).toHaveBeenCalledTimes(2);
    for (const call of mockPrisma.$queryRawUnsafe.mock.calls) {
      expect(call[0]).toContain('l."mediaServerId" = $1');
      expect(call[1]).toBe("server-1");
    }
  });

  it("ignores an external id whose media item is not on this server", async () => {
    const index = await buildIndex(
      [movie("item-1", "100")],
      [{ mediaItemId: "item-elsewhere", source: "TMDB", externalId: "550" }],
    );

    expect(
      resolveMediaItemId(index, record({ tmdb_id: 550 })),
    ).toEqual({ skipped: "unresolved" });
  });
});

describe("resolveMediaItemId — rating key", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("resolves a record by its server-scoped rating key", async () => {
    const index = await buildIndex([movie("item-1", "100"), movie("item-2", "200")]);

    expect(resolveMediaItemId(index, record({ rating_key: "200" }))).toEqual({
      mediaItemId: "item-2",
    });
  });

  it("skips as ambiguous when two rows share a rating key", async () => {
    // `@@unique([libraryId, ratingKey])` makes a rating key unique only within
    // one library, and a server has many — so two rows of one server can share
    // a key, and there is no way to pick, so the play is dropped.
    const index = await buildIndex([movie("item-1", "100"), movie("item-2", "100")]);

    expect(resolveMediaItemId(index, record({ rating_key: "100" }))).toEqual({
      skipped: "ambiguous",
    });
  });

  it("falls through to the provider ids when the rating key is unknown", async () => {
    const index = await buildIndex(
      [movie("item-1", "100")],
      [{ mediaItemId: "item-1", source: "TMDB", externalId: "77" }],
    );

    // A stale rating key (the item was removed and re-added) must not cost the
    // play when the provider id still identifies it.
    expect(
      resolveMediaItemId(index, record({ rating_key: "999", tmdb_id: 77 })),
    ).toEqual({ mediaItemId: "item-1" });
  });
});

describe("resolveMediaItemId — provider fallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /**
   * Tracearr sends an episode's OWN provider ids; every episode row here
   * carries the SERIES-level ids. The two only meet when an episode id equals
   * some show's id by numeric coincidence — a different show — and narrowing by
   * season/episode then picked one of its episodes.
   */
  it("never resolves an episode by provider id", async () => {
    const index = await buildIndex(
      [{ ...episode("other-show-s1e1", "2001", 1, 1), grandparentRatingKey: "77" }],
      [
        { mediaItemId: "other-show-s1e1", source: "TVDB", externalId: "305288" },
        { mediaItemId: "other-show-s1e1", source: "TMDB", externalId: "66732" },
      ],
    );

    expect(
      resolveMediaItemId(
        index,
        record({
          media_type: "episode",
          rating_key: "48213", // a key no row on the server holds any more
          grandparent_rating_key: "12",
          season_number: 1,
          episode_number: 1,
          tvdb_id: 305288,
          tmdb_id: 66732,
        }),
      ),
    ).toEqual({ skipped: "unresolved" });
  });

  it("never resolves a film by TVDB, which the two catalogues disagree about", async () => {
    const index = await buildIndex(
      [movie("other-film", "100")],
      [{ mediaItemId: "other-film", source: "TVDB", externalId: "2113" }],
    );

    expect(
      resolveMediaItemId(index, record({ rating_key: "555", tvdb_id: 2113 })),
    ).toEqual({ skipped: "unresolved" });
  });

  it("refuses a provider-id hit whose other id contradicts the record", async () => {
    // Corroborated exactly like a rating-key hit: same IMDB-namespace,
    // different value, so the row is a different work sharing the TMDB id.
    const index = await buildIndex(
      [movie("item-1", "100")],
      [
        { mediaItemId: "item-1", source: "TMDB", externalId: "22" },
        { mediaItemId: "item-1", source: "IMDB", externalId: "tt0000001" },
      ],
    );

    expect(
      resolveMediaItemId(
        index,
        record({ tmdb_id: 22, imdb_id: "tt0133093" }),
      ),
    ).toEqual({ skipped: "ambiguous" });
  });

  it("prefers TMDB over IMDB", async () => {
    const index = await buildIndex(
      [movie("item-tmdb", "100"), movie("item-imdb", "200")],
      [
        { mediaItemId: "item-tmdb", source: "TMDB", externalId: "22" },
        { mediaItemId: "item-imdb", source: "IMDB", externalId: "tt0133093" },
      ],
    );

    expect(
      resolveMediaItemId(index, record({ tmdb_id: 22, imdb_id: "tt0133093" })),
    ).toEqual({ mediaItemId: "item-tmdb" });
  });

  it("resolves by TMDB even when another row carries the record's TVDB id", async () => {
    // TVDB is never a film identity here, so it neither wins over TMDB nor
    // makes the pair ambiguous.
    const index = await buildIndex(
      [movie("item-tvdb", "100"), movie("item-tmdb", "200")],
      [
        { mediaItemId: "item-tvdb", source: "TVDB", externalId: "11" },
        { mediaItemId: "item-tmdb", source: "TMDB", externalId: "22" },
      ],
    );

    expect(
      resolveMediaItemId(index, record({ tvdb_id: 11, tmdb_id: 22 })),
    ).toEqual({ mediaItemId: "item-tmdb" });
  });

  it("falls back to IMDB last", async () => {
    const index = await buildIndex(
      [movie("item-imdb", "300")],
      [{ mediaItemId: "item-imdb", source: "IMDB", externalId: "tt0133093" }],
    );

    expect(
      resolveMediaItemId(
        index,
        record({ tvdb_id: 11, tmdb_id: 22, imdb_id: "tt0133093" }),
      ),
    ).toEqual({ mediaItemId: "item-imdb" });
  });

  it("matches the external-id source case-insensitively", async () => {
    // `MediaItemExternalId.source` is conventionally "TMDB" but nothing
    // enforces the casing — `series-key.ts` compares with UPPER() for the same
    // reason, and the index query normalizes the same way.
    const index = await buildIndex(
      [movie("item-1", "100")],
      [{ mediaItemId: "item-1", source: "tmdb", externalId: "550" }],
    );

    expect(resolveMediaItemId(index, record({ tmdb_id: 550 }))).toEqual({
      mediaItemId: "item-1",
    });
  });

  it("does not join a movie record to a series row sharing the id", async () => {
    // TMDB movie and TV ids share one numeric space.
    const index = await buildIndex(
      [episode("ep-1", "1001", 1, 1)],
      [{ mediaItemId: "ep-1", source: "TMDB", externalId: "42" }],
    );

    expect(resolveMediaItemId(index, record({ tmdb_id: 42 }))).toEqual({
      skipped: "unresolved",
    });
  });

  it("does not join a track record to a movie row sharing the id", async () => {
    const index = await buildIndex(
      [movie("item-1", "100")],
      [{ mediaItemId: "item-1", source: "TMDB", externalId: "550" }],
    );

    expect(
      resolveMediaItemId(index, record({ media_type: "track", tmdb_id: 550 })),
    ).toEqual({ skipped: "unresolved" });
  });

  it("skips a record with no rating key and no provider ids", async () => {
    const index = await buildIndex([movie("item-1", "100")]);

    expect(resolveMediaItemId(index, record())).toEqual({
      skipped: "unresolved",
    });
  });

  it("skips as ambiguous when two rows share a provider id", async () => {
    const index = await buildIndex(
      [movie("item-1", "100"), movie("item-2", "200")],
      [
        { mediaItemId: "item-1", source: "TMDB", externalId: "550" },
        { mediaItemId: "item-2", source: "TMDB", externalId: "550" },
      ],
    );

    expect(resolveMediaItemId(index, record({ tmdb_id: 550 }))).toEqual({
      skipped: "ambiguous",
    });
  });
});

describe("resolveMediaItemId — unsupported types", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(["live", "photo", "trailer", "unknown"] as const)(
    "refuses a %s record before any lookup",
    async (mediaType) => {
      // None of these is a library item, so even an exact rating-key hit would
      // be a namespace collision rather than a match.
      const index = await buildIndex([movie("item-1", "100")]);

      expect(
        resolveMediaItemId(
          index,
          record({ media_type: mediaType, rating_key: "100" }),
        ),
      ).toEqual({ skipped: "unsupported-type" });
    },
  );
});

describe("resolveMediaItemId — a rating key that now points somewhere else", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Rating keys are the server's own ids, and Plex reuses them — they are
  // rowids, so a key that identified a deleted film can later identify a
  // different one. An un-corroborated hit files the old item's plays against
  // the new item under REAL usernames, which is the direction that ARMS a
  // positive `watchedByUser` DELETE (inflated play state only ever disarms).
  // Nothing revisits an upserted row, so it is permanent.
  it("skips a hit whose type disagrees with the record", async () => {
    const index = await buildIndex([episode("ep-1", "900", 1, 2)]);

    // Tracearr says this play was a movie; the key now belongs to an episode.
    expect(
      resolveMediaItemId(index, record({ media_type: "movie", rating_key: "900" })),
    ).toEqual({ skipped: "ambiguous" });
  });

  it("skips a hit whose TMDB id contradicts the record's", async () => {
    const index = await buildIndex(
      [movie("movie-new", "900")],
      [{ mediaItemId: "movie-new", source: "TMDB", externalId: "111" }],
    );

    expect(
      resolveMediaItemId(
        index,
        record({ media_type: "movie", rating_key: "900", tmdb_id: 222 }),
      ),
    ).toEqual({ skipped: "ambiguous" });
  });

  it("does not contradict on TVDB, which the two catalogues disagree about", async () => {
    // Observed on a live instance for films that are unambiguously the same:
    // "Batman: The Dark Knight Returns, Part 2" is tvdb 2113 in the library
    // and 292129 in Tracearr; "Demon Slayer: Infinity Castle" is 357928 vs
    // 357931. TVDB carries more than one namespace and the two systems
    // populate it from different ones, so a mismatch there proves nothing —
    // only TMDB and IMDB are worth contradicting on.
    const index = await buildIndex(
      [movie("movie-1", "900")],
      [{ mediaItemId: "movie-1", source: "TVDB", externalId: "2113" }],
    );

    expect(
      resolveMediaItemId(
        index,
        record({ media_type: "movie", rating_key: "900", tvdb_id: 292129 }),
      ),
    ).toEqual({ mediaItemId: "movie-1" });
  });

  it("still resolves when the ids agree", async () => {
    const index = await buildIndex(
      [movie("movie-1", "900")],
      [{ mediaItemId: "movie-1", source: "TMDB", externalId: "111" }],
    );

    expect(
      resolveMediaItemId(
        index,
        record({ media_type: "movie", rating_key: "900", tmdb_id: 111 }),
      ),
    ).toEqual({ mediaItemId: "movie-1" });
  });

  it("accepts silence on either side rather than treating it as disagreement", async () => {
    // Provider ids are far from universally populated; refusing on absence
    // would drop most legitimate plays to catch a rare reuse.
    const bare = await buildIndex([movie("movie-1", "900")]);
    expect(
      resolveMediaItemId(
        bare,
        record({ media_type: "movie", rating_key: "900", tmdb_id: 222 }),
      ),
    ).toEqual({ mediaItemId: "movie-1" });

    const withId = await buildIndex(
      [movie("movie-1", "900")],
      [{ mediaItemId: "movie-1", source: "TMDB", externalId: "111" }],
    );
    // The record carries an IMDB id the item has nothing to compare against.
    expect(
      resolveMediaItemId(
        withId,
        record({ media_type: "movie", rating_key: "900", imdb_id: "tt999" }),
      ),
    ).toEqual({ mediaItemId: "movie-1" });
  });
});

describe("resolveMediaItemId — episodes are corroborated on the show, not on provider ids", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // The granularity trap, found in production. Tracearr sends the EPISODE's
  // tvdb/tmdb/imdb — a different value per episode — while Librariarr stores
  // the SERIES-level ids on every episode row. Comparing them finds a
  // mismatch for every episode of every show whose records carry ids, which
  // is most of them: measured against a live instance this rejected all 138
  // episodes of one show whose plays Tracearr held under our own rating keys,
  // while shows whose records happened to carry no ids imported fine.
  it("resolves an episode whose record carries episode-level provider ids", async () => {
    const index = await buildIndex(
      [{ ...episode("ep-1", "157667", 1, 1), grandparentRatingKey: "58337" }],
      // Series-level ids, as the sync stores them on every episode.
      [
        { mediaItemId: "ep-1", source: "TVDB", externalId: "248741" },
        { mediaItemId: "ep-1", source: "TMDB", externalId: "1418" },
      ],
    );

    expect(
      resolveMediaItemId(
        index,
        record({
          media_type: "episode",
          rating_key: "157667",
          grandparent_rating_key: "58337",
          season_number: 1,
          episode_number: 1,
          // The EPISODE's ids — not comparable to ours. TMDB is the one a
          // movie-style contradiction check would trip on.
          tvdb_id: 4099506,
          tmdb_id: 64767,
        }),
      ),
    ).toEqual({ mediaItemId: "ep-1" });
  });

  it("still skips an episode whose rating key now belongs to a different show", async () => {
    // The reuse hazard the corroboration exists for, checked on the one id
    // that IS comparable: the show's own rating key on the same server.
    const index = await buildIndex([
      { ...episode("ep-1", "157667", 1, 1), grandparentRatingKey: "99999" },
    ]);

    expect(
      resolveMediaItemId(
        index,
        record({
          media_type: "episode",
          rating_key: "157667",
          grandparent_rating_key: "58337",
          season_number: 1,
          episode_number: 1,
        }),
      ),
    ).toEqual({ skipped: "ambiguous" });
  });

  it("accepts when either side has no show rating key", async () => {
    const index = await buildIndex([
      { ...episode("ep-1", "157667", 1, 1), grandparentRatingKey: null },
    ]);

    expect(
      resolveMediaItemId(
        index,
        record({
          media_type: "episode",
          rating_key: "157667",
          grandparent_rating_key: "58337",
          season_number: 1,
          episode_number: 1,
        }),
      ),
    ).toEqual({ mediaItemId: "ep-1" });
  });
});

describe("resolveByCanonicalMedia — a play recorded under a replaced rating key", () => {
  const SERVER = "tracearr-server-1";

  function resource(overrides: Partial<TracearrMediaResource> = {}): TracearrMediaResource {
    return {
      id: "media-1",
      media_type: "movie",
      show_media_id: null,
      imdb_id: null,
      tmdb_id: null,
      tvdb_id: null,
      availability: [],
      ...overrides,
    };
  }

  const live = (ratingKey: string, serverId = SERVER) => ({
    server_id: serverId,
    rating_key: ratingKey,
    removed_at: null,
  });

  it("offers only records that carry a media id and a library media type", () => {
    expect(canResolveByCanonicalMedia(record({ media_id: "media-1" }))).toBe(true);
    expect(canResolveByCanonicalMedia(record({ media_id: "  " }))).toBe(false);
    expect(canResolveByCanonicalMedia(record({ media_id: null }))).toBe(false);
    expect(canResolveByCanonicalMedia(record())).toBe(false);
    expect(canResolveByCanonicalMedia(record({ media_type: "trailer", media_id: "media-1" }))).toBe(false);
  });

  it("resolves a movie through this server's current key for the canonical item", async () => {
    const index = await buildIndex([movie("item-new", "200")]);
    const stale = record({ rating_key: "100", media_id: "media-1" });

    expect(resolveMediaItemId(index, stale)).toEqual({ skipped: "unresolved" });
    expect(
      resolveByCanonicalMedia(index, stale, resource({ availability: [live("200")] }), SERVER),
    ).toEqual({ mediaItemId: "item-new" });
  });

  const episodeRow = (id: string, ratingKey: string, showKey: string | null): ItemRow => ({
    ...episode(id, ratingKey, 1, 2),
    grandparentRatingKey: showKey,
  });
  const show = (keys: string[]) =>
    resource({ id: "media-show", media_type: "show", availability: keys.map((key) => live(key)) });
  const episodeResource = resource({
    id: "media-ep",
    media_type: "episode",
    show_media_id: "media-show",
    tvdb_id: 999,
    availability: [live("500")],
  });
  const staleEpisode = record({ media_type: "episode", rating_key: "400", media_id: "media-ep" });

  it("resolves an episode through its current key when it sits under a live copy of its show", async () => {
    const index = await buildIndex([episodeRow("ep-new", "500", "show-new")]);
    expect(
      resolveByCanonicalMedia(index, staleEpisode, episodeResource, SERVER, { show: show(["show-new"]) }),
    ).toEqual({ mediaItemId: "ep-new" });
  });

  it("refuses an episode row under a different show — a live key the server has since reused", async () => {
    const index = await buildIndex([episodeRow("ep-other", "500", "show-other")]);
    expect(
      resolveByCanonicalMedia(index, staleEpisode, episodeResource, SERVER, { show: show(["show-new"]) }),
    ).toEqual({ skipped: "ambiguous" });
  });

  it("skips an episode it cannot corroborate: no show, a show of no live copy here, or a row with no show key", async () => {
    const withShow = await buildIndex([episodeRow("ep-new", "500", "show-new")]);
    expect(resolveByCanonicalMedia(withShow, staleEpisode, episodeResource, SERVER)).toEqual({
      skipped: "unresolved",
    });
    // Whatever label Tracearr gives a show, its live keys are what count.
    expect(
      resolveByCanonicalMedia(withShow, staleEpisode, episodeResource, SERVER, {
        show: resource({ id: "media-show", media_type: "season", availability: [live("show-new")] }),
      }),
    ).toEqual({ mediaItemId: "ep-new" });
    expect(
      resolveByCanonicalMedia(withShow, staleEpisode, episodeResource, SERVER, { show: show(["show-x"]) }),
    ).toEqual({ skipped: "ambiguous" });

    const noShowKey = await buildIndex([episodeRow("ep-new", "500", null)]);
    expect(
      resolveByCanonicalMedia(noShowKey, staleEpisode, episodeResource, SERVER, { show: show(["show-new"]) }),
    ).toEqual({ skipped: "unresolved" });
  });


  it("ignores another server's copies and this server's removed ones", async () => {
    const index = await buildIndex([movie("item-a", "200"), movie("item-b", "300")]);
    const result = resolveByCanonicalMedia(
      index,
      record({ media_id: "media-1" }),
      resource({
        availability: [
          live("200", "another-server"),
          { server_id: SERVER, rating_key: "300", removed_at: "2024-01-01T00:00:00.000Z" },
        ],
      }),
      SERVER,
    );
    expect(result).toEqual({ skipped: "unresolved" });
  });

  it("refuses a resource of another media type", async () => {
    const index = await buildIndex([movie("item-new", "200")]);
    expect(
      resolveByCanonicalMedia(
        index,
        record({ media_id: "media-1" }),
        resource({ media_type: "episode", availability: [live("200")] }),
        SERVER,
      ),
    ).toEqual({ skipped: "unresolved" });
  });

  it("skips when the live keys name rows of the wrong type", async () => {
    const index = await buildIndex([episode("ep-1", "200", 1, 1)]);
    expect(
      resolveByCanonicalMedia(
        index,
        record({ media_id: "media-1" }),
        resource({ availability: [live("200")] }),
        SERVER,
      ),
    ).toEqual({ skipped: "unresolved" });
  });

  it("skips as ambiguous when the live copies resolve to two rows", async () => {
    const index = await buildIndex([movie("item-a", "200"), movie("item-b", "300")]);
    expect(
      resolveByCanonicalMedia(
        index,
        record({ media_id: "media-1" }),
        resource({ availability: [live("200"), live("300")] }),
        SERVER,
      ),
    ).toEqual({ skipped: "ambiguous" });
  });

  it("accepts two live copies that are the same row", async () => {
    const index = await buildIndex([movie("item-a", "200")]);
    expect(
      resolveByCanonicalMedia(
        index,
        record({ media_id: "media-1" }),
        resource({ availability: [live("200"), live(" 200 ")] }),
        SERVER,
      ),
    ).toEqual({ mediaItemId: "item-a" });
  });

  it("refuses a live-key hit whose TMDB id contradicts the canonical item's", async () => {
    const index = await buildIndex(
      [movie("item-a", "200")],
      [{ mediaItemId: "item-a", source: "TMDB", externalId: "111" }],
    );
    expect(
      resolveByCanonicalMedia(
        index,
        record({ media_id: "media-1" }),
        resource({ tmdb_id: 222, availability: [live("200")] }),
        SERVER,
      ),
    ).toEqual({ skipped: "ambiguous" });
  });

  it("falls back to the canonical item's TMDB id when no live copy is indexed", async () => {
    const index = await buildIndex(
      [movie("item-a", "200")],
      [{ mediaItemId: "item-a", source: "TMDB", externalId: "111" }],
    );
    expect(
      resolveByCanonicalMedia(
        index,
        record({ media_id: "media-1" }),
        resource({ tmdb_id: 111 }),
        SERVER,
      ),
    ).toEqual({ mediaItemId: "item-a" });
  });

  it("never falls back to provider ids for an episode", async () => {
    const index = await buildIndex(
      [episode("ep-1", "500", 1, 1)],
      [{ mediaItemId: "ep-1", source: "TMDB", externalId: "111" }],
    );
    expect(
      resolveByCanonicalMedia(
        index,
        record({ media_type: "episode", media_id: "media-ep" }),
        resource({ media_type: "episode", tmdb_id: 111 }),
        SERVER,
      ),
    ).toEqual({ skipped: "unresolved" });
  });

  it("refuses an unsupported record type", async () => {
    const index = await buildIndex([movie("item-a", "200")]);
    expect(
      resolveByCanonicalMedia(
        index,
        record({ media_type: "live", media_id: "media-1" }),
        resource({ availability: [live("200")] }),
        SERVER,
      ),
    ).toEqual({ skipped: "unsupported-type" });
  });
});
