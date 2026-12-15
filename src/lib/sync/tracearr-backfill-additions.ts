import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { invalidateMediaCaches } from "@/lib/cache/invalidate";
import { reconcileWatchStateFromHistory } from "@/lib/sync/watch-reconcile";
import { buildTracearrJoinIndex, type TracearrJoinIndex } from "@/lib/sync/tracearr-join";
import {
  createCanonicalMediaLookup,
  importTracearrRecords,
  resolveInstanceForServer,
} from "@/lib/sync/sync-tracearr-history";
import {
  TracearrClient,
  TracearrMediaUnavailableError,
  type TracearrHistoryRecord,
} from "@/lib/tracearr/tracearr-client";
import { IntegrationError } from "@/lib/integration-error";
import { isHostLevelFailure } from "@/lib/lifecycle/unreachable-instances";
import { formatMediaItemTitle } from "@/lib/media/display-title";
import { TracearrMappingChangedError } from "@/lib/sync/tracearr-mapping-changed";

/**
 * Recover the watch history of an item that left the library and came back.
 *
 * `WatchHistory.mediaItem` is a required FK with `onDelete: Cascade`, so
 * deleting a `MediaItem` — a full sync's stale purge, the incremental sync's
 * removal path, a manual purge — takes every play of it with it. When the file
 * returns (a re-download, a library moved between servers, a rename that made
 * the sync see a delete plus an add) the sync creates a *fresh* row with
 * `playCount 0` and `lastPlayedAt null` — the two columns `watch-reconcile.ts`
 * maintains and the lifecycle engine reads, so a re-added item reads as
 * **never watched**: exactly the state a "not played in N months" or
 * `playCount = 0` DELETE rule is written to act on.
 *
 * The archive backfill cannot fix this. Once `tracearrBackfillComplete` is set,
 * only the forward pass runs (one hour of overlap), and the plays being
 * recovered here are the ones the backfill walked past while the item they
 * belonged to was absent and its records were skipped as `unresolved`.
 * Tracearr still holds them; this pass asks for them again, per item.
 *
 * **Why this is bounded rather than a sweep.** `/api/v2/public/history` takes
 * `rating_key` as a single value, not a list, so a targeted lookup costs one
 * request per item against an API that rate-limits per key on a rolling
 * 1-minute window. An unbounded pass over a large library would be thousands of
 * requests on every run; the two bounds below prevent that.
 */

/**
 * How recently an item must have been added to be worth a targeted lookup.
 *
 * This is the bound that makes the pass self-limiting **without any new state
 * to keep**. An item that existed while the archive walk ran was already
 * considered by it: if Tracearr had plays for it, they were imported, and if it
 * has none it genuinely has none. Only an item that arrived *after* that walk
 * can be holding recoverable history, and one that arrived long ago has had
 * every run since to be recovered.
 *
 * Without this window the candidate set is "every item with no Tracearr plays",
 * which for a real library is most of it — the untouched back catalogue — and
 * every one of those items would be re-queried on every single run, forever,
 * to learn the same "no plays" answer each time.
 */
export const RECENT_ADDITION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How many items one pass may ask about, and therefore how many requests it may
 * issue: `rating_key` takes one value per request, so this cap IS the request
 * budget. 200 is a large re-add (a re-imported season, a library moved between
 * servers) while staying well inside a slice.
 *
 * Anything above the cap is not lost, only deferred: the candidate query orders
 * newest-first, skips the items an earlier pass already got an answer for (see
 * `answeredItems`), and the pass runs every backfill slice, so the remainder is
 * picked up next time — for as long as it stays inside the window above.
 */
export const DEFAULT_CANDIDATE_LIMIT = 200;

/**
 * Items Tracearr has already ANSWERED for — item id → when.
 *
 * Without it the cap starves the window. An item that was never played gets no
 * Tracearr row, so it stays a candidate for its whole seven days, and the
 * candidate query orders newest-first: once more than the cap's worth of
 * recent items have no plays (the normal state after a purge-and-resync, a
 * restore or a library move — exactly when recovery matters), every pass would
 * ask about the same newest unplayed items again and never reach the re-added
 * ones further down, which then age out of the window still reading as never
 * watched.
 *
 * One answer per item is enough. The plays this pass exists to recover are OLD
 * ones; a play that happens after the item was added is imported by the
 * forward pass like any other. Only an answer is recorded — a lookup that
 * failed leaves the item a candidate. In memory on purpose: a restart merely
 * re-asks, and entries expire with the window, so the map holds at most a
 * week's worth of additions. Pinned to `globalThis` like the other registries
 * a job and the rest of the app may both load.
 */
const answeredItems: Map<string, number> = ((
  globalThis as unknown as { __tracearrRecoveryAnswered?: Map<string, number> }
).__tracearrRecoveryAnswered ??= new Map());

/** Drop answers older than the candidate window, and return the live ids. */
function liveAnsweredIds(now: number): string[] {
  const ids: string[] = [];
  for (const [id, at] of answeredItems) {
    if (now - at > RECENT_ADDITION_WINDOW_MS) answeredItems.delete(id);
    else ids.push(id);
  }
  return ids;
}

/** Test seam: forget every recorded answer. */
export function resetRecoveryAnswers(): void {
  answeredItems.clear();
}

/** A caller cannot opt out of the request budget, only ask for less of it. */
export const MAX_CANDIDATE_LIMIT = 500;

interface RecoverNewItemHistoryOptions {
  /** Candidate cap for this pass; clamped to `MAX_CANDIDATE_LIMIT`. */
  limit?: number;
  /**
   * Cancels the pass between items (and interrupts an in-flight request plus
   * any rate-limit backoff). Stopping early is a normal outcome: every item
   * imported so far is committed, and the candidate query re-derives what is
   * left from the rows themselves, so the next run simply picks up the ones
   * that still have no Tracearr plays.
   */
  signal?: AbortSignal;
  /**
   * A join index the caller already built for this server (the backfill slice
   * that ran just before). Used only when it covers every candidate — each
   * candidate's id is in it under its rating key — since an item added after
   * it was built would otherwise resolve as `unresolved` and be recorded as
   * answered with its plays never imported. Otherwise the pass builds its own.
   */
  joinIndex?: TracearrJoinIndex;
}

interface RecoverNewItemHistoryResult {
  /** Items actually asked about — i.e. requests issued. */
  checked: number;
  /** `WatchHistory` rows written (inserted or merged) across those items. */
  imported: number;
}

/** One candidate: a recently added item with no Tracearr play from before it was added. */
interface CandidateItem {
  id: string;
  ratingKey: string;
  /** When the media server added it — see `addedTimeOf`. */
  addedAt: Date | null;
  /** When this row was created: what the candidate window measures. */
  createdAt: Date;
  tmdbId: string | null;
  imdbId: string | null;
  /** Read only to name an episode's show to Tracearr (`canonicalRefFor`). */
  tvdbId: string | null;
  // What names it in a log line: an episode by its show and SxxExx.
  title: string;
  type: string;
  parentTitle: string | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
}

export async function recoverHistoryForNewItems(
  serverId: string,
  options: RecoverNewItemHistoryOptions = {},
): Promise<RecoverNewItemHistoryResult> {
  const { limit = DEFAULT_CANDIDATE_LIMIT, signal, joinIndex: givenIndex } = options;
  const empty: RecoverNewItemHistoryResult = { checked: 0, imported: 0 };

  const server = await prisma.mediaServer.findFirst({
    where: { id: serverId },
    select: {
      id: true,
      name: true,
      enabled: true,
      tracearrServerId: true,
      userId: true,
    },
  });

  if (!server || !server.enabled) return empty;
  const tracearrServerId = server.tracearrServerId;
  if (!tracearrServerId) return empty;

  // The candidate query comes FIRST, before instance resolution and before the
  // join index, because the steady state is zero candidates — nothing has been
  // re-added — and that state must cost one indexed query and nothing else.
  const candidates = await findCandidates(serverId, limit);
  if (candidates.length === 0) return empty;

  const instance = await resolveInstanceForServer(
    server.userId,
    tracearrServerId,
    server.name,
  );
  if (!instance) return empty;

  const client = new TracearrClient(instance.url, instance.apiKey);

  // The same index the archive walk builds, and used for the same reason: the
  // records that come back are resolved to a `MediaItem` through the shared
  // resolver rather than attributed to the candidate we asked about. A play may
  // only ever land on a row the resolver is willing to name — a rating key that
  // collides with a second row resolves to `ambiguous` and is dropped, which is
  // the safe direction, because `playCount`/`lastPlayedAt` are monotonic and a
  // play attributed to the wrong item can never be walked back.
  const joinIndex =
    givenIndex && givenIndex.serverId === serverId && indexCovers(givenIndex, candidates)
      ? givenIndex
      : await buildTracearrJoinIndex(serverId);

  // The recovered rows must use the same username vocabulary as every other
  // row on this server, or a re-added item's plays would be attributed to a
  // different "person" than the item's earlier plays were.
  //
  // This pass REFUSES to run without the map, exactly as the archive walk and
  // the forward pass do, and for the same reason: the rows it writes are old
  // plays that nothing will ever re-deliver. `findCandidates` excludes any item
  // that already has a TRACEARR row from before it was added, the forward pass
  // reaches back only `OVERLAP_MS`, and `tracearrBackfillComplete` is already
  // true by the time this runs — so a row written under a Tracearr identity
  // label ("User A") sits permanently beside rows written under the media
  // server's account name ("usernamea"), and a `watchedByUser` rule sees one
  // person as two.
  //
  // An empty map is treated as a failure to load for the same reason it is in
  // the archive walk — `getServerAccountNames` returns one rather than throwing
  // on an unexpected response shape or a cut-short user walk.
  let accountNames: Map<string, string>;
  try {
    accountNames = await client.getServerAccountNames(tracearrServerId, { signal });
  } catch (error) {
    logger.warn(
      "WatchHistory",
      `Skipping Tracearr play recovery for newly added items on "${server.name}" — ` +
        `the account-name map could not be loaded, and these rows are never ` +
        `re-delivered, so importing them now would permanently attribute them to ` +
        `a different username than the rest of the server's history.`,
      { error: String(error) },
    );
    return empty;
  }
  if (accountNames.size === 0) {
    logger.warn(
      "WatchHistory",
      `Skipping Tracearr play recovery for newly added items on "${server.name}" — ` +
        `the account-name map came back empty, which cannot be right for a server ` +
        `that has plays; importing without it would permanently store them under ` +
        `Tracearr's identity names.`,
    );
    return empty;
  }

  let checked = 0;
  let imported = 0;
  /** Items a recovered play landed on — the only ones the reconcile visits. */
  const recoveredItemIds = new Set<string>();
  let withoutPlays = 0;
  let failed = 0;
  let skipped = 0;
  let recoveredByProviderId = 0;
  /** Provider identities already asked about this run — see the fallback below. */
  const queriedProviders = new Set<string>();
  /**
   * Canonical refs already asked about this run → whether the answer arrived.
   * A show's history holds every episode's plays, so one answer covers every
   * re-added episode of it; the rest of those candidates cost no request.
   */
  const queriedRefs = new Map<string, boolean>();
  /** False once Tracearr refuses media lookups (401/403) for this key. */
  let mediaLookupsAllowed = true;
  let recoveredByCanonicalMedia = 0;
  // The same cached, pooled lookup the archive walk uses, so a play filed
  // under a rating key the server no longer has resolves to the item's
  // current key with the walk's corroboration.
  const canonicalMedia = createCanonicalMediaLookup(client, instance.id, server.name);

  for (const candidate of candidates) {
    if (signal?.aborted) break;
    checked++;

    try {
      const addedAt = addedTimeOf(candidate);
      const ref = mediaLookupsAllowed ? canonicalRefFor(candidate) : null;

      // An episode: ask once per SHOW, by its canonical ref. Tracearr returns
      // every episode's plays wherever they were filed (an episode's provider
      // ids are not stored here, and an old play's rating key is gone), and
      // each record names its own episode for the resolver. Episodes of a show
      // already answered this run need no request of their own.
      if (candidate.type === "SERIES" && ref) {
        const answered = queriedRefs.get(ref);
        if (answered !== undefined) {
          checked--;
          if (answered) answeredItems.set(candidate.id, Date.now());
          continue;
        }
        queriedRefs.set(ref, false);
        const showRecords = await client.getHistoryForMedia(ref, { signal });
        const own = showRecords.filter((record) => record.server_id === tracearrServerId);
        if (own.length > 0) {
          const written = await importTracearrRecords(
            serverId,
            own,
            joinIndex,
            accountNames,
            tracearrServerId,
            { lookup: canonicalMedia, signal },
          );
          imported += written.inserted + written.updated;
          recoveredByCanonicalMedia += written.viaCanonicalMedia;
          for (const id of written.mediaItemIds) recoveredItemIds.add(id);
          skipped += written.skipped;
        } else {
          withoutPlays++;
        }
        queriedRefs.set(ref, true);
        answeredItems.set(candidate.id, Date.now());
        continue;
      }

      let records = await client.getHistoryForItem(
        tracearrServerId,
        { ratingKey: candidate.ratingKey },
        { signal },
      );

      // No play of this server's from before the item was added under the
      // rating key. That is the NORMAL answer for the case this pass exists to
      // serve: Plex mints a new rating key when an item is removed and added
      // back, so a re-added item's old plays live under a key that no longer
      // exists anywhere. The provider id is the identity that survives, and the
      // API filters on it.
      //
      // "From before it was added", not "any": a re-added film is often played
      // again before this pass reaches it, and the forward pass has then
      // already imported that new play under the new key — whose plays are
      // all newer than the re-add (`addedTimeOf`). Asking the key alone would
      // find that play and stop, and the earlier plays (and earlier watchers)
      // would stay lost.
      //
      // Only TMDB and IMDB, and never for an episode — the same rule as the
      // resolver's own fallback (`resolveMediaItemId`), which these records go
      // through: an episode row stores SERIES-level ids while Tracearr files
      // plays under EPISODE-level ones, so asking by the show's id can only
      // return plays of whatever else happens to carry that number, and the
      // two catalogues disagree about a film's TVDB id. Deduped per run so two
      // copies of one film cost one request.
      if (!holdsPlayBefore(records, tracearrServerId, addedAt)) {
        const providerKey = providerIdentityKey(candidate);
        if (providerKey && !queriedProviders.has(providerKey)) {
          queriedProviders.add(providerKey);
          const byProvider = await client.getHistoryForItem(
            tracearrServerId,
            { tmdbId: candidate.tmdbId, imdbId: candidate.imdbId },
            { signal },
          );
          if (holdsPlayBefore(byProvider, tracearrServerId, addedAt)) recoveredByProviderId++;
          // Both answers: the provider lookup returns the new key's plays too,
          // and the shared importer de-duplicates a chain within one call.
          records = [...records, ...byProvider];
        }
      }

      // Still nothing from before the add: the old plays may carry no provider
      // id at all (older or imported records). Tracearr's history of the
      // canonical item holds them whatever they were filed under.
      if (ref && !queriedRefs.has(ref) && !holdsPlayBefore(records, tracearrServerId, addedAt)) {
        queriedRefs.set(ref, true);
        records = [...records, ...(await client.getHistoryForMedia(ref, { signal }))];
      }

      // One Tracearr instance aggregates many media servers, and a rating key
      // is only unique within one of them — a record from another server would
      // attach a stranger's play to this server's item.
      const own = records.filter((record) => record.server_id === tracearrServerId);
      if (own.length === 0) {
        // The overwhelmingly common answer, and not a failure: most newly added
        // items have simply never been played.
        withoutPlays++;
        answeredItems.set(candidate.id, Date.now());
        continue;
      }

      // A recovered play can be newer than every stored one (a re-added film
      // watched again since the last forward pass). The importer then records
      // the forward watermark first, so the next forward pass still reads the
      // plays between the two — see `holdForwardWatermark`.
      const written = await importTracearrRecords(
        serverId,
        own,
        joinIndex,
        accountNames,
        tracearrServerId,
        mediaLookupsAllowed ? { lookup: canonicalMedia, signal } : undefined,
      );
      imported += written.inserted + written.updated;
      recoveredByCanonicalMedia += written.viaCanonicalMedia;
      for (const id of written.mediaItemIds) recoveredItemIds.add(id);
      skipped += written.skipped;
      answeredItems.set(candidate.id, Date.now());
    } catch (error) {
      // One item's lookup failing must not cost the rest of the pass. It can be
      // transient (a 429 that outlasted the retry budget, a timeout) or
      // permanent for this item (the row was deleted between the candidate
      // query and the write, so the required media FK rejects it) — either way
      // the item is still a candidate on the next run, because the query that
      // found it derives candidacy from the rows, not from a cursor.
      // Cancelled: not this item's failure, and not the host's either.
      if (signal?.aborted) break;
      // The key may not read media: say so once, finish the pass the old way
      // (rating key and provider ids), and leave this item a candidate.
      if (error instanceof TracearrMediaUnavailableError) {
        mediaLookupsAllowed = false;
        logger.warn(
          "WatchHistory",
          `Tracearr refused media lookups for "${server.name}" (HTTP ${error.status}) — ` +
            `re-added items are recovered by rating key and provider id only; check the API key's access`,
        );
        continue;
      }
      // The server was re-pointed or unlinked mid-pass: nothing more of this
      // source may be written, and every remaining item would fail the same way.
      if (error instanceof TracearrMappingChangedError) {
        logger.info(
          "WatchHistory",
          `Stopping Tracearr play recovery on "${server.name}" — its watch-history ` +
            `source changed while the pass ran`,
        );
        break;
      }
      failed++;
      // A failure of the HOST, not the item, will fail every remaining
      // candidate the same way, and each of those would pay the client's whole
      // retry budget (four 20s timeouts plus backoff) on the serial MAIN_QUEUE.
      // Stop; the next run re-derives the same candidates from the rows. Host
      // level is the shared `isHostLevelFailure` (refused connection, or a
      // read unanswered / 502-504 after its retries) plus a 429 that outlasted
      // the client's own retry — an item-specific 500 is not one of them.
      if (isHostLevelFailure(error) || (error instanceof IntegrationError && error.status === 429)) {
        logger.warn(
          "WatchHistory",
          `Stopping Tracearr play recovery on "${server.name}" after ${checked} of ` +
            `${candidates.length} candidate(s) — Tracearr is not answering; the rest are retried next run`,
          { error: String(error) },
        );
        break;
      }
      logger.warn(
        "WatchHistory",
        `Could not recover Tracearr history for "${formatMediaItemTitle(candidate)}" on ` +
          `"${server.name}" — continuing with the remaining candidates`,
        { error: String(error) },
      );
    }
  }

  if (imported > 0) {
    // The whole point of the pass: `playCount`/`lastPlayedAt` are what the
    // lifecycle rules read, and until the reconcile runs the recovered item
    // still looks never watched. Non-fatal, exactly like the importer's own
    // tail — the history rows are committed, so a failure here is corrected by
    // the next run rather than worth failing the pass over.
    try {
      await reconcileWatchStateFromHistory(serverId, { mediaItemIds: [...recoveredItemIds] });
    } catch (error) {
      logger.warn(
        "WatchHistory",
        `Failed to reconcile play state after recovering Tracearr history for ` +
          `"${server.name}"`,
        { error: String(error) },
      );
    }

    invalidateMediaCaches();
  }

  logger.info(
    "WatchHistory",
    `Tracearr recovery for recently added items on "${server.name}": checked ` +
      `${checked} of ${candidates.length} candidate(s), imported ${imported} play(s) — ` +
      `${withoutPlays} with no plays, ${skipped} unjoinable, ${failed} failed, ` +
      // Worth its own figure: it is the count of items whose rating key had
      // changed, which is the re-add case this pass exists for. Zero here on a
      // Plex server with re-added media means the fallback is not firing.
      `${recoveredByProviderId} recovered by provider id, ` +
      `${recoveredByCanonicalMedia} play(s) matched through Tracearr's media id`,
  );

  return { checked, imported };
}

/**
 * Recently added items on this server that hold no Tracearr play from before
 * they were added.
 *
 * A play from BEFORE the item was added can only have come from the archive
 * walk or an earlier recovery, so the item's history was found. A play from
 * after is not evidence of that: a re-added item played again before this pass
 * reaches it holds exactly that newer play, imported by the forward pass, while
 * its earlier plays are still missing. Such an item stays a candidate until
 * Tracearr has been asked about it — see `answeredItems`, which excludes the
 * ones it has answered for.
 *
 * "Added" is the media server's add time, not the row's (`addedTimeOf`). The
 * window, though, stays on the row's `createdAt`: it bounds the items that
 * arrived in Librariarr after the archive walk had passed them, which is when
 * the row appeared, whenever the server added the file.
 *
 * `NOT EXISTS` rather than a join so an item with many plays is not multiplied,
 * and scoped to `source = 'TRACEARR'` on purpose: a leftover NATIVE row is not
 * evidence that the Tracearr import has seen this item (the importer deletes
 * that stratum once it writes, and a server's history is single-source by
 * construction), so an item carrying only native rows is still worth asking
 * about.
 */
async function findCandidates(
  serverId: string,
  limit: number,
): Promise<CandidateItem[]> {
  const now = Date.now();
  const addedAfter = new Date(now - RECENT_ADDITION_WINDOW_MS);
  const cap = Math.max(1, Math.min(Math.floor(limit), MAX_CANDIDATE_LIMIT));
  const answered = liveAnsweredIds(now);

  return prisma.$queryRawUnsafe<CandidateItem[]>(
    `SELECT mi."id", mi."ratingKey", mi."addedAt", mi."createdAt", mi."title", mi."type"::text AS "type",
            mi."parentTitle", mi."seasonNumber", mi."episodeNumber",
            MAX(CASE WHEN UPPER(e."source") = 'TMDB' THEN e."externalId" END) AS "tmdbId",
            MAX(CASE WHEN UPPER(e."source") = 'IMDB' THEN e."externalId" END) AS "imdbId",
            MAX(CASE WHEN UPPER(e."source") = 'TVDB' THEN e."externalId" END) AS "tvdbId"
       FROM "MediaItem" mi
       JOIN "Library" l ON mi."libraryId" = l."id"
       LEFT JOIN "MediaItemExternalId" e ON e."mediaItemId" = mi."id"
      WHERE l."mediaServerId" = $1
        AND mi."createdAt" > $2
        AND NOT EXISTS (
              SELECT 1
                FROM "WatchHistory" wh
               WHERE wh."mediaItemId" = mi."id"
                 AND wh."source" = 'TRACEARR'
                 AND wh."watchedAt" < COALESCE(mi."addedAt", mi."createdAt")
            )
        AND NOT (mi."id" = ANY($4::text[]))
      -- Newest first: when there are more candidates than the cap allows, the
      -- most recent arrivals are the ones a user is waiting on, and the rest
      -- stay candidates for the next run.
      GROUP BY mi."id"
      ORDER BY mi."createdAt" DESC
      LIMIT $3`,
    serverId,
    addedAfter,
    cap,
    answered,
  );
}

/**
 * When the item was added, in ms — what "a play from before it was added" is
 * measured against: the media server's add time (`MediaItem.addedAt`), or the
 * row's `createdAt` when the server reported none.
 *
 * Not the row's own time first. A re-added film played before Librariarr
 * synced it holds a new play OLDER than its row: measured against `createdAt`,
 * that play would read as history from before the add, so the item would be no
 * candidate and its earlier plays would never be asked for. Between the
 * server's add and the row's creation every play is new. `findCandidates`
 * measures the same way (`COALESCE("addedAt", "createdAt")`).
 */
function addedTimeOf(candidate: CandidateItem): number {
  return new Date(candidate.addedAt ?? candidate.createdAt).getTime();
}

/** Whether every candidate is in the index, under its own rating key. */
function indexCovers(index: TracearrJoinIndex, candidates: CandidateItem[]): boolean {
  return candidates.every((candidate) =>
    index.byRatingKey.get(candidate.ratingKey)?.some((row) => row.id === candidate.id) ?? false,
  );
}

/**
 * Whether `records` hold a play on this Tracearr server that started before
 * `addedAt` — one of the plays the re-added item lost. A record of another
 * server, or with no readable start, is not one.
 */
function holdsPlayBefore(
  records: TracearrHistoryRecord[],
  tracearrServerId: string,
  addedAt: number,
): boolean {
  return records.some((record) => {
    if (record.server_id !== tracearrServerId || !record.started_at) return false;
    const startedAt = new Date(record.started_at).getTime();
    return Number.isFinite(startedAt) && startedAt < addedAt;
  });
}

/**
 * The identity a provider-id lookup would use for this candidate, or null when
 * there is none it may use. TMDB → IMDB, matching the order
 * `getHistoryForItem` picks from the filter it is given; never an episode (see
 * the call site). Doubles as the per-run dedup key.
 */
function providerIdentityKey(candidate: CandidateItem): string | null {
  if (candidate.type === "SERIES") return null;
  if (candidate.tmdbId) return `tmdb:${candidate.tmdbId}`;
  if (candidate.imdbId) return `imdb:${candidate.imdbId}`;
  return null;
}

/**
 * The Tracearr provider ref naming this candidate's canonical item, or null.
 * A movie by its TMDB → IMDB id; an episode by its SHOW (`show:tvdb|tmdb|imdb`
 * — every episode row stores the series-level ids, so its own episode ref
 * cannot be built); a track never (Tracearr has no music refs).
 */
function canonicalRefFor(candidate: CandidateItem): string | null {
  const clean = (value: string | null) => value?.trim() || null;
  if (candidate.type === "MOVIE") {
    const tmdb = clean(candidate.tmdbId);
    if (tmdb) return `movie:tmdb:${tmdb}`;
    const imdb = clean(candidate.imdbId);
    return imdb ? `movie:imdb:${imdb}` : null;
  }
  if (candidate.type === "SERIES") {
    const tvdb = clean(candidate.tvdbId);
    if (tvdb) return `show:tvdb:${tvdb}`;
    const tmdb = clean(candidate.tmdbId);
    if (tmdb) return `show:tmdb:${tmdb}`;
    const imdb = clean(candidate.imdbId);
    return imdb ? `show:imdb:${imdb}` : null;
  }
  return null;
}
