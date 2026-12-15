import { prisma } from "@/lib/db";
import type { LibraryType } from "@/generated/prisma/client";
import type {
  TracearrHistoryRecord,
  TracearrMediaResource,
  TracearrMediaType,
} from "@/lib/tracearr/tracearr-client";

/**
 * Resolving a Tracearr `HistoryRecord` to one of **our** `MediaItem` rows.
 *
 * A `WatchHistory` row is not display-only: `watch-reconcile.ts` rolls it up
 * into `MediaItem.playCount` / `lastPlayedAt`, the columns
 * `seriesLastPlayedAt`, `watchedEpisodeCount` and `watchedEpisodePercentage`
 * derive from — the fields destructive lifecycle rules are written against.
 * Those writes are monotonic `GREATEST`, so a play attributed to the wrong
 * item can never be walked back by a later sync.
 *
 * The resolver is therefore deliberately biased: **a dropped play is strictly
 * better than a wrong one.** Every ambiguity resolves to a skip, never to a
 * best guess.
 *
 * Two-step resolution, in this order:
 *
 *  1. `rating_key` → `MediaItem.ratingKey`, scoped to this media server. That
 *     column IS the server's own primary identity for the item and is exactly
 *     what the sync stored for it. A single hit is still corroborated: its
 *     type, then `contradictsIdentity`. Zero hits fall through to (2); more
 *     than one hit is a skip (a rating key is unique per library, not per
 *     server, so rows of two libraries can collide and there is no way to
 *     pick).
 *
 *  2. Provider-id fallback — `tmdb_id` → `imdb_id`, for movies and tracks
 *     only. This is what rescues a record whose `rating_key` is null (the
 *     server never gave Tracearr one) or stale (the item was re-added and got
 *     a new key). Never TVDB and never an episode; `resolveMediaItemId` says
 *     why at each check. A hit is corroborated with `contradictsIdentity`,
 *     exactly like a rating-key hit.
 *
 * The index is built once per sync with two queries. A first import can be tens
 * of thousands of records, so a per-record query is not an option.
 */

/** Why a record could not be turned into a `MediaItem.id`. */
export type TracearrJoinSkipReason =
  /** No candidate matched — the item isn't in this server's library (yet). */
  | "unresolved"
  /** Several candidates matched and none could be preferred. */
  | "ambiguous"
  /** `live`/`photo`/`trailer`/`unknown` — not a library item at all. */
  | "unsupported-type";

type TracearrJoinResult =
  | { mediaItemId: string }
  | { skipped: TracearrJoinSkipReason };

/** The only record fields resolution needs, typed off the client so it can't drift. */
export type TracearrJoinRecord = Pick<
  TracearrHistoryRecord,
  | "media_type"
  | "rating_key"
  | "grandparent_rating_key"
  | "season_number"
  | "episode_number"
  | "tvdb_id"
  | "tmdb_id"
  | "imdb_id"
> & {
  /** Tracearr's canonical media ids — read only by the canonical-media fallback. */
  media_id?: string | null;
  show_media_id?: string | null;
};

/** A candidate row, carrying just enough to apply the narrowing constraints. */
interface JoinCandidate {
  id: string;
  type: LibraryType;
  seasonNumber: number | null;
  episodeNumber: number | null;
  /**
   * `"<SOURCE>:<id>"` keys this item carries, used to detect a rating key that
   * now points somewhere else — see the contradiction check in
   * `resolveMediaItemId`. SERIES-level for an episode, which is why the check
   * that reads them excludes episodes entirely.
   */
  providerIds: Set<string>;
  /** The show's rating key on this server — an episode's same-granularity id. */
  grandparentRatingKey: string | null;
}

export interface TracearrJoinIndex {
  serverId: string;
  /** `ratingKey` → candidates (an array: collisions must be detectable). */
  byRatingKey: Map<string, JoinCandidate[]>;
  /** `"<SOURCE>:<externalId>"` → candidates sharing that provider id. */
  byExternalId: Map<string, JoinCandidate[]>;
  /** For the importer's summary line. */
  itemCount: number;
  externalIdCount: number;
}

/**
 * Tracearr's `media_type` → our `LibraryType`. `live`, `photo`, `trailer` and
 * `unknown` map to nothing on purpose: none of them is a library item, so there
 * is no correct `MediaItem` for such a play. They are refused **before** the
 * `rating_key` lookup rather than after, because a live-TV or trailer session
 * carries a rating key from a different namespace than the library — an exact
 * numeric hit there would be a collision, not a match. `unknown` is refused for
 * the same reason in reverse: with no declared type we cannot verify that the
 * row we found is the right *kind* of thing.
 */
const MEDIA_TYPE_TO_LIBRARY_TYPE: Record<TracearrMediaType, LibraryType | null> =
  {
    movie: "MOVIE",
    episode: "SERIES",
    track: "MUSIC",
    live: null,
    photo: null,
    trailer: null,
    unknown: null,
  };

/** Provider precedence — identical to `computeSeriesKey`'s TVDB → TMDB → title. */
const PROVIDER_SOURCES = ["TVDB", "TMDB", "IMDB"] as const;
type ProviderSource = (typeof PROVIDER_SOURCES)[number];

/**
 * `MediaItemExternalId.source` is stored as "TVDB"/"TMDB"/"IMDB", but nothing
 * enforces that casing, so the source is matched case-insensitively — the same
 * thing `series-key.ts` does with `UPPER(e."source")`. The id *value* is only
 * trimmed, matching `findExternalId` there; a case difference in an IMDB id
 * degrades to `unresolved`, which is the safe direction.
 */
function externalIdKey(source: ProviderSource, value: string): string {
  return `${source}:${value.trim()}`;
}

/** Load every candidate row for one media server, plus its provider ids. */
export async function buildTracearrJoinIndex(
  serverId: string,
): Promise<TracearrJoinIndex> {
  const items = await prisma.$queryRawUnsafe<
    Array<{
      id: string;
      ratingKey: string;
      type: LibraryType;
      seasonNumber: number | null;
      episodeNumber: number | null;
      grandparentRatingKey: string | null;
    }>
  >(
    `SELECT mi."id", mi."ratingKey", mi."type", mi."seasonNumber", mi."episodeNumber",
            mi."grandparentRatingKey"
       FROM "MediaItem" mi
       JOIN "Library" l ON mi."libraryId" = l."id"
      WHERE l."mediaServerId" = $1`,
    serverId,
  );

  const byId = new Map<string, JoinCandidate>();
  const byRatingKey = new Map<string, JoinCandidate[]>();

  for (const row of items) {
    const candidate: JoinCandidate = {
      id: row.id,
      type: row.type,
      seasonNumber: row.seasonNumber,
      episodeNumber: row.episodeNumber,
      providerIds: new Set(),
      grandparentRatingKey: row.grandparentRatingKey,
    };
    byId.set(row.id, candidate);

    const existing = byRatingKey.get(row.ratingKey);
    if (existing) existing.push(candidate);
    else byRatingKey.set(row.ratingKey, [candidate]);
  }

  // Scoped to the same server (and to the three sources resolution uses) so the
  // index stays proportional to one server's library rather than the whole DB.
  //
  // Episodes are left out: nothing reads their provider ids. An episode record
  // is corroborated on the show's rating key and never takes the provider-id
  // fallback, and a movie/track record's candidates are narrowed to its own
  // type before anything is read off them (`narrowCandidates`, and a rating-key
  // hit of the wrong type is refused before `contradictsIdentity`). On a TV
  // library those rows — three series-level ids copied onto every episode —
  // would be most of what this query loads.
  const externalIds = await prisma.$queryRawUnsafe<
    Array<{ mediaItemId: string; source: string; externalId: string }>
  >(
    `SELECT e."mediaItemId", UPPER(e."source") AS "source", e."externalId"
       FROM "MediaItemExternalId" e
       JOIN "MediaItem" mi ON mi."id" = e."mediaItemId"
       JOIN "Library" l ON mi."libraryId" = l."id"
      WHERE l."mediaServerId" = $1
        AND mi."type" <> 'SERIES'::"LibraryType"
        AND UPPER(e."source") IN ('TVDB','TMDB','IMDB')`,
    serverId,
  );

  const byExternalId = new Map<string, JoinCandidate[]>();
  for (const row of externalIds) {
    const candidate = byId.get(row.mediaItemId);
    if (!candidate) continue;
    const value = row.externalId?.trim();
    if (!value) continue;

    // The query already normalizes with UPPER(), but normalize here too so the
    // index cannot depend on that — `findExternalId` in `series-key.ts` does
    // exactly the same belt-and-braces `toUpperCase()`.
    const key = externalIdKey(
      row.source.toUpperCase() as ProviderSource,
      value,
    );
    candidate.providerIds.add(key);

    const existing = byExternalId.get(key);
    if (existing) existing.push(candidate);
    else byExternalId.set(key, [candidate]);
  }

  return {
    serverId,
    byRatingKey,
    byExternalId,
    itemCount: items.length,
    externalIdCount: externalIds.length,
  };
}

/** The record's provider ids, in precedence order, skipping the absent ones. */
function providerIdsFor(
  record: TracearrJoinRecord,
): Array<{ source: ProviderSource; value: string }> {
  const raw: Record<ProviderSource, string | number | null> = {
    TVDB: record.tvdb_id,
    TMDB: record.tmdb_id,
    IMDB: record.imdb_id,
  };

  const ids: Array<{ source: ProviderSource; value: string }> = [];
  for (const source of PROVIDER_SOURCES) {
    const value = raw[source];
    if (value == null) continue;
    const text = String(value).trim();
    if (text) ids.push({ source, value: text });
  }
  return ids;
}

/**
 * Narrow a provider-id candidate list to the rows of the record's own type. A
 * TMDB movie id and a TMDB TV id share one numeric space, so the type is what
 * keeps a movie play off a show that happens to carry the same number.
 */
function narrowCandidates(
  candidates: JoinCandidate[],
  expectedType: LibraryType,
): JoinCandidate[] {
  return candidates.filter((c) => c.type === expectedType);
}

/**
 * Whether a candidate actively DISAGREES with the record about what it is.
 *
 * Only a same-source, same-granularity mismatch counts. Silence on either side
 * tells us nothing and is accepted — refusing on absence would drop most
 * legitimate plays, since neither library metadata nor Tracearr's records carry
 * ids universally.
 *
 * **Episodes are corroborated on the show's rating key, never on provider ids**,
 * because the two sides mean different things by them. Tracearr sends the
 * EPISODE's tvdb/tmdb/imdb (a different value per episode), while Librariarr
 * deliberately stores the SERIES-level ids on every episode row — see "Series
 * identity". Comparing them finds a mismatch for every episode of every show
 * whose records carry ids at all, which is most of them.
 * `grandparent_rating_key` is the same server's id for the same show, so it is
 * comparable and it is what a reused episode key would fail.
 *
 * Season and episode numbers are deliberately NOT compared: the rating key
 * already identifies the exact episode, and Tracearr and the server can
 * legitimately disagree about numbering (absolute vs aired ordering).
 */
function contradictsIdentity(
  candidate: JoinCandidate,
  record: TracearrJoinRecord,
): boolean {
  if (record.media_type === "episode") {
    const recordShow = record.grandparent_rating_key?.trim();
    if (!recordShow || !candidate.grandparentRatingKey) return false;
    return candidate.grandparentRatingKey !== recordShow;
  }

  if (candidate.providerIds.size === 0) return false;
  for (const { source, value } of providerIdsFor(record)) {
    // TVDB is excluded: the two sides populate it from different namespaces
    // even for a film, so a mismatch there is not evidence of anything (the
    // same movie can carry one TVDB id in the library and another in
    // Tracearr, from two catalogues that disagree about its TVDB identity).
    // TMDB and IMDB are single-namespace and mean the same thing to both, so
    // they are the only two worth contradicting on.
    if (source === "TVDB") continue;
    const key = externalIdKey(source, value);
    if (candidate.providerIds.has(key)) continue;
    // Same source, different value — the item this key now points at is not the
    // one the play was recorded against.
    const prefix = `${source}:`;
    for (const held of candidate.providerIds) {
      if (held.startsWith(prefix)) return true;
    }
  }
  return false;
}

/**
 * Resolve one record against a prebuilt index. Never returns a "best guess" —
 * see the file header for why.
 */
export function resolveMediaItemId(
  index: TracearrJoinIndex,
  record: TracearrJoinRecord,
): TracearrJoinResult {
  const expectedType = MEDIA_TYPE_TO_LIBRARY_TYPE[record.media_type];
  if (!expectedType) return { skipped: "unsupported-type" };

  // 1. The server's own id for the item.
  const ratingKey = record.rating_key?.trim();
  if (ratingKey) {
    const hits = index.byRatingKey.get(ratingKey);
    if (hits && hits.length > 1) return { skipped: "ambiguous" };
    if (hits && hits.length === 1) {
      const hit = hits[0];
      // A rating key is the server's own id for an item, but it is NOT stable
      // across a delete: Plex reuses them (they are rowids), so a key that
      // identified a deleted film can later identify a different one. An
      // un-corroborated hit then files the old item's plays against the new
      // item — under REAL usernames, which is the dangerous direction: play
      // state is monotonic so inflating it only disarms rules, but a wrong
      // `serverUsername` ARMS a positive `watchedByUser` DELETE. And nothing
      // revisits an upserted row, so it is permanent.
      //
      // Two cheap corroborations, both of which a genuine hit passes:
      //  - the item must be the type the record says it is;
      //  - where BOTH sides carry a provider id from the same source, they must
      //    agree. Silence on either side proves nothing and is accepted, so
      //    this only rejects an actual contradiction.
      if (hit.type !== expectedType) return { skipped: "ambiguous" };
      if (contradictsIdentity(hit, record)) return { skipped: "ambiguous" };
      return { mediaItemId: hit.id };
    }
    // Zero hits: fall through. A null/stale rating key is the normal reason a
    // real play needs the provider fallback.
  }

  // 2. Provider ids — movies and tracks only.
  //
  // Never for an episode. Tracearr sends the EPISODE's tvdb/tmdb/imdb ids while
  // every episode row here carries the SERIES-level ids (see
  // `contradictsIdentity`), so the two can only meet when an episode's id is
  // numerically equal to some show's id. Such a hit is always a different
  // show, and season/episode narrowing then picks one of its episodes — a play
  // filed against the wrong item, permanently. An episode without a usable
  // rating key is dropped instead.
  if (record.media_type === "episode") return { skipped: "unresolved" };

  for (const { source, value } of providerIdsFor(record)) {
    // TVDB is not an identity for a film: the library and Tracearr populate it
    // from catalogues that disagree (see `contradictsIdentity`), so a TVDB hit
    // can name a different movie. Only TMDB and IMDB identify a non-episode.
    if (source === "TVDB") continue;

    const candidates = index.byExternalId.get(externalIdKey(source, value));
    if (!candidates || candidates.length === 0) continue;

    const narrowed = narrowCandidates(candidates, expectedType);
    if (narrowed.length > 1) {
      // Two rows on one server sharing a provider id. A lower-precedence
      // provider would match the same pair, so there is nothing left to try.
      return { skipped: "ambiguous" };
    }
    if (narrowed.length === 1) {
      // Corroborated exactly like a rating-key hit: a row whose other provider
      // id disagrees with the record's is a different work that happens to
      // share this one.
      if (contradictsIdentity(narrowed[0], record)) {
        return { skipped: "ambiguous" };
      }
      return { mediaItemId: narrowed[0].id };
    }
    // Narrowed to nothing (the id belongs to a different media type): try the
    // next provider.
  }

  return { skipped: "unresolved" };
}

/**
 * Whether a record `resolveMediaItemId` left unresolved is worth asking
 * Tracearr about by its canonical `media_id` (`resolveByCanonicalMedia`).
 */
export function canResolveByCanonicalMedia(record: TracearrJoinRecord): boolean {
  return Boolean(record.media_id?.trim()) && MEDIA_TYPE_TO_LIBRARY_TYPE[record.media_type] != null;
}

/**
 * Second chance for a record `resolveMediaItemId` left `unresolved`, through
 * the canonical media item Tracearr filed the play under (`media_id` →
 * `GET /media/{id}`).
 *
 * A play keeps the `rating_key` it was recorded under. When the server has
 * since given the item a new key (deleted and re-added, re-matched, moved
 * between libraries) that key finds nothing here, and a record without a TMDB
 * or IMDB id of its own (older plays, episodes) had no other way in — so the
 * play was dropped although the item is in the library. Tracearr follows the
 * item across that change: its availability lists this server's CURRENT key.
 *
 * Held to the same bar as the rating-key path — a dropped play beats a wrong
 * one:
 *  - the resource must be the record's own media type;
 *  - only this server's live copies count (a tombstone's key may since name
 *    something else), and they must resolve to exactly one row of that type;
 *  - a movie or track row must not contradict the resource's TMDB/IMDB ids;
 *  - an episode row must sit under a live copy of the episode's SHOW on this
 *    server (`options.show`, its show's canonical resource): its stored
 *    `grandparentRatingKey` must be one of the show's live keys. A key Tracearr
 *    still lists as live but the server has since given to another episode
 *    then fails, as would a reused key on the rating-key path. No show, or a
 *    row with no show key, is a skip.
 * A movie or track whose live copy is not listed falls back to the resource's
 * TMDB/IMDB ids, exactly as `resolveMediaItemId` would for the record's own.
 */
export function resolveByCanonicalMedia(
  index: TracearrJoinIndex,
  record: TracearrJoinRecord,
  resource: TracearrMediaResource,
  tracearrServerId: string,
  options: { show?: TracearrMediaResource | null } = {},
): TracearrJoinResult {
  const expectedType = MEDIA_TYPE_TO_LIBRARY_TYPE[record.media_type];
  if (!expectedType) return { skipped: "unsupported-type" };
  if (resource.media_type !== record.media_type) return { skipped: "unresolved" };

  const identity: TracearrJoinRecord = {
    media_type: record.media_type,
    rating_key: null,
    grandparent_rating_key: null,
    season_number: null,
    episode_number: null,
    tvdb_id: resource.tvdb_id,
    tmdb_id: resource.tmdb_id,
    imdb_id: resource.imdb_id,
    media_id: resource.id,
  };

  const liveKeys = liveKeysOn(resource, tracearrServerId);

  if (liveKeys.size > 0) {
    const hits = new Map<string, JoinCandidate>();
    for (const key of liveKeys) {
      for (const candidate of index.byRatingKey.get(key) ?? []) {
        if (candidate.type === expectedType) hits.set(candidate.id, candidate);
      }
    }
    if (hits.size > 1) return { skipped: "ambiguous" };
    if (hits.size === 1) {
      const hit = [...hits.values()][0];
      if (record.media_type === "episode") {
        const show = options.show;
        // The show is the resource named by the episode's own `show_media_id`,
        // so its identity does not rest on `media_type` (the spec does not fix
        // the value Tracearr uses for a show).
        if (!show || !hit.grandparentRatingKey) {
          return { skipped: "unresolved" };
        }
        if (!liveKeysOn(show, tracearrServerId).has(hit.grandparentRatingKey)) {
          return { skipped: "ambiguous" };
        }
        return { mediaItemId: hit.id };
      }
      if (contradictsIdentity(hit, identity)) return { skipped: "ambiguous" };
      return { mediaItemId: hit.id };
    }
  }

  // No live copy of this server in our index: the provider-id fallback, on the
  // resource's ids (never for an episode — see `resolveMediaItemId`).
  return resolveMediaItemId(index, identity);
}

/** The rating keys of a canonical item's live (not removed) copies on one server. */
function liveKeysOn(resource: TracearrMediaResource, tracearrServerId: string): Set<string> {
  const keys = new Set<string>();
  for (const copy of resource.availability) {
    if (copy.server_id !== tracearrServerId || copy.removed_at) continue;
    const key = copy.rating_key?.trim();
    if (key) keys.add(key);
  }
  return keys;
}
