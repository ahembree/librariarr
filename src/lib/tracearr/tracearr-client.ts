import { type AxiosInstance, isAxiosError } from "axios";
import { logger } from "@/lib/logger";
import { IntegrationError } from "@/lib/integration-error";
import { NO_RETRY } from "@/lib/http-retry";
import { createIntegrationHttp } from "@/lib/integrations/http";

/**
 * Client for Tracearr's read-only public REST API.
 *
 * Axios, no SDK — matching `seerr-client.ts`. Two API versions are live and we
 * use both deliberately:
 *
 *  - `/api/v1/public/health` for connectivity **and** the media-server list.
 *    v2 has no health route, and `HealthResponse.servers[]` is the only place
 *    the `server_id` UUIDs the mapping UI needs are enumerated.
 *  - `/api/v2/public/history` for play events. v1's `SessionHistory` carries no
 *    media identifier at all (only title strings), so it cannot be joined to a
 *    `MediaItem`; v2's `HistoryRecord` carries `rating_key` plus the provider
 *    ids and is keyset-paginated with `since`/`until`, which is what makes an
 *    incremental import possible.
 *
 * Verified against the published OpenAPI spec
 * (`https://github.com/connorgallopo/tracearr/releases/latest/download/openapi-v2.json`,
 * `Tracearr Public API` 2.0.0) — every nullability below mirrors that document.
 */

/** Tracearr's own timeout budget. History pages of 100 aggregate rows are cheap. */
const REQUEST_TIMEOUT_MS = 20_000;

/** `pageSize` caps at 100 server-side (default 25); ask for the max. */
export const MAX_PAGE_SIZE = 100;

/**
 * The API is rate limited per key on a rolling 1-minute window. A 429 is
 * therefore always transient — wait and the window rolls. We retry **once**,
 * bounded, so a paging loop degrades instead of hammering: `configureRetry`
 * deliberately does not cover 429 (it handles network/5xx only).
 */
const RATE_LIMIT_MAX_RETRIES = 1;

/**
 * Retry budget for a **bulk history walk**, where the single interactive retry
 * above is not enough.
 *
 * The limiter is per key on a rolling 1-minute window, so a first import of a
 * large history — 160k plays is ~1,600 sequential pages at the API's 100-record
 * maximum — will hit it repeatedly and by design. One retry would abandon the
 * import on the first throttle, and although the append/upsert model makes that
 * safe and resumable, the user would have to re-run Refresh many times to get
 * through a first import. Waiting out the window instead is the whole point of
 * a rolling limit.
 */
const BULK_RATE_LIMIT_MAX_RETRIES = 5;
const RATE_LIMIT_FALLBACK_DELAY_MS = 5_000;
/** Never honour an absurd `Retry-After`; a paging loop must stay bounded. */
const RATE_LIMIT_MAX_DELAY_MS = 60_000;

/**
 * How far back `findOldestPlayAt` will look. Plex predates this, but no media
 * server's play history does, and an unbounded lower bound would just add
 * probes that always come back empty.
 */
const OLDEST_PLAY_SEARCH_FLOOR = new Date("2008-01-01T00:00:00.000Z");

/**
 * Page cap for one `getHistoryForItem` walk: 20,000 plays at the API's
 * 100-record maximum, far past any one film's or track's history (a daily
 * rewatch for five years is ~1,800). A backstop against a cursor that never
 * terminates, not a throttle — the cursor loop below also guards a repeating
 * keyset, and the caller bounds how many items it asks about. A walk that hits
 * it is logged, since the walk is newest-first and would drop the OLDEST
 * plays.
 */
const ITEM_HISTORY_MAX_PAGES = 200;

/** Bisection stops at one hour — finer resolution buys a progress bar nothing. */
const OLDEST_PLAY_SEARCH_PRECISION_MS = 60 * 60 * 1000;

/** Users are few relative to plays; this is a runaway guard, not a real bound. */
const USER_PAGE_CAP = 50;

type TracearrServerType = "plex" | "jellyfin" | "emby";
export type TracearrMediaType =
  | "movie"
  | "episode"
  | "track"
  | "live"
  | "photo"
  | "trailer"
  | "unknown";
type TracearrPlaybackState = "playing" | "paused" | "stopped";
type TracearrStreamDecision = "directplay" | "copy" | "transcode";

/** `HealthResponse.servers[]` — the media servers this instance monitors. */
interface TracearrServerStatus {
  id: string;
  name: string;
  type: TracearrServerType;
  online: boolean;
  activeStreams: number;
}

interface TracearrHealthResponse {
  status: "ok";
  version: string;
  timestamp: string;
  servers: TracearrServerStatus[];
}

interface TracearrHistoryUser {
  /** Tracearr identity id (stable across a user's per-server accounts). */
  id: string;
  server_user_id: string;
  username: string | null;
  thumb_url: string | null;
  avatar_url: string | null;
}

interface TracearrTranscodeInfo {
  containerDecision?: TracearrStreamDecision;
  sourceContainer?: string;
  streamContainer?: string;
  hwRequested?: boolean;
  hwDecoding?: string;
  hwEncoding?: string;
  speed?: number;
  throttled?: boolean;
  reasons?: string[];
}

interface TracearrSubtitleInfo {
  decision?: string;
  codec?: string;
  language?: string;
  forced?: boolean;
}

interface TracearrSourceVideoDetails {
  bitrate?: number;
  framerate?: string;
  dynamicRange?: string;
  aspectRatio?: number;
  profile?: string;
  level?: string;
  colorSpace?: string;
  colorDepth?: number;
}

interface TracearrSourceAudioDetails {
  bitrate?: number;
  channelLayout?: string;
  language?: string;
  sampleRate?: number;
}

interface TracearrStreamVideoDetails {
  bitrate?: number;
  width?: number;
  height?: number;
  framerate?: string;
  dynamicRange?: string;
}

interface TracearrStreamAudioDetails {
  bitrate?: number;
  channels?: number;
  language?: string;
}

/**
 * One play, aggregated over its **resume chain**.
 *
 * This is the single most important thing to understand about the shape: `id`
 * is the chain id ("the id of the first session in the play") and
 * `reference_id` is documented as the chain key shared by every segment —
 * which in the current spec *equals* `id`. `segment_count` is therefore the
 * only field that reveals a resumed play.
 *
 * Because a record aggregates a chain, it is **not immutable**: resuming a play
 * folds a new segment into the same `id`, moving `state`, `stopped_at`,
 * `progress_ms`, `duration_ms`, `percent_complete`, `segment_count` and
 * `watched`. Anything importing these rows must update on conflict, not ignore
 * — see `sync-tracearr-history.ts`.
 */
export interface TracearrHistoryRecord {
  id: string;
  server_id: string;
  server_name: string;
  server_type: TracearrServerType;
  state: TracearrPlaybackState;
  media_type: TracearrMediaType;
  media_title: string;
  show_title: string | null;
  season_number: number | null;
  episode_number: number | null;
  year: number | null;
  artist_name: string | null;
  album_name: string | null;
  track_number: number | null;
  disc_number: number | null;
  thumb_path: string | null;
  poster_url: string | null;
  /** Watch time summed over the play's in-window segments. Required, non-null. */
  duration_ms: number;
  /**
   * int64 milliseconds, and Tracearr serializes these two as JSON **strings**
   * (`"110500"`) while every other numeric field is a JSON number — the usual
   * way to keep a 64-bit integer away from a float64 parser. Typed as the union
   * it actually is, because declaring them `number` is what let the importer
   * discard every one of them without a type error; `asInt` in
   * `sync-tracearr-history.ts` coerces both shapes.
   */
  progress_ms: number | string | null;
  /** The item's full runtime. Nullable — the denominator may be unknown. */
  total_duration_ms: number | string | null;
  /** 0-100 with 1 decimal. The headline completion figure, and nullable. */
  percent_complete: number | null;
  started_at: string;
  stopped_at: string | null;
  /** True once the play crossed the per-media-type completion threshold. */
  watched: boolean;
  /** Number of sessions in the resume chain. */
  segment_count: number;
  device: string | null;
  player: string | null;
  product: string | null;
  platform: string | null;
  is_transcode: boolean;
  video_decision: TracearrStreamDecision | null;
  audio_decision: TracearrStreamDecision | null;
  /** kbps. */
  bitrate: number | null;
  source_video_codec: string | null;
  source_audio_codec: string | null;
  source_audio_channels: number | null;
  source_video_width: number | null;
  source_video_height: number | null;
  source_video_details: TracearrSourceVideoDetails | null;
  source_audio_details: TracearrSourceAudioDetails | null;
  stream_video_codec: string | null;
  stream_audio_codec: string | null;
  stream_video_details: TracearrStreamVideoDetails | null;
  stream_audio_details: TracearrStreamAudioDetails | null;
  transcode_info: TracearrTranscodeInfo | null;
  subtitle_info: TracearrSubtitleInfo | null;
  resolution: string | null;
  source_video_codec_display: string | null;
  source_audio_codec_display: string | null;
  audio_channels_display: string | null;
  stream_video_codec_display: string | null;
  stream_audio_codec_display: string | null;
  media_id: string | null;
  show_media_id: string | null;
  imdb_id: string | null;
  tmdb_id: number | null;
  tvdb_id: number | null;
  /** Server-specific media id; null when the server never provided one. */
  rating_key: string | null;
  parent_rating_key: string | null;
  grandparent_rating_key: string | null;
  library_id: string | null;
  genres: string[] | null;
  reference_id: string;
  user: TracearrHistoryUser;
}

/**
 * `GET /media/{ref}` refused for the key itself (401/403), not for one id:
 * every other id would get the same answer, so the caller stops asking.
 */
export class TracearrMediaUnavailableError extends Error {
  constructor(readonly status: number) {
    super(`Tracearr refused media lookups (HTTP ${status})`);
    this.name = "TracearrMediaUnavailableError";
  }
}

/**
 * One server's copy of a canonical media item (`MediaAvailability`). A copy the
 * server no longer holds is kept as a tombstone with `removed_at` set.
 */
export interface TracearrMediaAvailability {
  server_id: string;
  /** The server's CURRENT id for this copy, not the one a play was recorded under. */
  rating_key: string | null;
  removed_at: string | null;
}

/** The parts of `MediaResource` (`GET /api/v2/public/media/{ref}`) the importer reads. */
export interface TracearrMediaResource {
  id: string;
  /** A history record's types, plus the `show`/`season` an episode belongs to. */
  media_type: TracearrMediaType | "show" | "season";
  /** Seasons and episodes: the canonical id of the show. */
  show_media_id: string | null;
  imdb_id: string | null;
  tmdb_id: number | null;
  tvdb_id: number | null;
  availability: TracearrMediaAvailability[];
}

interface TracearrHistoryPage {
  records: TracearrHistoryRecord[];
  /** Opaque keyset cursor; null when there are no further pages. */
  nextCursor: string | null;
}

interface GetHistoryPageOptions {
  cursor?: string;
  /**
   * Use the bulk retry budget rather than the single interactive retry. Set by
   * the importer's paging loop; leave off for one-off calls.
   */
  bulk?: boolean;
  /** Aborts an in-flight page and any pending rate-limit backoff. */
  signal?: AbortSignal;
  /** Plays whose session starts at or after this instant. */
  since?: Date;
  /** Plays whose session starts at or before this instant. */
  until?: Date;
  pageSize?: number;
}

/** One per-server account behind a Tracearr identity. */
interface TracearrUserAccount {
  server_id: string;
  server_type: TracearrServerType;
  server_user_id: string;
  /** The media server's own user identifier. */
  external_user_id: string;
  /** Account name on that server — the vocabulary the native path uses. */
  username: string;
  removed_at: string | null;
}

export interface TracearrUserIdentity {
  id: string;
  /** Tracearr's friendly cross-server label. NOT the media server's name. */
  username: string;
  email: string | null;
  plex_account_id: string | null;
  accounts: TracearrUserAccount[];
}

interface RawUsersResponse {
  data: TracearrUserIdentity[];
  meta: { nextCursor: string | null; pageSize: number };
}

interface RawHistoryResponse {
  data: TracearrHistoryRecord[];
  meta: { nextCursor: string | null; pageSize: number };
}

export class TracearrClient {
  private client: AxiosInstance;

  constructor(baseURL: string, apiKey: string) {
    // Only trailing slashes are stripped — an instance may sit under a base
    // path (`https://host/tracearr`), and axios joins that with the relative
    // request paths below, so the prefix must survive.
    this.client = createIntegrationHttp(
      "Tracearr",
      baseURL,
      { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      { timeout: REQUEST_TIMEOUT_MS },
    );
  }

  /**
   * Connectivity probe. `GET /api/v1/public/health` is the only unauthenticated-
   * shaped, side-effect-free route that also validates the bearer key (it 401s
   * on a bad one), so a 200 means "reachable AND the key works".
   */
  async testConnection(): Promise<{
    ok: boolean;
    error?: string;
    version?: string;
    serverCount?: number;
  }> {
    // A connection test reports the first failure promptly — no transport
    // retries (see NO_RETRY); the 429 retry below still applies.
    let health: TracearrHealthResponse;
    try {
      health = await this.getHealth({ retry: false });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Connection failed";
      return { ok: false, error: msg };
    }

    // Health alone is not a sufficient test. It lives on v1, which every
    // Tracearr serves, but the history import is v2-only — v1's history carries
    // no media identifier and cannot be joined to a library item. A pre-2.0.0
    // instance therefore passes a health check and then imports precisely
    // nothing, silently, forever. Since mapping a media server to an instance
    // clears that server's stored watch history, "connection OK" has to mean
    // "the endpoint this integration actually depends on works".
    //
    // One record is enough to prove the route exists and the key is accepted.
    // A server_id is required by our own paging helper but not by the API, so
    // probe unscoped — this is a capability check, not a data fetch.
    try {
      await this.getWithRateLimitRetry(
        "/api/v2/public/history",
        { pageSize: 1 },
        { retry: false },
      );
    } catch (error: unknown) {
      const status = error instanceof IntegrationError ? error.status : null;
      if (status === 404 || status === 400) {
        return {
          ok: false,
          error:
            `Reached Tracearr ${health.version}, but its v2 public API is not available ` +
            `(HTTP ${status}). Librariarr needs Tracearr 2.0.0 or later — v1 history ` +
            `carries no media identifier, so plays cannot be matched to library items.`,
        };
      }
      const msg = error instanceof Error ? error.message : "Connection failed";
      return { ok: false, error: msg };
    }

    return {
      ok: true,
      version: health.version,
      serverCount: health.servers.length,
    };
  }

  async getHealth(options: { retry?: boolean } = {}): Promise<TracearrHealthResponse> {
    const { data } = await this.client.get<TracearrHealthResponse>(
      "/api/v1/public/health",
      options.retry === false ? { ...NO_RETRY } : undefined,
    );
    return data;
  }

  /**
   * The media servers this Tracearr instance monitors, for the per-server
   * mapping dropdown. One instance aggregates many servers, which is exactly
   * why every history pull must be scoped by `server_id`.
   */
  async listServers(): Promise<TracearrServerStatus[]> {
    const health = await this.getHealth();
    return Array.isArray(health.servers) ? health.servers : [];
  }

  /**
   * One keyset page of `/api/v2/public/history`, always scoped to a single
   * Tracearr `server_id`.
   *
   * `since` is inclusive ("at or after this instant") and — per the spec —
   * also scopes the aggregation: `duration_ms`, `segment_count` and
   * `percent_complete` cover only in-window segments. That is why the importer
   * pulls from a watermark *minus* an overlap rather than from the watermark
   * itself: a chain whose first segment predates the window would otherwise be
   * reported with a truncated completion figure.
   */
  async getHistoryPage(
    serverId: string,
    options: GetHistoryPageOptions = {},
  ): Promise<TracearrHistoryPage> {
    const { cursor, since, until, pageSize = MAX_PAGE_SIZE, bulk, signal } = options;

    const params: Record<string, string | number> = {
      server_id: serverId,
      pageSize: Math.max(1, Math.min(pageSize, MAX_PAGE_SIZE)),
    };
    if (cursor) params.cursor = cursor;
    if (since) params.since = since.toISOString();
    if (until) params.until = until.toISOString();

    const data = await this.getWithRateLimitRetry<RawHistoryResponse>(
      "/api/v2/public/history",
      params,
      {
        maxRetries: bulk
          ? BULK_RATE_LIMIT_MAX_RETRIES
          : RATE_LIMIT_MAX_RETRIES,
        signal,
      },
    );

    assertHistoryResponse(data);
    return {
      records: data.data,
      nextCursor: data.meta?.nextCursor ?? null,
    };
  }

  /**
   * Every play Tracearr holds for one item, found by whichever identity we have.
   *
   * The rating key is the precise handle, but it is the one that does not
   * survive a re-add: Plex mints a NEW rating key when an item is removed and
   * added back, so the plays Tracearr recorded under the old key are
   * unreachable by key — which is exactly the case this lookup exists to serve.
   * The API also filters on `tvdb_id`, `tmdb_id` and `imdb_id`, so a provider id
   * recovers what the rating key cannot.
   *
   * Precedence: the rating key, then TMDB, then IMDB. Never TVDB, which the
   * two catalogues assign differently to the same film, and the caller never
   * asks by provider id for an episode: an episode row stores SERIES-level ids
   * while Tracearr files plays under the episode's own (see
   * `sync/tracearr-backfill-additions.ts`).
   *
   * **`rating_key` takes a single value, not a list** (checked against the
   * published spec), so there is no batched form of this question: recovering N
   * items costs N requests against an API that rate-limits per key on a rolling
   * 1-minute window. Every caller must therefore bound how many items it asks
   * about — see `RECENT_ADDITION_WINDOW_MS` and the candidate cap there. It uses
   * the bulk 429 budget for the same reason the archive walk does: a sequence
   * of requests is throttled by design, and waiting the window out is what the
   * limit is for.
   */
  async getHistoryForItem(
    serverId: string,
    filter: {
      ratingKey?: string;
      tmdbId?: string | number | null;
      imdbId?: string | null;
    },
    options: { signal?: AbortSignal } = {},
  ): Promise<TracearrHistoryRecord[]> {
    const { signal } = options;

    const identity: Record<string, string | number> = {};
    if (filter.ratingKey) identity.rating_key = filter.ratingKey;
    else if (filter.tmdbId != null && `${filter.tmdbId}`.trim() !== "") {
      identity.tmdb_id = `${filter.tmdbId}`.trim();
    } else if (filter.imdbId && filter.imdbId.trim() !== "") {
      identity.imdb_id = filter.imdbId.trim();
    } else {
      // Nothing to ask by. Returning empty beats issuing an unfiltered request,
      // which would page the server's ENTIRE history for one item.
      return [];
    }

    const records: TracearrHistoryRecord[] = [];
    // A stuck keyset would otherwise page forever over the same records — the
    // same guard the archive walk carries, for the same reason.
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    // Set only when the cap cut a walk that still had pages left, so the log
    // below reports a real truncation and never a walk that simply ended.
    let truncated = false;

    for (let page = 0; ; page++) {
      if (signal?.aborted) break;
      if (page >= ITEM_HISTORY_MAX_PAGES) {
        truncated = true;
        break;
      }

      const params: Record<string, string | number> = {
        server_id: serverId,
        ...identity,
        pageSize: MAX_PAGE_SIZE,
      };
      if (cursor) params.cursor = cursor;

      const data = await this.getWithRateLimitRetry<RawHistoryResponse>(
        "/api/v2/public/history",
        params,
        { maxRetries: BULK_RATE_LIMIT_MAX_RETRIES, signal },
      );

      assertHistoryResponse(data);
      records.push(...data.data);

      const next = data?.meta?.nextCursor ?? null;
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }

    // A truncated walk and "that item had no more plays" are the same silence
    // otherwise, and nothing ever asks again: the recovery pass only looks at
    // recently-added items, and this query keeps no resume state the way the
    // archive walk does. So say it out loud, with the identity that was asked
    // by, or the missing plays are undiagnosable from the outside.
    if (truncated) {
      const asked = Object.entries(identity)
        .map(([key, value]) => `${key}=${value}`)
        .join(" ");
      logger.warn(
        "Tracearr",
        `History walk for ${asked} hit the ${ITEM_HISTORY_MAX_PAGES}-page cap ` +
          `after ${records.length} plays — older plays were not recovered`,
        { serverId, ...identity },
      );
    }

    return records;
  }

  /**
   * Every play of one canonical media item, on every server Tracearr monitors,
   * newest first — `GET /api/v2/public/media/{ref}/history`.
   *
   * `ref` is a canonical uuid or a provider ref (`movie:tmdb:603`,
   * `show:tvdb:81189`). Tracearr follows the item across deletes, re-adds and
   * merges, so this reaches plays filed under rating keys the server no longer
   * has — the case a re-added item's recovery exists for. For a show it returns
   * every episode's plays. Each record still names its own server
   * (`server_id`); the caller keeps only its server's.
   *
   * An unknown ref (404) and other permanent answers about it are "no plays";
   * a 401/403 throws `TracearrMediaUnavailableError`. Capped at
   * `ITEM_HISTORY_MAX_PAGES` like `getHistoryForItem`, with the same warning.
   */
  async getHistoryForMedia(
    ref: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<TracearrHistoryRecord[]> {
    const { signal } = options;
    // A provider ref's colons are legal in a path segment; anything else in it
    // (a malformed id) is encoded so it stays one segment.
    const path = `/api/v2/public/media/${encodeURIComponent(ref).replace(/%3A/gi, ":")}/history`;
    const records: TracearrHistoryRecord[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let truncated = false;

    try {
      for (let page = 0; ; page++) {
        if (signal?.aborted) break;
        if (page >= ITEM_HISTORY_MAX_PAGES) {
          truncated = true;
          break;
        }
        const params: Record<string, string | number> = { pageSize: MAX_PAGE_SIZE };
        if (cursor) params.cursor = cursor;
        const data = await this.getWithRateLimitRetry<RawHistoryResponse>(path, params, {
          maxRetries: BULK_RATE_LIMIT_MAX_RETRIES,
          signal,
        });
        assertHistoryResponse(data);
        records.push(...data.data);
        const next = data?.meta?.nextCursor ?? null;
        if (!next || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }
    } catch (error: unknown) {
      const status =
        error instanceof IntegrationError
          ? error.status
          : isAxiosError(error)
            ? (error.response?.status ?? null)
            : null;
      if (status === 401 || status === 403) throw new TracearrMediaUnavailableError(status);
      if (status !== null && status >= 400 && status < 500 && status !== 429) return [];
      throw error;
    }

    if (truncated) {
      logger.warn(
        "Tracearr",
        `History walk for ${ref} hit the ${ITEM_HISTORY_MAX_PAGES}-page cap after ` +
          `${records.length} plays — older plays were not recovered`,
      );
    }
    return records;
  }

  /**
   * The canonical media item a history record's `media_id` names, with every
   * server's copy of it (tombstones included), or null when Tracearr no longer
   * knows the id or refuses it as malformed (404 and the other permanent 4xx
   * answers). A 401/403 throws `TracearrMediaUnavailableError`; a transient
   * failure (network, 5xx, 429 past its retries) throws as it is.
   *
   * This is how a play recorded under a `rating_key` the server has since
   * replaced (the item was deleted and re-added, or re-matched) reaches the
   * item's current key: Tracearr follows the item across that change, the
   * record does not. A merged id resolves to the canonical winner server-side.
   * Uses the bulk 429 budget: the importer asks once per distinct id it could
   * not resolve, inside a paging walk that is throttled by design.
   */
  async getMedia(
    ref: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<TracearrMediaResource | null> {
    try {
      const data = await this.getWithRateLimitRetry<TracearrMediaResource>(
        `/api/v2/public/media/${encodeURIComponent(ref)}`,
        {},
        { maxRetries: BULK_RATE_LIMIT_MAX_RETRIES, signal: options.signal },
      );
      if (!data || typeof data !== "object" || typeof data.id !== "string") return null;
      if (typeof data.media_type !== "string") return null;
      // Only well-formed copies: the join reads these fields unguarded, and one
      // malformed entry must not fail every run at the same page.
      const availability = Array.isArray(data.availability)
        ? data.availability.flatMap((copy: unknown): TracearrMediaAvailability[] => {
            if (!copy || typeof copy !== "object") return [];
            const { server_id, rating_key, removed_at } = copy as Record<string, unknown>;
            if (typeof server_id !== "string") return [];
            return [{
              server_id,
              rating_key:
                typeof rating_key === "string" ? rating_key
                : typeof rating_key === "number" ? String(rating_key)
                : null,
              removed_at: typeof removed_at === "string" ? removed_at : removed_at == null ? null : "removed",
            }];
          })
        : [];
      const text = (value: unknown) => (typeof value === "string" ? value : null);
      const int = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
      return {
        id: data.id,
        media_type: data.media_type as TracearrMediaResource["media_type"],
        show_media_id: text(data.show_media_id),
        imdb_id: text(data.imdb_id),
        tmdb_id: int(data.tmdb_id),
        tvdb_id: int(data.tvdb_id),
        availability,
      };
    } catch (error: unknown) {
      const status =
        error instanceof IntegrationError
          ? error.status
          : isAxiosError(error)
            ? (error.response?.status ?? null)
            : null;
      // The key may not read media: nothing about the next id would differ.
      if (status === 401 || status === 403) throw new TracearrMediaUnavailableError(status);
      // A permanent answer about THIS id (unknown, malformed, gone): no media.
      if (status !== null && status >= 400 && status < 500 && status !== 429) return null;
      throw error;
    }
  }

  /**
   * GET with a single bounded retry on 429. The limit is per key on a 1-minute
   * window, so honour `Retry-After` when present and otherwise wait a fixed
   * beat. Every other failure — and a second 429 — throws, which is what the
   * importer wants: the append/upsert model means a thrown error leaves already
   * imported rows intact and the next run resumes from the watermark.
   */
  private async getWithRateLimitRetry<T>(
    url: string,
    params: Record<string, string | number>,
    options: { maxRetries?: number; signal?: AbortSignal; retry?: boolean } = {},
  ): Promise<T> {
    const maxRetries = options.maxRetries ?? RATE_LIMIT_MAX_RETRIES;
    for (let attempt = 0; ; attempt++) {
      try {
        const { data } = await this.client.get<T>(url, {
          params,
          signal: options.signal,
          // `retry: false` skips the transport retries (5xx/network) only.
          ...(options.retry === false ? NO_RETRY : {}),
        });
        return data;
      } catch (error: unknown) {
        const status =
          error instanceof IntegrationError
            ? error.status
            : isAxiosError(error)
              ? (error.response?.status ?? null)
              : null;

        if (status !== 429 || attempt >= maxRetries) throw error;
        // An aborted request is the user cancelling; never sit in a backoff
        // sleep after that.
        if (options.signal?.aborted) throw error;

        const delay = this.resolveRetryDelay(error);
        logger.warn(
          "Tracearr",
          `Rate limited (429) on ${url} — retry ${attempt + 1}/${maxRetries} in ${delay}ms`,
        );
        await this.sleep(delay, options.signal);
        // `sleep` resolves EARLY on abort, so without re-checking here the loop
        // would fall straight through and issue the retry we just cancelled.
        if (options.signal?.aborted) throw error;
      }
    }
  }

  /**
   * The `started_at` of the OLDEST play this server holds, or null if it has
   * none.
   *
   * Found by bisecting the `until` filter rather than paging: the API is keyset
   * -paginated newest-first with no total and no count endpoint, so the only
   * way to learn where the history *starts* is to ask whether anything exists
   * before a given instant and halve the range. The range runs from `floor`
   * (default `OLDEST_PLAY_SEARCH_FLOOR`, 2008-01-01) to the newest play, not
   * from the oldest, so at hour precision it takes about 19 calls whatever the
   * history's length (one for the newest play, then one per halving), against
   * ~1,600 pages to walk a 160k-play archive.
   *
   * This is what lets the backfill report determinate progress. A record-count
   * denominator is not obtainable, and would not be truthful even if it were —
   * plays whose media has since left the library cannot be stored (the row's
   * media FK is required), so "rows imported / records available" would stall
   * short of 100% by design. How far back the walk has reached does complete.
   *
   * Hour precision is deliberate: it halves the call count versus second
   * precision and no progress bar can express the difference.
   */
  async findOldestPlayAt(
    serverId: string,
    options: { signal?: AbortSignal; floor?: Date } = {},
  ): Promise<Date | null> {
    const { signal, floor } = options;

    const newestPage = await this.getHistoryPage(serverId, {
      pageSize: 1,
      signal,
    });
    const newest = newestPage.records[0]?.started_at;
    if (!newest) return null;

    let lo = (floor ?? OLDEST_PLAY_SEARCH_FLOOR).getTime();
    let hi = Date.parse(newest);
    if (!Number.isFinite(hi)) return null;
    // A history that starts before the floor: report the floor probe's answer
    // rather than searching outside the range.
    if (hi <= lo) return new Date(hi);

    // The newest record at-or-before the current upper bound. Each successful
    // probe lowers it, so when the range collapses this holds the true oldest.
    let oldest = new Date(hi);

    while (hi - lo > OLDEST_PLAY_SEARCH_PRECISION_MS) {
      if (signal?.aborted) break;
      const mid = lo + Math.floor((hi - lo) / 2);
      const page = await this.getHistoryPage(serverId, {
        pageSize: 1,
        until: new Date(mid),
        signal,
      });
      const found = page.records[0]?.started_at;
      if (found) {
        oldest = new Date(found);
        hi = mid;
      } else {
        lo = mid;
      }
    }

    return oldest;
  }

  /**
   * `server_user_id` → the account name that server itself uses, for one
   * Tracearr server.
   *
   * This exists because a history record's `user.username` is Tracearr's
   * **identity** name — its friendly, cross-server label — and NOT the account
   * name on the media server, which is what Plex's own `/accounts` gives and
   * Librariarr's native watch-history path stores. The two can differ for the
   * same person. Storing the identity name would make the same human two
   * different people depending on which source a server happens to use —
   * breaking `watchedByUser` rules on a source switch and splitting leaderboards
   * on a mixed setup.
   *
   * `UserAccount.username` is documented as "Account name on that server".
   * Keying on `server_user_id` — which every history record carries — bridges
   * the two vocabularies without a media-server round-trip, and works the same
   * for Jellyfin and Emby.
   *
   * `include_removed=true` is not optional here. Per the published spec the
   * parameter defaults to **false**, which drops every identity whose accounts
   * have all been removed from their server — and departed users are what an
   * archive is disproportionately made of. Leaving the default would leave
   * exactly their `server_user_id`s unmapped, so their rows would fall back to
   * Tracearr's identity name — the vocabulary split this bridge exists to
   * prevent, landing hardest on the oldest rows. A removed account's name is
   * still the name the native path stored for them, so it is the right answer,
   * not a stale one.
   */
  async getServerAccountNames(
    serverId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<Map<string, string>> {
    const { signal } = options;
    const names = new Map<string, string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    // A walk that does not reach the last page returns an EMPTY map, never the
    // part it read. Callers refuse to import on an empty map, but a partial one
    // passes that check and files every unread user's plays under Tracearr's
    // identity label — rows nothing re-delivers, so the wrong name is permanent.
    const cutShort = (reason: string) => {
      logger.warn(
        "Tracearr",
        `User walk for server ${serverId} ${reason} — returning no account names ` +
          `rather than a partial map`,
        { serverId, accountsRead: names.size },
      );
      return new Map<string, string>();
    };

    for (let page = 0; ; page++) {
      if (signal?.aborted) return new Map();
      if (page >= USER_PAGE_CAP) {
        return cutShort(`hit the ${USER_PAGE_CAP}-page cap with pages left`);
      }

      // Sent as a string because the schema accepts `boolean | string` and our
      // param bag is string|number — axios serialises either identically.
      const params: Record<string, string | number> = {
        pageSize: MAX_PAGE_SIZE,
        include_removed: "true",
      };
      if (cursor) params.cursor = cursor;

      const data = await this.getWithRateLimitRetry<RawUsersResponse>(
        "/api/v2/public/users",
        params,
        { maxRetries: BULK_RATE_LIMIT_MAX_RETRIES, signal },
      );

      if (!Array.isArray(data?.data)) {
        return cutShort(`got a page with no \`data\` array (page ${page + 1})`);
      }

      for (const identity of data.data) {
        for (const account of identity?.accounts ?? []) {
          // One Tracearr instance aggregates many servers; an account on a
          // different one would map a stranger's id onto this server.
          if (account?.server_id !== serverId) continue;
          if (account.server_user_id && account.username) {
            names.set(account.server_user_id, account.username);
          }
        }
      }

      const next = data.meta?.nextCursor ?? null;
      if (!next) return names;
      if (seenCursors.has(next)) return cutShort(`repeated cursor "${next}"`);
      seenCursors.add(next);
      cursor = next;
    }
  }

  /** Sleep that resolves early when `signal` aborts, so a cancel is immediate. */
  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      }
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  /**
   * `Retry-After` is either delta-seconds or an HTTP date. Clamp both into
   * `(0, RATE_LIMIT_MAX_DELAY_MS]` so a hostile or clock-skewed header can't
   * stall a sync for hours.
   */
  private resolveRetryDelay(error: unknown): number {
    const cause = error instanceof IntegrationError ? error.cause : error;
    const header = isAxiosError(cause)
      ? cause.response?.headers?.["retry-after"]
      : undefined;

    if (header != null) {
      const raw = String(header).trim();
      const seconds = Number(raw);
      if (Number.isFinite(seconds) && seconds > 0) {
        return Math.min(seconds * 1000, RATE_LIMIT_MAX_DELAY_MS);
      }
      const at = Date.parse(raw);
      if (!Number.isNaN(at)) {
        const wait = at - Date.now();
        if (wait > 0) return Math.min(wait, RATE_LIMIT_MAX_DELAY_MS);
      }
    }

    return RATE_LIMIT_FALLBACK_DELAY_MS;
  }
}

/**
 * Refuse a history response that is not a history response.
 *
 * Read leniently, a 200 whose body is something else — a reverse proxy's HTML
 * sign-in page, an error document — comes back as `{ records: [],
 * nextCursor: null }`, which is a genuinely EXHAUSTED keyset. The archive walk
 * marks the backfill complete on exactly that, so one such answer mid-archive
 * would abandon every older play for good. A thrown error is a failed fetch
 * instead: the walk stops resumably and the backfill task backs off.
 */
function assertHistoryResponse(
  data: RawHistoryResponse | null | undefined,
): asserts data is RawHistoryResponse {
  if (!data || typeof data !== "object" || !Array.isArray(data.data)) {
    throw new Error(
      "Tracearr returned an unexpected response to a history request (no `data` " +
        "array) — check that the URL points at Tracearr itself",
    );
  }
}
