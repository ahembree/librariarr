import { describe, it, expect, beforeEach, vi } from "vitest";
import type { TracearrHistoryRecord } from "@/lib/tracearr/tracearr-client";

/**
 * The targeted recovery pass for a re-added item.
 *
 * Deleting a `MediaItem` cascade-deletes its `WatchHistory`, so an item that
 * comes back reads as never watched — `playCount 0`, `lastPlayedAt null` — which
 * is exactly the state a "not played in N months" or `playCount = 0` DELETE rule
 * fires on. The plays still exist in Tracearr; this pass asks for them by rating
 * key.
 *
 * The invariants worth locking down are the ones whose failure is invisible:
 * `rating_key` takes ONE value per request, so an unbounded candidate set is
 * thousands of requests per run against a rolling per-minute rate limit — both
 * the 7-day window and the cap are load-bearing, and a query that quietly lost
 * either would still pass every "it recovers the plays" assertion. Likewise the
 * records must go through the shared importer: a second copy of the row mapping
 * or the ON CONFLICT merge rules would drift silently.
 */

const m = vi.hoisted(() => ({
  prisma: {
    mediaServer: { findFirst: vi.fn() },
    $queryRawUnsafe: vi.fn(),
  },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  getHistoryForItem: vi.fn(),
  getHistoryForMedia: vi.fn(),
  getServerAccountNames: vi.fn(),
  canonicalLookup: { lookup: vi.fn() },
  buildTracearrJoinIndex: vi.fn(),
  importTracearrRecords: vi.fn(),
  resolveInstanceForServer: vi.fn(),
  reconcileWatchStateFromHistory: vi.fn(),
  invalidateMediaCaches: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: m.prisma }));
vi.mock("@/lib/logger", () => ({ logger: m.logger }));
vi.mock("@/lib/cache/invalidate", () => ({
  invalidateMediaCaches: m.invalidateMediaCaches,
}));
vi.mock("@/lib/sync/watch-reconcile", () => ({
  reconcileWatchStateFromHistory: m.reconcileWatchStateFromHistory,
}));
vi.mock("@/lib/sync/tracearr-join", () => ({
  buildTracearrJoinIndex: m.buildTracearrJoinIndex,
}));
vi.mock("@/lib/sync/sync-tracearr-history", () => ({
  importTracearrRecords: m.importTracearrRecords,
  resolveInstanceForServer: m.resolveInstanceForServer,
  createCanonicalMediaLookup: () => m.canonicalLookup,
}));
vi.mock("@/lib/tracearr/tracearr-client", () => ({
  // Constructor mock — must be a `function`, not an arrow (Vitest 4).
  TracearrClient: function (this: Record<string, unknown>) {
    this.getHistoryForItem = m.getHistoryForItem;
    this.getHistoryForMedia = m.getHistoryForMedia;
    this.getServerAccountNames = m.getServerAccountNames;
  },
  TracearrMediaUnavailableError: class TracearrMediaUnavailableError extends Error {
    constructor(readonly status: number) {
      super(`HTTP ${status}`);
    }
  },
}));

import { IntegrationError } from "@/lib/integration-error";
import {
  recoverHistoryForNewItems,
  RECENT_ADDITION_WINDOW_MS,
  DEFAULT_CANDIDATE_LIMIT,
  MAX_CANDIDATE_LIMIT,
  resetRecoveryAnswers,
} from "@/lib/sync/tracearr-backfill-additions";
import { TracearrMappingChangedError } from "@/lib/sync/tracearr-mapping-changed";

const SERVER_ID = "server-1";
const TRACEARR_SERVER_ID = "11111111-2222-3333-4444-555555555555";

/** The join index is opaque here — only that the SAME one is reused matters. */
const JOIN_INDEX = { serverId: SERVER_ID, itemCount: 3 };

/**
 * Only `id` and `server_id` are read by this module; everything else about a
 * record is the shared importer's business, and its mapping is covered where it
 * lives (`sync-tracearr-history.test.ts`). Casting keeps that boundary visible
 * rather than pretending this pass inspects the full shape.
 */
function play(
  id: string,
  serverId = TRACEARR_SERVER_ID,
  startedAt?: Date,
): TracearrHistoryRecord {
  return {
    id,
    server_id: serverId,
    ...(startedAt ? { started_at: startedAt.toISOString() } : {}),
  } as TracearrHistoryRecord;
}

/**
 * When every candidate was added — "before it was added" is measured against
 * it. The default candidate's server reported no add time, so this is its
 * row's `createdAt`.
 */
const ADDED_AT = new Date("2026-10-30T12:00:00.000Z");
/** A play from before the item was (re-)added: one of the plays it lost. */
const EARLIER = new Date("2026-08-01T20:00:00.000Z");
/** A play from after it was added: the forward pass imports those itself. */
const LATER = new Date("2026-11-01T20:00:00.000Z");

function candidate(n: number) {
  return {
    id: `item-${n}`,
    ratingKey: `${1000 + n}`,
    addedAt: null as Date | null,
    createdAt: ADDED_AT,
    title: `Item ${n}`,
    type: "MOVIE",
    parentTitle: null as string | null,
    seasonNumber: null as number | null,
    episodeNumber: null as number | null,
    // No provider ids by default: the rating-key path is the common case, and a
    // candidate that carries ids would silently exercise the fallback too.
    tmdbId: null,
    imdbId: null,
  };
}

let candidates: Array<{
  id: string;
  ratingKey: string;
  addedAt?: Date | null;
  createdAt?: Date;
  title: string;
  type?: string;
  parentTitle?: string | null;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
  tmdbId: string | null;
  imdbId: string | null;
  tvdbId?: string | null;
}>;

/** The candidate query's SQL and bind params. */
function candidateQuery(): { sql: string; params: unknown[] } {
  const call = m.prisma.$queryRawUnsafe.mock.calls[0] as [string, ...unknown[]];
  return { sql: call[0], params: call.slice(1) };
}

describe("recoverHistoryForNewItems", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRecoveryAnswers();

    candidates = [candidate(1)];

    m.prisma.mediaServer.findFirst.mockResolvedValue({
      id: SERVER_ID,
      name: "Test Plex",
      enabled: true,
      tracearrServerId: TRACEARR_SERVER_ID,
      userId: "user-1",
    });
    m.prisma.$queryRawUnsafe.mockImplementation(async () => candidates);
    m.resolveInstanceForServer.mockResolvedValue({
      id: "tracearr-1",
      name: "Tracearr",
      url: "http://tracearr:8080",
      apiKey: "key",
    });
    m.buildTracearrJoinIndex.mockResolvedValue(JOIN_INDEX);
    m.getHistoryForItem.mockResolvedValue([]);
    m.getHistoryForMedia.mockResolvedValue([]);
    // A populated map is the only state in which this pass may write: the rows
    // it creates are old plays nothing re-delivers, so a missing/empty map has
    // to abort rather than fall back to Tracearr's identity labels.
    m.getServerAccountNames.mockResolvedValue(new Map([["srv-user-1", "usernamea"]]));
    m.importTracearrRecords.mockResolvedValue({
      inserted: 0,
      updated: 0,
      skipped: 0,
      mediaItemIds: [],
    });
    m.reconcileWatchStateFromHistory.mockResolvedValue(0);
  });

  describe("candidate selection", () => {
    it("asks only about items with no Tracearr play from before they were added", async () => {
      await recoverHistoryForNewItems(SERVER_ID);

      const { sql, params } = candidateQuery();
      // An item holding a Tracearr play from before it was added had its
      // history found by the archive walk or an earlier recovery, and asking
      // again would spend a request to learn nothing. A play from AFTER is not
      // that evidence: a re-added film played again before this pass reaches
      // it holds only that new play, and its earlier ones are still missing —
      // so it stays a candidate until Tracearr has answered for it.
      expect(sql).toContain("NOT EXISTS");
      expect(sql).toContain('"WatchHistory"');
      expect(sql).toContain("'TRACEARR'");
      // Added by the media server, not when the row was created: a re-added
      // film played before Librariarr synced it holds a new play older than
      // its row. The row's time only when the server reported none.
      expect(sql).toContain('wh."watchedAt" < COALESCE(mi."addedAt", mi."createdAt")');
      expect(sql).toContain('SELECT mi."id", mi."ratingKey", mi."addedAt"');
      expect(sql).toContain('l."mediaServerId" = $1');
      expect(params[0]).toBe(SERVER_ID);
    });

    it("restricts candidates to the recent-addition window", async () => {
      const before = Date.now();
      await recoverHistoryForNewItems(SERVER_ID);
      const after = Date.now();

      const { sql, params } = candidateQuery();
      expect(sql).toContain('mi."createdAt" > $2');

      // Without this bound the candidate set is "every item that has never been
      // played" — most of a real library — re-queried on every run, forever,
      // one request each.
      const addedAfter = params[1] as Date;
      expect(addedAfter).toBeInstanceOf(Date);
      expect(addedAfter.getTime()).toBeGreaterThanOrEqual(
        before - RECENT_ADDITION_WINDOW_MS,
      );
      expect(addedAfter.getTime()).toBeLessThanOrEqual(
        after - RECENT_ADDITION_WINDOW_MS,
      );
      expect(RECENT_ADDITION_WINDOW_MS).toBe(7 * 24 * 60 * 60 * 1000);
    });

    it("caps the candidate count, because the cap IS the request budget", async () => {
      await recoverHistoryForNewItems(SERVER_ID);
      expect(candidateQuery().sql).toContain("LIMIT $3");
      expect(candidateQuery().params[2]).toBe(DEFAULT_CANDIDATE_LIMIT);

      vi.clearAllMocks();
      m.prisma.$queryRawUnsafe.mockImplementation(async () => candidates);
      await recoverHistoryForNewItems(SERVER_ID, { limit: 5 });
      expect(candidateQuery().params[2]).toBe(5);

      // A caller may ask for less of the budget, never more.
      vi.clearAllMocks();
      m.prisma.$queryRawUnsafe.mockImplementation(async () => candidates);
      await recoverHistoryForNewItems(SERVER_ID, { limit: 50_000 });
      expect(candidateQuery().params[2]).toBe(MAX_CANDIDATE_LIMIT);
    });

    it("takes the newest arrivals when there are more candidates than the cap", async () => {
      await recoverHistoryForNewItems(SERVER_ID);
      expect(candidateQuery().sql).toContain('ORDER BY mi."createdAt" DESC');
    });

    it("does no work at all when nothing has been added", async () => {
      candidates = [];

      const result = await recoverHistoryForNewItems(SERVER_ID);

      expect(result).toEqual({ checked: 0, imported: 0 });
      // The steady state is zero candidates, so it must cost one indexed query
      // and nothing else — no instance lookup, no join index over the whole
      // server's library, no HTTP.
      expect(m.resolveInstanceForServer).not.toHaveBeenCalled();
      expect(m.buildTracearrJoinIndex).not.toHaveBeenCalled();
      expect(m.getHistoryForItem).not.toHaveBeenCalled();
    });

    it("skips a disabled or unmapped server before querying anything", async () => {
      m.prisma.mediaServer.findFirst.mockResolvedValue({
        id: SERVER_ID,
        name: "Test Plex",
        enabled: false,
        tracearrServerId: TRACEARR_SERVER_ID,
        userId: "user-1",
      });
      expect(await recoverHistoryForNewItems(SERVER_ID)).toEqual({
        checked: 0,
        imported: 0,
      });

      m.prisma.mediaServer.findFirst.mockResolvedValue({
        id: SERVER_ID,
        name: "Test Plex",
        enabled: true,
        tracearrServerId: null,
        userId: "user-1",
      });
      expect(await recoverHistoryForNewItems(SERVER_ID)).toEqual({
        checked: 0,
        imported: 0,
      });

      expect(m.prisma.$queryRawUnsafe).not.toHaveBeenCalled();
    });
  });

  describe("lookup and import", () => {
    it("issues exactly one request per candidate rating key", async () => {
      candidates = [candidate(1), candidate(2), candidate(3)];

      await recoverHistoryForNewItems(SERVER_ID);

      // `rating_key` is a single value, not a list — the cost model the cap and
      // the window exist to bound.
      expect(m.getHistoryForItem).toHaveBeenCalledTimes(3);
      // The filter is now an identity object, so the rating key is asked for by
      // name rather than positionally.
      expect(m.getHistoryForItem.mock.calls.map((c) => c[1])).toEqual([
        { ratingKey: "1001" },
        { ratingKey: "1002" },
        { ratingKey: "1003" },
      ]);
      for (const call of m.getHistoryForItem.mock.calls) {
        // Scoped to the mapped Tracearr server: one instance aggregates many.
        expect(call[0]).toBe(TRACEARR_SERVER_ID);
      }
    });

    it("upserts found records through the shared importer and join index", async () => {
      const records = [play("chain-1"), play("chain-2")];
      m.getHistoryForItem.mockResolvedValue(records);
      m.importTracearrRecords.mockResolvedValue({
        inserted: 2,
        updated: 0,
        skipped: 0,
        mediaItemIds: ["item-1"],
      });

      const result = await recoverHistoryForNewItems(SERVER_ID);

      // Through the shared path, never a local copy: the row mapping and the
      // ON CONFLICT merge rules (monotonic progress columns, the `watched`
      // latch) are what stop a re-delivered chain overwriting a fully-watched
      // play with a window-truncated one.
      expect(m.importTracearrRecords).toHaveBeenCalledWith(
        SERVER_ID,
        records,
        JOIN_INDEX,
        // The account-name map: recovered plays must be attributed with the same
        // username vocabulary as every other row on the server, or a re-added
        // item's history lands under a different "person".
        new Map([["srv-user-1", "usernamea"]]),
        // The Tracearr server they came from, which every write re-checks.
        TRACEARR_SERVER_ID,
        expect.objectContaining({ lookup: m.canonicalLookup }),
      );
      expect(result).toEqual({ checked: 1, imported: 2 });
    });

    it("builds the join index once for the whole pass", async () => {
      candidates = [candidate(1), candidate(2), candidate(3)];
      m.getHistoryForItem.mockResolvedValue([play("chain-1")]);
      m.importTracearrRecords.mockResolvedValue({
        inserted: 1,
        updated: 0,
        skipped: 0,
        mediaItemIds: ["item-1"],
      });

      await recoverHistoryForNewItems(SERVER_ID);

      // It loads every candidate item on the server; per-item would make the
      // pass quadratic in the library size.
      expect(m.buildTracearrJoinIndex).toHaveBeenCalledTimes(1);
      expect(m.buildTracearrJoinIndex).toHaveBeenCalledWith(SERVER_ID);
    });

    /** A real-shaped index holding the given candidates under their rating keys. */
    function indexOf(rows: Array<{ id: string; ratingKey: string }>, serverId = SERVER_ID) {
      const byRatingKey = new Map(rows.map((r) => [r.ratingKey, [{ id: r.id }]]));
      return { serverId, byRatingKey, byExternalId: new Map(), itemCount: rows.length, externalIdCount: 0 } as never;
    }

    it("reuses a join index it is handed when every candidate is in it", async () => {
      candidates = [candidate(1), candidate(2)];
      m.getHistoryForItem.mockResolvedValue([play("chain-1")]);
      const given = indexOf([...candidates, { id: "other", ratingKey: "9" }]);

      await recoverHistoryForNewItems(SERVER_ID, { joinIndex: given });

      expect(m.buildTracearrJoinIndex).not.toHaveBeenCalled();
      expect(m.importTracearrRecords).toHaveBeenCalledWith(
        SERVER_ID, expect.any(Array), given, expect.any(Map), TRACEARR_SERVER_ID,
        expect.objectContaining({ lookup: m.canonicalLookup }),
      );
    });

    it("builds its own index when the one handed in misses a candidate, or is another server's", async () => {
      candidates = [candidate(1), candidate(2)];
      m.getHistoryForItem.mockResolvedValue([play("chain-1")]);

      // Item 2 was added after the index was built: resolving its plays
      // against that index would drop them as unresolved, and the item would
      // then be recorded as answered with its plays never imported.
      await recoverHistoryForNewItems(SERVER_ID, { joinIndex: indexOf([candidates[0]]) });
      expect(m.buildTracearrJoinIndex).toHaveBeenCalledTimes(1);
      expect(m.importTracearrRecords).toHaveBeenCalledWith(
        SERVER_ID, expect.any(Array), JOIN_INDEX, expect.any(Map), TRACEARR_SERVER_ID,
        expect.objectContaining({ lookup: m.canonicalLookup }),
      );

      vi.clearAllMocks();
      resetRecoveryAnswers();
      m.buildTracearrJoinIndex.mockResolvedValue(JOIN_INDEX);
      // A rating key now held by a DIFFERENT row (a delete and re-add reused it).
      await recoverHistoryForNewItems(SERVER_ID, {
        joinIndex: indexOf([{ id: "item-1", ratingKey: "1001" }, { id: "stale", ratingKey: "1002" }]),
      });
      expect(m.buildTracearrJoinIndex).toHaveBeenCalledTimes(1);

      vi.clearAllMocks();
      resetRecoveryAnswers();
      m.buildTracearrJoinIndex.mockResolvedValue(JOIN_INDEX);
      await recoverHistoryForNewItems(SERVER_ID, { joinIndex: indexOf(candidates, "another-server") });
      expect(m.buildTracearrJoinIndex).toHaveBeenCalledTimes(1);
    });

    it("counts merged rows as imported, not just new ones", async () => {
      m.getHistoryForItem.mockResolvedValue([play("chain-1")]);
      m.importTracearrRecords.mockResolvedValue({
        inserted: 1,
        updated: 3,
        skipped: 2,
        mediaItemIds: ["item-1"],
      });

      expect(await recoverHistoryForNewItems(SERVER_ID)).toEqual({
        checked: 1,
        imported: 4,
      });
    });

    it("handles an item Tracearr has no plays for without writing anything", async () => {
      m.getHistoryForItem.mockResolvedValue([]);

      const result = await recoverHistoryForNewItems(SERVER_ID);

      // The common answer for a newly added item, and not a failure.
      expect(m.importTracearrRecords).not.toHaveBeenCalled();
      expect(m.reconcileWatchStateFromHistory).not.toHaveBeenCalled();
      expect(m.invalidateMediaCaches).not.toHaveBeenCalled();
      expect(m.logger.warn).not.toHaveBeenCalled();
      expect(result).toEqual({ checked: 1, imported: 0 });
    });

    it("drops records belonging to another media server on the same Tracearr", async () => {
      m.getHistoryForItem.mockResolvedValue([
        play("chain-1", "some-other-server"),
      ]);

      const result = await recoverHistoryForNewItems(SERVER_ID);

      // A rating key is only unique within one server — importing these would
      // attach a stranger's play to this server's item, and `playCount` is
      // monotonic, so it could never be walked back.
      expect(m.importTracearrRecords).not.toHaveBeenCalled();
      expect(result).toEqual({ checked: 1, imported: 0 });
    });

    it("reconciles play state and drops caches once something is imported", async () => {
      m.getHistoryForItem.mockResolvedValue([play("chain-1")]);
      m.importTracearrRecords.mockResolvedValue({
        inserted: 1,
        updated: 0,
        skipped: 0,
        mediaItemIds: ["item-1"],
      });

      await recoverHistoryForNewItems(SERVER_ID);

      // Without the reconcile the recovered item still reports playCount 0 —
      // the column the lifecycle rules actually read — so the pass would have
      // achieved nothing the rules can see. Scoped to the items it wrote to.
      expect(m.reconcileWatchStateFromHistory).toHaveBeenCalledWith(SERVER_ID, { mediaItemIds: ["item-1"] });
      expect(m.invalidateMediaCaches).toHaveBeenCalledTimes(1);
    });

    it("keeps the imported rows when the reconcile fails", async () => {
      m.getHistoryForItem.mockResolvedValue([play("chain-1")]);
      m.importTracearrRecords.mockResolvedValue({
        inserted: 1,
        updated: 0,
        skipped: 0,
        mediaItemIds: ["item-1"],
      });
      m.reconcileWatchStateFromHistory.mockRejectedValueOnce(new Error("db down"));

      // The rows are committed; the next run's reconcile corrects the columns.
      expect(await recoverHistoryForNewItems(SERVER_ID)).toEqual({
        checked: 1,
        imported: 1,
      });
      expect(m.logger.warn).toHaveBeenCalledWith(
        "WatchHistory",
        'Failed to reconcile play state after recovering Tracearr history for "Test Plex"',
        { error: "Error: db down" },
      );
      // The caches still drop, so the recovered plays show on the History page.
      expect(m.invalidateMediaCaches).toHaveBeenCalledTimes(1);
    });
  });

  describe("stopping and failure", () => {
    it("stops between items when the signal aborts", async () => {
      candidates = [candidate(1), candidate(2), candidate(3)];
      const controller = new AbortController();
      m.getHistoryForItem.mockImplementation(async () => {
        controller.abort();
        return [];
      });

      const result = await recoverHistoryForNewItems(SERVER_ID, {
        signal: controller.signal,
      });

      // Stopping is a clean outcome, not a failure: candidacy is re-derived
      // from the rows, so the untouched items are simply candidates next run.
      expect(m.getHistoryForItem).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ checked: 1, imported: 0 });
      // The signal is handed to the client too, so an in-flight request and its
      // rate-limit backoff are interrupted rather than waited out.
      expect(m.getHistoryForItem.mock.calls[0][2]).toEqual({
        signal: controller.signal,
      });
    });

    it("does not abort the pass when one item's lookup fails", async () => {
      candidates = [candidate(1), candidate(2), candidate(3)];
      // A failure about this item's answer, not the host — a 429 or an
      // unreachable Tracearr stops the pass instead (see below).
      m.getHistoryForItem
        .mockRejectedValueOnce(new TypeError("Cannot read properties of undefined (reading 'records')"))
        .mockResolvedValue([play("chain-1")]);
      m.importTracearrRecords.mockResolvedValue({
        inserted: 1,
        updated: 0,
        skipped: 0,
        mediaItemIds: ["item-1"],
      });

      const result = await recoverHistoryForNewItems(SERVER_ID);

      expect(m.getHistoryForItem).toHaveBeenCalledTimes(3);
      expect(result).toEqual({ checked: 3, imported: 2 });
      expect(m.logger.warn).toHaveBeenCalledWith(
        "WatchHistory",
        'Could not recover Tracearr history for "Item 1" on "Test Plex" — continuing with the remaining candidates',
        { error: "TypeError: Cannot read properties of undefined (reading 'records')" },
      );
    });

    it.each([
      ["unreachable", null],
      ["a 5xx", 503],
      ["a 429 that outlasted its budget", 429],
    ])("stops the pass when Tracearr itself fails (%s)", async (_label, status) => {
      // Every remaining candidate would fail the same way, each paying the
      // client's whole retry budget on the serial MAIN_QUEUE.
      candidates = [candidate(1), candidate(2), candidate(3)];
      const hostError = new IntegrationError("Tracearr", {
        config: { url: "/api/v2/public/history", method: "get" },
        code: status === null ? "ECONNABORTED" : "ERR_BAD_RESPONSE",
        response: status === null ? undefined : { status, data: {} },
      } as never);
      m.getHistoryForItem.mockRejectedValue(hostError);

      const result = await recoverHistoryForNewItems(SERVER_ID);

      expect(m.getHistoryForItem).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ checked: 1, imported: 0 });
      expect(m.logger.warn).toHaveBeenCalledWith(
        "WatchHistory",
        expect.stringContaining("Stopping Tracearr play recovery"),
        expect.anything(),
      );
    });

    it("keeps going after an item-specific 500 — it says nothing about the host", async () => {
      candidates = [candidate(1), candidate(2), candidate(3)];
      const itemError = new IntegrationError("Tracearr", {
        config: { url: "/api/v2/public/history", method: "get" },
        code: "ERR_BAD_RESPONSE",
        response: { status: 500, data: {} },
      } as never);
      m.getHistoryForItem.mockRejectedValueOnce(itemError).mockResolvedValue([play("chain-1")]);
      m.importTracearrRecords.mockResolvedValue({ inserted: 1, updated: 0, skipped: 0, mediaItemIds: ["item-1"] });

      const result = await recoverHistoryForNewItems(SERVER_ID);

      expect(m.getHistoryForItem).toHaveBeenCalledTimes(3);
      expect(result).toEqual({ checked: 3, imported: 2 });
      expect(m.logger.warn).not.toHaveBeenCalledWith(
        "WatchHistory",
        expect.stringContaining("Stopping Tracearr play recovery"),
        expect.anything(),
      );
    });

    it("names an episode it could not recover by its show and SxxExx", async () => {
      candidates = [{
        ...candidate(1), type: "SERIES", title: "Pilot", parentTitle: "Breaking Bad", seasonNumber: 1, episodeNumber: 2,
      }];
      m.getHistoryForItem.mockRejectedValueOnce(new IntegrationError("Tracearr", {
        config: { url: "/api/v2/public/history", method: "get" },
        code: "ERR_BAD_RESPONSE",
        response: { status: 500, data: {} },
      } as never));

      await recoverHistoryForNewItems(SERVER_ID);

      expect(m.logger.warn).toHaveBeenCalledWith(
        "WatchHistory",
        'Could not recover Tracearr history for "Breaking Bad S01E02" on "Test Plex" — continuing with the remaining candidates',
        expect.anything(),
      );
    });

    it("stops quietly when cancelled mid-lookup, without blaming Tracearr", async () => {
      candidates = [candidate(1), candidate(2)];
      const controller = new AbortController();
      m.getHistoryForItem.mockImplementation(async () => {
        controller.abort();
        throw new IntegrationError("Tracearr", {
          config: { url: "/api/v2/public/history", method: "get" },
          code: "ERR_CANCELED",
        } as never);
      });

      await recoverHistoryForNewItems(SERVER_ID, { signal: controller.signal });

      expect(m.getHistoryForItem).toHaveBeenCalledTimes(1);
      expect(m.logger.warn).not.toHaveBeenCalledWith(
        "WatchHistory",
        expect.stringContaining("not answering"),
        expect.anything(),
      );
    });

    it("does not abort the pass when one item's write fails", async () => {
      candidates = [candidate(1), candidate(2)];
      m.getHistoryForItem.mockResolvedValue([play("chain-1")]);
      // The FK is required and cascades: an item deleted between the candidate
      // query and the write rejects its own batch, and only its own.
      m.importTracearrRecords
        .mockRejectedValueOnce(new Error("foreign key violation"))
        .mockResolvedValue({ inserted: 1, updated: 0, skipped: 0, mediaItemIds: ["item-1"] });

      expect(await recoverHistoryForNewItems(SERVER_ID)).toEqual({
        checked: 2,
        imported: 1,
      });
    });

    it("logs a summary of what it checked, imported and skipped", async () => {
      candidates = [candidate(1), candidate(2)];
      m.getHistoryForItem.mockResolvedValue([play("chain-1")]);
      m.importTracearrRecords.mockResolvedValue({
        inserted: 1,
        updated: 0,
        skipped: 4,
        mediaItemIds: ["item-1"],
      });

      await recoverHistoryForNewItems(SERVER_ID);

      expect(m.logger.info).toHaveBeenCalledWith(
        "WatchHistory",
        // Two candidates, each contributing one imported row and four records
        // the resolver refused to name.
        expect.stringMatching(/checked 2 .*imported 2 play\(s\).*8 unjoinable/),
      );
    });
  });

  describe("recovering an item whose rating key changed", () => {
    it("falls back to the provider id when the rating key has no plays", async () => {
      // The re-add case: Plex mints a NEW rating key when an item is removed
      // and added back, so the old plays are unreachable by key. Without this
      // fallback the whole pass is a no-op for the situation it exists to fix.
      candidates = [
        { id: "item-1", ratingKey: "9999", title: "Re-added Film", tmdbId: "603", imdbId: null },
      ];
      m.getHistoryForItem
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([play("chain-1")]);

      await recoverHistoryForNewItems(SERVER_ID);

      expect(m.getHistoryForItem).toHaveBeenCalledTimes(2);
      expect(m.getHistoryForItem.mock.calls[0][1]).toEqual({ ratingKey: "9999" });
      expect(m.getHistoryForItem.mock.calls[1][1]).toEqual({
        tmdbId: "603",
        imdbId: null,
      });
      // The play the provider id found is what gets imported.
      expect(m.importTracearrRecords).toHaveBeenCalledExactlyOnceWith(
        SERVER_ID,
        [play("chain-1")],
        JOIN_INDEX,
        expect.any(Map),
        TRACEARR_SERVER_ID,
        expect.objectContaining({ lookup: m.canonicalLookup }),
      );
    });

    it("does not fall back when the rating key already found plays from before the item was added", async () => {
      // The key survived (a library rescan rather than a re-add): its answer
      // already holds the lost plays, so a second request learns nothing.
      candidates = [
        { id: "item-1", ratingKey: "1001", createdAt: ADDED_AT, title: "Film", tmdbId: "603", imdbId: null },
      ];
      m.getHistoryForItem.mockResolvedValueOnce([
        play("chain-new", TRACEARR_SERVER_ID, LATER),
        play("chain-old", TRACEARR_SERVER_ID, EARLIER),
      ]);

      await recoverHistoryForNewItems(SERVER_ID);

      expect(m.getHistoryForItem).toHaveBeenCalledTimes(1);
    });

    it("falls back when the rating key found only plays from after the item was added", async () => {
      // The common re-add: a film deleted by a rule, re-downloaded under a new
      // rating key and watched again before this pass ran. The new key holds
      // that one new play; the earlier plays — and earlier watchers — are only
      // reachable by provider id.
      candidates = [
        { id: "item-1", ratingKey: "9999", createdAt: ADDED_AT, title: "Re-added Film", tmdbId: "603", imdbId: null },
      ];
      const newPlay = play("chain-new", TRACEARR_SERVER_ID, LATER);
      const oldPlay = play("chain-old", TRACEARR_SERVER_ID, EARLIER);
      m.getHistoryForItem
        .mockResolvedValueOnce([newPlay])
        // The provider lookup returns the new key's play as well.
        .mockResolvedValueOnce([newPlay, oldPlay]);
      m.importTracearrRecords.mockResolvedValue({ inserted: 1, updated: 1, skipped: 0, mediaItemIds: ["item-1"] });

      await expect(recoverHistoryForNewItems(SERVER_ID)).resolves.toEqual({ checked: 1, imported: 2 });

      expect(m.getHistoryForItem).toHaveBeenCalledTimes(2);
      expect(m.getHistoryForItem.mock.calls[1][1]).toEqual({ tmdbId: "603", imdbId: null });
      // Everything goes to the shared importer, which de-duplicates the chain
      // both answers carry.
      const imported = m.importTracearrRecords.mock.calls[0][1] as TracearrHistoryRecord[];
      expect(imported.map((r) => r.id).sort()).toEqual(["chain-new", "chain-new", "chain-old"]);
    });

    it("measures 'before it was added' from the server's add time, not the row's", async () => {
      // Re-added on the server, watched again, and only then synced: the new
      // play is older than the row but newer than the add, so it is not one
      // of the plays the item kept.
      const createdAt = new Date(LATER.getTime() + 24 * 60 * 60 * 1000);
      candidates = [
        { id: "item-1", ratingKey: "9999", addedAt: ADDED_AT, createdAt, title: "Re-added Film", tmdbId: "603", imdbId: null },
      ];
      const newPlay = play("chain-new", TRACEARR_SERVER_ID, LATER);
      m.getHistoryForItem
        .mockResolvedValueOnce([newPlay])
        .mockResolvedValueOnce([newPlay, play("chain-old", TRACEARR_SERVER_ID, EARLIER)]);

      await recoverHistoryForNewItems(SERVER_ID);

      expect(m.getHistoryForItem).toHaveBeenCalledTimes(2);
      expect(m.getHistoryForItem.mock.calls[1][1]).toEqual({ tmdbId: "603", imdbId: null });
    });

    it("measures from the row's creation when the server reported no add time", async () => {
      // `addedAt` NULL: the same play is from before the row, so the key's
      // answer already holds the item's history.
      const createdAt = new Date(LATER.getTime() + 24 * 60 * 60 * 1000);
      candidates = [
        { id: "item-1", ratingKey: "9999", addedAt: null, createdAt, title: "Film", tmdbId: "603", imdbId: null },
      ];
      m.getHistoryForItem.mockResolvedValueOnce([play("chain-new", TRACEARR_SERVER_ID, LATER)]);

      await recoverHistoryForNewItems(SERVER_ID);

      expect(m.getHistoryForItem).toHaveBeenCalledTimes(1);
    });

    it("does not count another server's earlier play as one the item kept", async () => {
      // A rating key is unique only within one media server: an old play of a
      // different server under the same key says nothing about this item.
      candidates = [
        { id: "item-1", ratingKey: "9999", createdAt: ADDED_AT, title: "Re-added Film", tmdbId: "603", imdbId: null },
      ];
      m.getHistoryForItem
        .mockResolvedValueOnce([play("chain-foreign", "some-other-server", EARLIER)])
        .mockResolvedValueOnce([play("chain-old", TRACEARR_SERVER_ID, EARLIER)]);

      await recoverHistoryForNewItems(SERVER_ID);

      expect(m.getHistoryForItem).toHaveBeenCalledTimes(2);
    });

    it("asks for an episode's old plays by its show's canonical ref, never by provider-id filter", async () => {
      // An episode row stores the SERIES-level ids while Tracearr files plays
      // under EPISODE-level ones, so a `/history?tmdb_id=` filter by the show's
      // id could only return plays of whatever else carries that number. The
      // show's canonical history is a different question: every play of every
      // episode of THAT show, each resolved to its own episode by the importer.
      candidates = [
        {
          id: "item-1",
          ratingKey: "9001",
          createdAt: ADDED_AT,
          title: "Pilot",
          type: "SERIES",
          parentTitle: "Show",
          seasonNumber: 1,
          episodeNumber: 1,
          tmdbId: "1396",
          imdbId: "tt0903747",
        },
      ];
      m.getHistoryForMedia.mockResolvedValue([play("chain-old", TRACEARR_SERVER_ID, EARLIER)]);

      await recoverHistoryForNewItems(SERVER_ID);

      expect(m.getHistoryForItem).not.toHaveBeenCalled();
      expect(m.getHistoryForMedia).toHaveBeenCalledExactlyOnceWith("show:tmdb:1396", expect.anything());
      expect(m.importTracearrRecords).toHaveBeenCalledExactlyOnceWith(
        SERVER_ID,
        [play("chain-old", TRACEARR_SERVER_ID, EARLIER)],
        JOIN_INDEX,
        expect.any(Map),
        TRACEARR_SERVER_ID,
        expect.objectContaining({ lookup: m.canonicalLookup }),
      );
    });


    it("asks a shared provider identity only once across a run", async () => {
      // Two copies of one film (two libraries) carry the same TMDB id: one
      // request answers both.
      candidates = [
        { id: "item-1", ratingKey: "9001", title: "Film", tmdbId: "603", imdbId: null },
        { id: "item-2", ratingKey: "9002", title: "Film", tmdbId: "603", imdbId: null },
      ];
      m.getHistoryForItem.mockResolvedValue([]);

      await recoverHistoryForNewItems(SERVER_ID);

      const providerCalls = m.getHistoryForItem.mock.calls.filter(
        (c) => !(c[1] as { ratingKey?: string }).ratingKey,
      );
      expect(providerCalls).toHaveLength(1);
      expect(providerCalls[0][1]).toEqual({ tmdbId: "603", imdbId: null });
    });

    it("asks a show's history once for all of its re-added episodes", async () => {
      const episode = (n: number) => ({
        id: `item-${n}`,
        ratingKey: `${9000 + n}`,
        title: `Episode ${n}`,
        type: "SERIES",
        parentTitle: "Show",
        seasonNumber: 1,
        episodeNumber: n,
        tvdbId: "81189",
        tmdbId: "1396",
        imdbId: null,
      });
      candidates = [episode(1), episode(2), episode(3)];
      m.getHistoryForMedia.mockResolvedValue([play("chain-1", TRACEARR_SERVER_ID, EARLIER)]);

      const result = await recoverHistoryForNewItems(SERVER_ID);

      // TVDB first, as the show's identity everywhere else (`computeSeriesKey`).
      expect(m.getHistoryForMedia).toHaveBeenCalledExactlyOnceWith("show:tvdb:81189", expect.anything());
      expect(m.getHistoryForItem).not.toHaveBeenCalled();
      expect(result.checked).toBe(1);
    });

    it("an episode with no show ids still asks by its rating key, and never by provider id", async () => {
      candidates = [
        {
          id: "item-1",
          ratingKey: "9001",
          title: "Pilot",
          type: "SERIES",
          parentTitle: "Show",
          seasonNumber: 1,
          episodeNumber: 1,
          tmdbId: null,
          imdbId: null,
        },
      ];

      await recoverHistoryForNewItems(SERVER_ID);

      expect(m.getHistoryForMedia).not.toHaveBeenCalled();
      expect(m.getHistoryForItem).toHaveBeenCalledExactlyOnceWith(
        TRACEARR_SERVER_ID,
        { ratingKey: "9001" },
        expect.anything(),
      );
    });

    it("asks a movie's canonical history when neither its key nor its ids found the old plays", async () => {
      // Older or imported plays often carry no provider id: `/history?tmdb_id=`
      // cannot see them, Tracearr's history of the canonical item can.
      candidates = [
        { id: "item-1", ratingKey: "9999", title: "Re-added Film", type: "MOVIE", tmdbId: "603", imdbId: null },
      ];
      m.getHistoryForItem.mockResolvedValue([]);
      m.getHistoryForMedia.mockResolvedValue([play("chain-old", TRACEARR_SERVER_ID, EARLIER)]);

      await recoverHistoryForNewItems(SERVER_ID);

      expect(m.getHistoryForMedia).toHaveBeenCalledExactlyOnceWith("movie:tmdb:603", expect.anything());
      expect(m.importTracearrRecords).toHaveBeenCalledExactlyOnceWith(
        SERVER_ID,
        [play("chain-old", TRACEARR_SERVER_ID, EARLIER)],
        JOIN_INDEX,
        expect.any(Map),
        TRACEARR_SERVER_ID,
        expect.objectContaining({ lookup: m.canonicalLookup }),
      );
    });

    it("does not ask the canonical history when the provider id already found the old plays", async () => {
      candidates = [
        { id: "item-1", ratingKey: "9999", title: "Re-added Film", type: "MOVIE", createdAt: ADDED_AT, tmdbId: "603", imdbId: null },
      ];
      m.getHistoryForItem
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([play("chain-old", TRACEARR_SERVER_ID, EARLIER)]);

      await recoverHistoryForNewItems(SERVER_ID);

      expect(m.getHistoryForMedia).not.toHaveBeenCalled();
    });

    it("falls back to the rating-key and provider-id lookups when media lookups are refused", async () => {
      const { TracearrMediaUnavailableError } = await import("@/lib/tracearr/tracearr-client");
      const episode = (n: number) => ({
        id: `item-${n}`,
        ratingKey: `${9000 + n}`,
        title: `Episode ${n}`,
        type: "SERIES",
        parentTitle: "Show",
        seasonNumber: 1,
        episodeNumber: n,
        tvdbId: "81189",
        tmdbId: null,
        imdbId: null,
      });
      candidates = [episode(1), episode(2)];
      m.getHistoryForMedia.mockRejectedValue(new TracearrMediaUnavailableError(403));

      await recoverHistoryForNewItems(SERVER_ID);

      expect(m.getHistoryForMedia).toHaveBeenCalledTimes(1);
      // The second episode is asked by its own key; the first stays a candidate.
      expect(m.getHistoryForItem).toHaveBeenCalledExactlyOnceWith(
        TRACEARR_SERVER_ID,
        { ratingKey: "9002" },
        expect.anything(),
      );
      expect(m.logger.warn.mock.calls.filter((c) => String(c[1]).includes("refused media lookups"))).toHaveLength(1);
    });


    it("does not attempt a provider lookup for an item carrying no ids", async () => {
      // An unfiltered history request would page the server's ENTIRE history
      // for one item.
      candidates = [
        { id: "item-1", ratingKey: "9999", title: "No ids", tmdbId: null, imdbId: null },
      ];
      m.getHistoryForItem.mockResolvedValue([]);

      await recoverHistoryForNewItems(SERVER_ID);

      expect(m.getHistoryForItem).toHaveBeenCalledTimes(1);
    });
  });


  describe("account-name map", () => {
    // The rows this pass writes are the ONE case where a degraded username is
    // permanent. `findCandidates` excludes any item that already has a TRACEARR
    // row from before it was added, the forward pass reaches back only an hour, and
    // `tracearrBackfillComplete` is already true by the time recovery runs — so
    // nothing ever re-delivers these records to correct them. A row stored as
    // "User A" sits beside the rest of the server's history stored as
    // "usernamea", and a `watchedByUser` rule sees one person as two: a
    // protective "watched by X" exception silently stops matching.
    it("imports nothing when the account map cannot be loaded", async () => {
      m.getHistoryForItem.mockResolvedValue([play("chain-1")]);
      m.getServerAccountNames.mockRejectedValue(new Error("tracearr 503"));

      const result = await recoverHistoryForNewItems(SERVER_ID);

      expect(m.importTracearrRecords).not.toHaveBeenCalled();
      expect(result).toEqual({ checked: 0, imported: 0 });
      expect(m.logger.warn).toHaveBeenCalledWith(
        "WatchHistory",
        expect.stringContaining("account-name map"),
        expect.anything(),
      );
    });

    it("treats an empty account map as a failure to load, not as a server with no users", async () => {
      // `getServerAccountNames` returns `new Map()` rather than throwing when
      // the response shape is unexpected or its own page cap cuts the user walk
      // short. Every history record carries a `server_user_id` belonging to
      // some account, so zero of them cannot be right for a server that has
      // plays — and an empty Map is truthy, so a bare falsy check would let the
      // whole recovery through under identity labels.
      m.getHistoryForItem.mockResolvedValue([play("chain-1")]);
      m.getServerAccountNames.mockResolvedValue(new Map());

      const result = await recoverHistoryForNewItems(SERVER_ID);

      expect(m.importTracearrRecords).not.toHaveBeenCalled();
      expect(result).toEqual({ checked: 0, imported: 0 });
    });

    it("passes the loaded map through to the shared importer", async () => {
      const names = new Map([["srv-user-1", "usernamea"]]);
      m.getServerAccountNames.mockResolvedValue(names);
      m.getHistoryForItem.mockResolvedValue([play("chain-1")]);
      m.importTracearrRecords.mockResolvedValue({ inserted: 1, updated: 0, skipped: 0, mediaItemIds: ["item-1"] });

      await recoverHistoryForNewItems(SERVER_ID);

      expect(m.importTracearrRecords).toHaveBeenCalledWith(
        SERVER_ID,
        expect.anything(),
        JOIN_INDEX,
        names,
        TRACEARR_SERVER_ID,
        expect.objectContaining({ lookup: m.canonicalLookup }),
      );
    });
  });

  describe("items Tracearr has already answered for", () => {
    it("are not asked about again, so the cap cannot starve the window", async () => {
      // The newest unplayed items used to stay candidates for their whole seven
      // days, and newest-first ordering handed the same ones to every pass.
      candidates = [candidate(1), candidate(2)];
      m.getHistoryForItem.mockResolvedValue([]);
      await recoverHistoryForNewItems(SERVER_ID);
      expect(candidateQuery().params[3]).toEqual([]);

      m.prisma.$queryRawUnsafe.mockClear();
      await recoverHistoryForNewItems(SERVER_ID);

      const { sql, params } = candidateQuery();
      expect(sql).toContain('NOT (mi."id" = ANY($4::text[]))');
      expect(params[3]).toEqual(["item-1", "item-2"]);
    });

    it("keeps an item whose lookup failed a candidate", async () => {
      candidates = [candidate(1), candidate(2)];
      m.getHistoryForItem
        .mockRejectedValueOnce(new Error("item-specific failure"))
        .mockResolvedValueOnce([]);
      await recoverHistoryForNewItems(SERVER_ID);

      m.prisma.$queryRawUnsafe.mockClear();
      await recoverHistoryForNewItems(SERVER_ID);

      expect(candidateQuery().params[3]).toEqual(["item-2"]);
    });

    it("records an item whose plays were imported", async () => {
      m.getHistoryForItem.mockResolvedValue([play("chain-1")]);
      m.importTracearrRecords.mockResolvedValue({ inserted: 1, updated: 0, skipped: 0, mediaItemIds: ["item-1"] });
      await recoverHistoryForNewItems(SERVER_ID);

      m.prisma.$queryRawUnsafe.mockClear();
      await recoverHistoryForNewItems(SERVER_ID);

      expect(candidateQuery().params[3]).toEqual(["item-1"]);
    });
  });

  describe("a mapping changed mid-pass", () => {
    it("stops instead of failing every remaining item", async () => {
      candidates = [candidate(1), candidate(2), candidate(3)];
      m.getHistoryForItem.mockResolvedValue([play("chain-1")]);
      m.importTracearrRecords.mockRejectedValue(
        new TracearrMappingChangedError(SERVER_ID),
      );

      const result = await recoverHistoryForNewItems(SERVER_ID);

      expect(m.importTracearrRecords).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ checked: 1, imported: 0 });
    });
  });
});
