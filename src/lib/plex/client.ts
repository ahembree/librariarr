import axios, { type AxiosInstance } from "axios";
import https from "https";
import { NO_BREAKER_MARK, NO_RETRY } from "@/lib/http-retry";
import { BYPASS_BREAKER } from "@/lib/media-server/health-cache";
import { confineCredentials } from "@/lib/http-credentials";
import { fetchForeignArtwork, isServerRelativePath } from "@/lib/media-server/foreign-artwork";
import {
  instrumentMediaServerClient,
  normalizeMediaServerUrl,
} from "@/lib/media-server/http-instrumentation";
import type {
  PlexLibrarySection,
  PlexMetadataItem,
  PlexCollection,
  PlexManagedHub,
  PlexSession,
} from "./types";
import type { MediaServerClient, LibraryItemType } from "@/lib/media-server/client";
import type { CollectionVisibility, DetailedWatchHistoryEntry } from "@/lib/media-server/types";
import { MediaItemNotFoundError } from "@/lib/media-server/client";
import { isMediaItem } from "@/lib/media-server/item-types";
import { resolveMediaResolution } from "@/lib/resolution";
import { logger } from "@/lib/logger";
import { extractExternalRatings, type ExternalRatingsSource } from "@/lib/media/external-ratings";

/** A session item's per-provider scores, each left out when Plex lists none. */
export function sessionProviderRatings(item: Record<string, unknown>): {
  imdbRating?: number;
  tmdbRating?: number;
  rtCriticRating?: number;
  rtAudienceRating?: number;
} {
  const scores = extractExternalRatings(item as ExternalRatingsSource);
  return {
    imdbRating: scores.imdbRating ?? undefined,
    tmdbRating: scores.tmdbRating ?? undefined,
    rtCriticRating: scores.rtCriticRating ?? undefined,
    rtAudienceRating: scores.rtAudienceRating ?? undefined,
  };
}

interface PlexClientOptions {
  skipTlsVerify?: boolean;
}

/**
 * Max rating keys to pack into a single collection `uri` query param. Plex (and
 * any reverse proxy in front of it) rejects an over-long request URI with a
 * generic HTML "400 Bad Request" — not a Plex error — so a large collection
 * (e.g. a big "Leaving Soon" shelf) whose every member is sent in one request
 * silently fails to populate. Chunking keeps each request well under the
 * request-line limit.
 */
const COLLECTION_ITEM_BATCH_SIZE = 50;

// plex.tv's watchlist pages like any MediaContainer. Kept modest: a page at or
// under the server's own cap is never cut short, so a short page still means
// the end when no `totalSize` comes back.
const WATCHLIST_PAGE_SIZE = 100;
/** plex.tv's metadata service, the only host the watchlist request may send the token to. */
const PLEX_METADATA_ORIGIN = "https://metadata.provider.plex.tv";
// Runaway backstop only (100,000 items), never reachable by a real watchlist.
const WATCHLIST_MAX_PAGES = 1000;

/**
 * An incomplete watchlist answer reads as unknown, never as a shorter list:
 * the sync clears `isWatchlisted` on every item missing from the set, so a
 * truncated set clears the flag on everything past the cut.
 */
function watchlistUnknown(reason: string): null {
  logger.warn(
    "Plex",
    `The plex.tv watchlist answer was incomplete (${reason}) — stored watchlist flags are kept unchanged this sync`,
  );
  return null;
}

function buildCollectionUri(machineId: string, ratingKeys: string[]): string {
  return `server://${machineId}/com.plexapp.plugins.library/library/metadata/${ratingKeys.join(",")}`;
}

/** Plex's metadata type of the items each library type stores. */
const PLEX_ITEM_TYPE_BY_LIBRARY = { MOVIE: 1, SERIES: 4, MUSIC: 10 } as const;

export class PlexClient implements MediaServerClient {
  readonly bulkListingIncomplete = true;
  private client: AxiosInstance;
  private baseURL: string;
  private token: string;

  constructor(baseURL: string, token: string, options?: PlexClientOptions) {
    this.baseURL = normalizeMediaServerUrl(baseURL);
    this.token = token;
    const axiosConfig: Record<string, unknown> = {
      baseURL: this.baseURL,
      headers: {
        "X-Plex-Token": token,
        Accept: "application/json",
      },
      timeout: 30000,
      // The token stays on this server: no absolute request URL, and no token
      // on a redirect that leaves it (`src/lib/http-credentials.ts`).
      ...confineCredentials(this.baseURL),
    };

    // Only skip TLS verification if the user explicitly opted in
    if (options?.skipTlsVerify) {
      axiosConfig.httpsAgent = new https.Agent({
        rejectUnauthorized: false,
      });
    }

    this.client = axios.create(axiosConfig);

    instrumentMediaServerClient(this.client, {
      baseURL: this.baseURL,
      logPrefix: () => "Plex",
      // A sync fetches every item's metadata; logging each would drown the log.
      quiet: (url) => url?.includes("/library/metadata/") ?? false,
    });
  }

  async getLibraries(): Promise<PlexLibrarySection[]> {
    const response = await this.client.get("/library/sections");
    const directories = response.data.MediaContainer.Directory || [];
    return directories.filter(
      (dir: PlexLibrarySection) =>
        dir.type === "movie" || dir.type === "show" || dir.type === "artist"
    );
  }

  async getLibraryItems(sectionKey: string): Promise<PlexMetadataItem[]> {
    const response = await this.client.get(
      `/library/sections/${sectionKey}/all`,
      {
        params: { includeGuids: 1 },
      }
    );
    const items: PlexMetadataItem[] = response.data.MediaContainer.Metadata || [];
    // An untyped section listing returns the section's collections alongside
    // its movies/shows. Callers of this method want real media (see
    // `lifecycle/collections.ts`, which resolves series rating keys by title —
    // a collection sharing a series' title would otherwise resolve to the
    // collection and get nested inside another collection).
    return items.filter(isMediaItem);
  }

  /**
   * Fetches all episodes in a TV library using the standard library listing
   * with type=4 (episode). This is more reliable than /allLeaves for
   * returning user-specific watch data (viewCount, lastViewedAt) and
   * also more efficient (single API call vs per-series).
   */
  /**
   * Fetches all shows in a TV library using type=2 (show).
   * Used to get show-level metadata (genres, studio, etc.) that
   * isn't available on episode-level items.
   */
  async getLibraryShows(sectionKey: string): Promise<PlexMetadataItem[]> {
    const response = await this.client.get(
      `/library/sections/${sectionKey}/all`,
      {
        params: { type: 2, includeGuids: 1 },
      }
    );
    return response.data.MediaContainer.Metadata || [];
  }

  async getLibraryArtists(sectionKey: string): Promise<PlexMetadataItem[]> {
    const response = await this.client.get(
      `/library/sections/${sectionKey}/all`,
      {
        params: { type: 8, includeGuids: 1 },
      }
    );
    return response.data.MediaContainer.Metadata || [];
  }

  async getLibraryEpisodes(sectionKey: string): Promise<PlexMetadataItem[]> {
    const response = await this.client.get(
      `/library/sections/${sectionKey}/all`,
      {
        params: { type: 4, includeGuids: 1 },
      }
    );
    return response.data.MediaContainer.Metadata || [];
  }

  /**
   * Fetches all tracks in a music library using the standard library listing
   * with type=10 (track). Mirrors getLibraryEpisodes pattern.
   */
  async getLibraryTracks(sectionKey: string): Promise<PlexMetadataItem[]> {
    const response = await this.client.get(
      `/library/sections/${sectionKey}/all`,
      {
        params: { type: 10, includeGuids: 1 },
      }
    );
    return response.data.MediaContainer.Metadata || [];
  }

  async getLibraryItemsPage(
    sectionKey: string,
    type: LibraryItemType,
    offset: number,
    limit: number,
  ): Promise<{ items: PlexMetadataItem[]; total: number | null }> {
    // Always send an explicit metadata type (1=movie, 4=episode, 10=track).
    // Movies need one too: an untyped `/all` listing includes the section's
    // collections (type 18) — which the sync would then store as phantom
    // movies. Filtering server-side (rather than dropping them from the
    // response here) also keeps `totalSize` consistent with the returned page,
    // which the sync's paging and stale-item purge accounting depend on.
    const typeParam = type === "episode" ? 4 : type === "track" ? 10 : 1;
    const params: Record<string, unknown> = {
      includeGuids: 1,
      "X-Plex-Container-Start": offset,
      "X-Plex-Container-Size": limit,
      type: typeParam,
    };

    const response = await this.client.get(
      `/library/sections/${sectionKey}/all`,
      { params },
    );

    const container = response.data.MediaContainer;
    const items = container.Metadata || [];
    // Prefer totalSize (the library-wide count). `container.size` is only the
    // per-page count, NOT the total — trusting it as the total would terminate
    // the caller's paging loop after one page and trigger erroneous stale
    // deletion. When totalSize is absent, return null ("unknown") so the
    // caller's short-page check governs termination; never return a numeric
    // sentinel — it would overflow the Int SyncJob.totalItems column.
    const total =
      typeof container.totalSize === "number" ? container.totalSize : null;
    return { items, total };
  }

  /**
   * Fetch one item's metadata.
   *
   * **Always returns an item or throws** — never `undefined`. Eight call sites
   * dereference the result directly, and `enrichBatch` in the full sync uses
   * `Promise.allSettled` specifically so a *rejection* leaves the un-enriched
   * bulk-listing item in place; resolving `undefined` there would write it over
   * a good row and abort the whole library sync.
   *
   * Two failure shapes, deliberately distinguished — the incremental sync
   * deletes a row on the first and falls back to a full reconcile on the second:
   *
   * - A well-formed `MediaContainer` holding no `Metadata` → the server is
   *   telling us the item is gone → {@link MediaItemNotFoundError}.
   * - Anything else (an empty body, an XML or HTML page from a reverse proxy, a
   *   login redirect, a container that isn't an object) → a plain error. That is
   *   NOT evidence of deletion, and treating it as such would destroy the row
   *   along with the `RuleMatch` / `LifecycleException` / `WatchHistory` rows
   *   that cascade from it.
   *
   * `librarySectionID` lives on the `MediaContainer` as well as (usually) the
   * element; merging it down lets the incremental sync map an item to its
   * library when only the container carries it.
   */
  async getItemMetadata(ratingKey: string): Promise<PlexMetadataItem> {
    const response = await this.client.get(
      `/library/metadata/${ratingKey}`
    );
    const container = response.data?.MediaContainer;
    if (!container || typeof container !== "object") {
      throw new Error(
        `Unrecognized Plex metadata response for ${ratingKey} (no MediaContainer)`
      );
    }
    const meta = container.Metadata?.[0];
    if (!meta) throw new MediaItemNotFoundError(ratingKey);
    return {
      ...meta,
      librarySectionID: meta.librarySectionID ?? container.librarySectionID,
    };
  }

  /**
   * Per-version SOURCE resolution for an item, keyed by Media id. A Plex item
   * can hold several versions (e.g. a 4K and a 1080p copy) at different
   * resolutions; the synced MediaItem stores only one. Library metadata (unlike
   * a session's Media element) describes each version's source file, so the
   * transcode manager can match the exact version being played instead of
   * terminating the 1080p copy of a 4K title (or missing the 4K copy of an item
   * synced as 1080p). Each value comes from `resolveMediaResolution` — Plex's
   * own `videoResolution` label when recognised, else the version's
   * dimensions — exactly as the sync stores MediaItem.resolution ("4k",
   * "1080", "720", "480", "sd").
   */
  async getItemMediaResolutions(ratingKey: string): Promise<Map<string, string>> {
    const meta = await this.getItemMetadata(ratingKey);
    const medias = (meta as unknown as { Media?: Array<Record<string, unknown>> }).Media ?? [];
    const map = new Map<string, string>();
    for (const m of medias) {
      if (m.id == null) continue;
      const res = resolveMediaResolution(
        m.videoResolution as string | number | undefined,
        m.width as number | undefined,
        m.height as number | undefined,
      );
      if (res) map.set(String(m.id), res);
    }
    return map;
  }

  /**
   * Account id → name, or an empty map when `/accounts` cannot be read.
   * Lenient on purpose for the callers that only decorate a view (a per-item
   * history panel, the excluded-users picker); the watch-history sync uses
   * {@link fetchAccounts}, which throws instead.
   */
  async getAccounts(): Promise<Map<number, string>> {
    try {
      return await this.fetchAccounts();
    } catch {
      return new Map();
    }
  }

  /** `/accounts` as a map, throwing on a failed or unrecognisable response. */
  private async fetchAccounts(signal?: AbortSignal): Promise<Map<number, string>> {
    const response = await this.client.get("/accounts", { signal });
    const container = response.data?.MediaContainer;
    if (!container || typeof container !== "object") {
      throw new Error("Unrecognized Plex /accounts response (no MediaContainer)");
    }
    const accounts = container.Account || [];
    const map = new Map<number, string>();
    for (const acct of accounts) {
      map.set(acct.id, acct.name);
    }
    return map;
  }

  /**
   * Every account name the server knows about (`/accounts`) — i.e. every user
   * who has streamed, not just whoever has a session open right now. This is
   * what the excluded-users picker enumerates for Plex, the counterpart to
   * Jellyfin/Emby's `/Users`. The plex.tv friends list only covers account-level
   * "friends" (never Plex Home/managed users, and empty for many setups), so it
   * can't be the source here. Account id 0 is Plex's "anonymous/local" pseudo
   * account with a blank name — the empty-name filter drops it.
   */
  async listUserAvatars(): Promise<Array<{ id: string; name: string; avatar: string }>> {
    const response = await this.client.get("/accounts");
    const accounts: Array<{ id?: unknown; name?: unknown; thumb?: unknown }> =
      response.data?.MediaContainer?.Account ?? [];
    // `id` is the account id a session's `User.id` carries — a session names
    // the user by their friendly name, which `/accounts` does not list.
    return accounts.flatMap((a) =>
      typeof a.name === "string" && a.name && typeof a.thumb === "string" && a.thumb
        ? [{ id: a.id == null ? "" : String(a.id), name: a.name, avatar: a.thumb }]
        : [],
    );
  }

  async listUsernames(): Promise<string[]> {
    const accounts = await this.getAccounts();
    return Array.from(accounts.values()).filter(
      (name): name is string => typeof name === "string" && name.length > 0
    );
  }

  async getWatchHistory(
    ratingKey: string,
    itemDuration?: number
  ): Promise<
    Array<{
      username: string;
      watchedAt: string | null;
    }>
  > {
    const [response, accountMap] = await Promise.all([
      this.client.get("/status/sessions/history/all", {
        params: { metadataItemID: ratingKey, sort: "viewedAt:desc" },
      }),
      this.getAccounts(),
    ]);
    const metadata = response.data.MediaContainer.Metadata || [];
    const fullPlays = metadata.filter((entry: Record<string, unknown>) => {
      const viewOffset = entry.viewOffset as number | undefined;
      if (viewOffset == null || viewOffset === 0) return true;
      const duration = (entry.duration as number | undefined) ?? itemDuration;
      if (!duration || duration === 0) return true;
      return viewOffset / duration >= 0.9;
    });
    return fullPlays.map(
      (entry: Record<string, unknown>) => ({
        username:
          (entry.accountID != null
            ? accountMap.get(entry.accountID as number)
            : undefined) ??
          (entry.User as Record<string, string>)?.title ??
          "Unknown",
        watchedAt: entry.viewedAt
          ? new Date((entry.viewedAt as number) * 1000).toISOString()
          : null,
      })
    );
  }

  /**
   * Walk `/status/sessions/history/all` newest-first, handing each page to
   * `onPage` (`getDetailedWatchHistory`'s pager).
   *
   * A short page ends the walk only when the container reports no `totalSize`
   * or that total has been reached. The previous loops stopped on ANY page
   * shorter than the size requested, which trusts the server to honour a
   * 5,000-entry page: a server that caps the page lower would have silently
   * truncated the history to its newest few hundred plays — and the native
   * watch-history sync then commits that truncated set with a full replace.
   */
  private async forEachHistoryPage(
    onPage: (metadata: Array<Record<string, unknown>>) => void,
    since?: Date,
    signal?: AbortSignal,
  ): Promise<void> {
    const PAGE_SIZE = 5000;
    let start = 0;

    // `viewedAt>=` is Plex's server-side history filter (epoch seconds; the
    // same parameter python-plexapi's `history(mindate=…)` sends). Verified
    // against a live server: `viewedAt>` is rejected with a 400, and a
    // percent-encoded key (`viewedAt%3E%3D`, which is what axios' params
    // serializer emits) is silently IGNORED — the full history comes back as
    // if no filter were sent. So it goes into the URL verbatim, not `params`.
    const path = since
      ? `/status/sessions/history/all?viewedAt>=${Math.floor(since.getTime() / 1000)}`
      : "/status/sessions/history/all";

    while (true) {
      signal?.throwIfAborted();
      const response = await this.client.get(path, {
        params: {
          sort: "viewedAt:desc",
          "X-Plex-Container-Start": start,
          "X-Plex-Container-Size": PAGE_SIZE,
        },
        signal,
      });
      const container = response.data?.MediaContainer ?? {};
      const metadata: Array<Record<string, unknown>> = container.Metadata || [];
      if (metadata.length === 0) break;

      onPage(metadata);
      start += metadata.length;

      const total = typeof container.totalSize === "number" ? container.totalSize : null;
      if (total != null) {
        if (start >= total) break;
      } else if (metadata.length < PAGE_SIZE) {
        break;
      }

      // Yield between pages so V8 can collect the previous page's parsed JSON
      await new Promise<void>((resolve) => { setImmediate(resolve); });
    }
  }

  async getDevices(signal?: AbortSignal): Promise<Map<number, { name: string; platform: string }>> {
    try {
      const response = await this.client.get("/devices", { signal });
      const devices = response.data.MediaContainer.Device || [];
      const map = new Map<number, { name: string; platform: string }>();
      for (const device of devices) {
        map.set(device.id, { name: device.name || "Unknown", platform: device.platform || "" });
      }
      return map;
    } catch {
      return new Map();
    }
  }

  /** `getDetailedWatchHistory({ since })` filters server-side via `viewedAt>=`. */
  readonly supportsHistorySince = true;

  async getDetailedWatchHistory(options?: { since?: Date; signal?: AbortSignal }): Promise<DetailedWatchHistoryEntry[]> {
    const entries: DetailedWatchHistoryEntry[] = [];

    try {
      // The STRICT account lookup. Every play is attributed through this map,
      // and the lenient one answers a failed `/accounts` (a single 500 — only
      // 502-504 are retried) with an empty map, which files every play under
      // "Unknown": the native full replace would then rewrite the server's
      // ENTIRE history that way and mark it established, so `watchedByUser`
      // rules would see none of the real users' plays ("delete unless watched
      // by alice" matching what alice watched). The incremental append is
      // worse — its dedup key includes the username, so each play in the
      // overlap would be stored again under "Unknown", and again under the real
      // name once `/accounts` recovers: a permanent `playCount` inflation, since
      // that column is reconciled monotonically. Throwing makes the sync take
      // its existing "fetch failed — leave the stored history intact" path.
      // Devices stay lenient: they only label a row.
      const [accountMap, deviceMap] = await Promise.all([
        this.fetchAccounts(options?.signal),
        this.getDevices(options?.signal),
      ]);

      await this.forEachHistoryPage((metadata) => {
        for (const entry of metadata) {
          const key = String(entry.ratingKey ?? "");
          if (!key) continue;

          // Only count full plays (90%+ watched)
          const viewOffset = entry.viewOffset as number | undefined;
          if (viewOffset != null && viewOffset > 0) {
            const duration = entry.duration as number | undefined;
            if (duration && duration > 0 && viewOffset / duration < 0.9) {
              continue;
            }
          }

          const username =
            (entry.accountID != null
              ? accountMap.get(entry.accountID as number)
              : undefined) ?? "Unknown";

          const device = entry.deviceID != null
            ? deviceMap.get(entry.deviceID as number)
            : undefined;

          // The section the play came from: a rating key is unique only
          // within a library, so this places a play whose key two libraries
          // of this server hold.
          const section = entry.librarySectionID;

          entries.push({
            ratingKey: key,
            username,
            watchedAt: entry.viewedAt
              ? new Date((entry.viewedAt as number) * 1000).toISOString()
              : null,
            deviceName: device?.name ?? null,
            platform: device?.platform ?? null,
            ...(section != null && section !== "" ? { librarySectionId: String(section) } : {}),
          });
        }
      }, options?.since, options?.signal);
    } catch (error) {
      // Re-throw so the caller can tell a fetch failure apart from a genuinely
      // empty history. The watch-history sync does a destructive full-replace;
      // swallowing the error here (returning []) made a transient outage wipe
      // all stored history.
      logger.debug("Plex", "Failed to fetch detailed watch history");
      throw error;
    }

    return entries;
  }

  // --- Collection Management ---

  async getCollections(sectionKey: string): Promise<PlexCollection[]> {
    const response = await this.client.get(
      `/library/sections/${sectionKey}/collections`
    );
    return response.data.MediaContainer.Metadata || [];
  }

  async createCollection(
    sectionKey: string,
    title: string,
    machineId: string,
    ratingKeys: string[],
    type: number
  ): Promise<PlexCollection> {
    // Create with the first batch only; the remainder goes through the chunked
    // addCollectionItems (see COLLECTION_ITEM_BATCH_SIZE).
    const firstBatch = ratingKeys.slice(0, COLLECTION_ITEM_BATCH_SIZE);
    const response = await this.client.post("/library/collections", null, {
      params: {
        type,
        title,
        smart: 0,
        sectionId: sectionKey,
        uri: buildCollectionUri(machineId, firstBatch),
      },
    });
    const metadata = response.data.MediaContainer.Metadata;
    const collection: PlexCollection = metadata[0];
    const rest = ratingKeys.slice(COLLECTION_ITEM_BATCH_SIZE);
    if (rest.length > 0 && collection?.ratingKey) {
      await this.addCollectionItems(collection.ratingKey, machineId, rest);
    }
    return collection;
  }

  async getCollectionItems(collectionRatingKey: string): Promise<PlexMetadataItem[]> {
    const response = await this.client.get(
      `/library/collections/${collectionRatingKey}/items`
    );
    return response.data.MediaContainer.Metadata || [];
  }

  async addCollectionItems(
    collectionRatingKey: string,
    machineId: string,
    ratingKeys: string[]
  ): Promise<void> {
    // Chunked — see COLLECTION_ITEM_BATCH_SIZE.
    for (let i = 0; i < ratingKeys.length; i += COLLECTION_ITEM_BATCH_SIZE) {
      const batch = ratingKeys.slice(i, i + COLLECTION_ITEM_BATCH_SIZE);
      await this.client.put(
        `/library/collections/${collectionRatingKey}/items`,
        null,
        { params: { uri: buildCollectionUri(machineId, batch) } }
      );
    }
  }

  async removeCollectionItem(
    collectionRatingKey: string,
    ratingKey: string
  ): Promise<void> {
    await this.client.delete(
      `/library/collections/${collectionRatingKey}/children/${ratingKey}`
    );
  }

  async moveCollectionItem(
    collectionRatingKey: string,
    itemRatingKey: string,
    afterRatingKey?: string
  ): Promise<void> {
    const params: Record<string, string> = {};
    if (afterRatingKey) {
      params.after = afterRatingKey;
    }
    await this.client.put(
      `/library/collections/${collectionRatingKey}/items/${itemRatingKey}/move`,
      null,
      { params }
    );
  }

  /**
   * Set an item's date added (`addedAt.value`, Unix seconds) and lock it
   * (`addedAt.locked=1`) through the section edit endpoint. `type` is Plex's
   * metadata type for the library's stored items: movie 1, episode 4, track 10.
   */
  async setAddedAt(
    sectionKey: string,
    ratingKey: string,
    libraryType: "MOVIE" | "SERIES" | "MUSIC",
    addedAt: Date,
  ): Promise<void> {
    await this.client.put(
      `/library/sections/${encodeURIComponent(sectionKey)}/all`,
      null,
      {
        params: {
          type: PLEX_ITEM_TYPE_BY_LIBRARY[libraryType],
          id: ratingKey,
          "addedAt.value": Math.floor(addedAt.getTime() / 1000),
          "addedAt.locked": 1,
        },
      }
    );
  }

  async deleteCollection(collectionRatingKey: string): Promise<void> {
    await this.client.delete(
      `/library/collections/${collectionRatingKey}`
    );
  }

  async renameCollection(
    sectionKey: string,
    collectionRatingKey: string,
    newTitle: string
  ): Promise<void> {
    await this.client.put(
      `/library/sections/${sectionKey}/all`,
      null,
      {
        params: {
          type: 18,
          id: collectionRatingKey,
          "title.value": newTitle,
          "title.locked": 1,
        },
      }
    );
  }

  async editCollectionSortTitle(
    sectionKey: string,
    collectionRatingKey: string,
    sortTitle: string
  ): Promise<void> {
    await this.client.put(
      `/library/sections/${sectionKey}/all`,
      null,
      {
        params: {
          type: 18,
          id: collectionRatingKey,
          "titleSort.value": sortTitle,
          "titleSort.locked": 1,
        },
      }
    );
  }

  async editCollectionSort(
    collectionRatingKey: string,
    sort: number
  ): Promise<void> {
    await this.client.put(
      `/library/metadata/${collectionRatingKey}/prefs`,
      null,
      {
        params: { collectionSort: sort },
      }
    );
  }

  /**
   * Get the current visibility state for a collection's managed hub.
   */
  async getCollectionVisibility(
    sectionKey: string,
    collectionRatingKey: string
  ): Promise<CollectionVisibility> {
    const response = await this.client.get(
      `/hubs/sections/${sectionKey}/manage`,
      { params: { metadataItemId: collectionRatingKey } }
    );

    const hubs: PlexManagedHub[] = response.data.MediaContainer.Hub || [];
    // Match by identifier format: custom.collection.{sectionKey}.{ratingKey}
    const expectedId = `custom.collection.${sectionKey}.${collectionRatingKey}`;
    const hub = hubs.find((h) => h.identifier === expectedId)
      ?? hubs.find((h) => h.identifier?.endsWith(`.${collectionRatingKey}`));

    if (!hub) {
      return { identifier: null, home: false, shared: false, recommended: false };
    }

    return {
      identifier: hub.identifier,
      home: !!hub.promotedToOwnHome,
      shared: !!hub.promotedToSharedHome,
      recommended: !!hub.promotedToRecommended,
    };
  }

  /**
   * Update a collection's visibility on home screens and library recommended,
   * from its current state: `known` when the caller has just read it (the
   * collection sync reads it to see whether anything changed, and a second
   * read here cost one more request per change), else read from Plex first.
   */
  async updateCollectionVisibility(
    sectionKey: string,
    collectionRatingKey: string,
    home: boolean,
    shared: boolean,
    recommended: boolean,
    known?: CollectionVisibility
  ): Promise<void> {
    const current = known ?? (await this.getCollectionVisibility(sectionKey, collectionRatingKey));
    const wantAny = home || shared || recommended;

    const params = {
      promotedToOwnHome: home ? 1 : 0,
      promotedToSharedHome: shared ? 1 : 0,
      promotedToRecommended: recommended ? 1 : 0,
    };

    if (current.identifier) {
      if (!wantAny) {
        // All promotions disabled — delete the managed hub entirely
        try {
          await this.client.delete(
            `/hubs/sections/${sectionKey}/manage/${current.identifier}`
          );
        } catch {
          // Some Plex versions may not support DELETE on managed hubs;
          // fall back to setting all to 0
          await this.client.put(
            `/hubs/sections/${sectionKey}/manage/${current.identifier}`,
            null,
            { params }
          );
        }
      } else {
        // Update existing hub with desired visibility
        await this.client.put(
          `/hubs/sections/${sectionKey}/manage/${current.identifier}`,
          null,
          { params }
        );
      }
    } else if (wantAny) {
      // No hub exists yet — create one with the desired visibility
      await this.client.post(
        `/hubs/sections/${sectionKey}/manage`,
        null,
        { params: { ...params, metadataItemId: collectionRatingKey } }
      );
    }
    // If no hub exists and we don't want any promotion, nothing to do
  }

  // --- Session Management ---

  async getSessions(): Promise<PlexSession[]> {
    try {
      const response = await this.client.get("/status/sessions");
      const metadata = response.data.MediaContainer?.Metadata || [];

      return metadata.map((item: Record<string, unknown>) => {
        const user = (item.User as Record<string, unknown>) || {};
        const player = (item.Player as Record<string, unknown>) || {};
        const session = (item.Session as Record<string, unknown>) || {};
        const transcode = item.TranscodeSession as Record<string, unknown> | undefined;
        const media = (item.Media as Array<Record<string, unknown>>) || [];
        // A multi-version item (e.g. a movie with both a 1080p and a 4K copy)
        // reports every version here; `selected` marks the one actually being
        // played. Taking media[0] blindly reports the wrong resolution,
        // codec, bitrate and file for those items — which in turn feeds the
        // transcode manager's 4K criterion the wrong resolution.
        const firstMedia = media.find((m) => m.selected) ?? media[0] ?? {};
        const parts = (firstMedia.Part as Array<Record<string, unknown>>) || [];
        const firstPart = parts[0] || {};
        const genreArray = (item.Genre as Array<{ tag: string }>) || [];

        return {
          sessionId: String(session.id ?? item.sessionKey ?? ""),
          ratingKey: item.ratingKey ? String(item.ratingKey) : undefined,
          mediaId: firstMedia.id != null ? String(firstMedia.id) : undefined,
          userId: String(user.id ?? ""),
          username: String(user.title ?? "Unknown"),
          userThumb: String(user.thumb ?? ""),
          title: String(item.title ?? ""),
          parentTitle: item.parentTitle ? String(item.parentTitle) : undefined,
          grandparentTitle: item.grandparentTitle ? String(item.grandparentTitle) : undefined,
          type: String(item.type ?? ""),
          year: item.year as number | undefined,
          ...(item.type === "episode" && {
            seasonNumber: typeof item.parentIndex === "number" ? item.parentIndex : undefined,
            episodeNumber: typeof item.index === "number" ? item.index : undefined,
          }),
          thumb: item.thumb ? String(item.thumb) : undefined,
          art: item.art ? String(item.art) : undefined,
          parentThumb: item.parentThumb ? String(item.parentThumb) : undefined,
          grandparentThumb: item.grandparentThumb ? String(item.grandparentThumb) : undefined,
          summary: item.summary ? String(item.summary) : undefined,
          // Content metadata
          contentRating: item.contentRating ? String(item.contentRating) : undefined,
          studio: item.studio ? String(item.studio) : undefined,
          rating: item.rating as number | undefined,
          ratingImage: item.ratingImage ? String(item.ratingImage) : undefined,
          audienceRating: item.audienceRating as number | undefined,
          audienceRatingImage: item.audienceRatingImage ? String(item.audienceRatingImage) : undefined,
          // Each provider's score, as the sync reads them; a session's metadata
          // may carry the Rating array or only the library source's two.
          ...sessionProviderRatings(item),
          tagline: item.tagline ? String(item.tagline) : undefined,
          genres: genreArray.length > 0 ? genreArray.map(g => g.tag) : undefined,
          // Media dimensions
          mediaWidth: firstMedia.width as number | undefined,
          mediaHeight: firstMedia.height as number | undefined,
          duration: item.duration as number | undefined,
          viewOffset: item.viewOffset as number | undefined,
          // Media details
          videoCodec: firstMedia.videoCodec ? String(firstMedia.videoCodec) : undefined,
          audioCodec: firstMedia.audioCodec ? String(firstMedia.audioCodec) : undefined,
          container: firstMedia.container ? String(firstMedia.container) : undefined,
          bitrate: firstMedia.bitrate as number | undefined,
          aspectRatio: firstMedia.aspectRatio ? String(firstMedia.aspectRatio) : undefined,
          audioChannels: firstMedia.audioChannels as number | undefined,
          videoResolution: firstMedia.videoResolution ? String(firstMedia.videoResolution) : undefined,
          videoProfile: firstMedia.videoProfile ? String(firstMedia.videoProfile) : undefined,
          audioProfile: firstMedia.audioProfile ? String(firstMedia.audioProfile) : undefined,
          optimizedForStreaming: firstMedia.optimizedForStreaming != null ? !!firstMedia.optimizedForStreaming : undefined,
          // File info
          partFile: firstPart.file ? String(firstPart.file) : undefined,
          partSize: firstPart.size as number | undefined,
          player: {
            product: String(player.product ?? ""),
            platform: String(player.platform ?? ""),
            state: String(player.state ?? ""),
            address: String(player.address ?? ""),
            local: !!player.local,
          },
          session: {
            bandwidth: (session.bandwidth as number) ?? 0,
            location: String(session.location ?? ""),
          },
          ...(transcode && {
            transcoding: {
              videoDecision: String(transcode.videoDecision ?? ""),
              audioDecision: String(transcode.audioDecision ?? ""),
              throttled: !!transcode.throttled,
              sourceVideoCodec: transcode.sourceVideoCodec ? String(transcode.sourceVideoCodec) : undefined,
              sourceAudioCodec: transcode.sourceAudioCodec ? String(transcode.sourceAudioCodec) : undefined,
              speed: transcode.speed as number | undefined,
              transcodeHwRequested: transcode.transcodeHwRequested != null ? !!transcode.transcodeHwRequested : undefined,
              // What hardware is *actually* doing the work. transcodeHwRequested
              // only records the request; Plex falls back to software silently.
              hwDecode: transcode.transcodeHwDecoding ? String(transcode.transcodeHwDecoding) : undefined,
              hwEncode: transcode.transcodeHwEncoding ? String(transcode.transcodeHwEncoding) : undefined,
              hwFullPipeline: transcode.transcodeHwFullPipeline != null ? !!transcode.transcodeHwFullPipeline : undefined,
            },
          }),
        } satisfies PlexSession;
      });
    } catch (error) {
      // Propagate — callers distinguish "unreachable" from "no sessions":
      // the enforcer preserves grace-timer/block_new_only snapshots for a
      // server it couldn't reach, and the sessions route reports it as
      // unreachable. Swallowing to [] made every hiccup look like "all
      // streams ended", resetting timers and mass-terminating grandfathered
      // block_new_only streams on recovery.
      logger.debug("Plex", "Failed to fetch sessions", { error: String(error) });
      throw error;
    }
  }

  async terminateSession(sessionId: string, reason: string): Promise<void> {
    await this.client.post("/status/sessions/terminate", null, {
      params: { sessionId, reason },
    });
  }

  async fetchImage(
    path: string,
    options?: { width?: number },
  ): Promise<{ data: Buffer; contentType: string }> {
    const width = options?.width;
    if (width && width > 0) {
      // Plex's photo transcoder resizes server-side (and caches the result), so
      // a grid-sized poster arrives as tens of KB instead of the multi-megabyte
      // original — both the transfer and the local decode shrink by an order of
      // magnitude, which is most of the cost of warming a cold library.
      //
      // A square box with minSize=1 ("scale to fill, overflowing one dimension")
      // guarantees at least `width` on both axes whatever the source aspect
      // ratio, so the local resize never has to upscale. upscale=0 leaves a
      // source smaller than the box untouched rather than blowing it up.
      const params = new URLSearchParams({
        url: path,
        width: String(width),
        height: String(width),
        minSize: "1",
        upscale: "0",
      });
      try {
        const response = await this.client.get(`/photo/:/transcode?${params.toString()}`, {
          responseType: "arraybuffer",
          timeout: 15000,
          ...NO_BREAKER_MARK,
        });
        const contentType = response.headers["content-type"];
        const isImage = typeof contentType !== "string" || contentType.startsWith("image/");
        // A transcoder that answers with an error page or an empty body must not
        // poison the cache — fall through to the original instead.
        if (isImage && response.data?.byteLength > 0) {
          return {
            data: Buffer.from(response.data),
            contentType: typeof contentType === "string" ? contentType : "image/jpeg",
          };
        }
      } catch {
        // Transcoder unavailable or refused (older PMS, disabled transcoder) —
        // fall back to the original path below.
      }
    }

    // Plex stores some artwork — every cast photo — as an absolute URL on
    // another host (`https://metadata-static.plex.tv/…`). The transcoder above
    // fetches those itself; this fallback must not, with the server's client:
    // its `X-Plex-Token` header would go to whatever host the metadata names.
    // Such a URL is fetched with no credential at all.
    if (!isServerRelativePath(path)) {
      return fetchForeignArtwork(path);
    }

    const response = await this.client.get(path, {
      responseType: "arraybuffer",
      timeout: 15000,
      ...NO_BREAKER_MARK,
    });
    const contentType = response.headers["content-type"];
    return {
      data: Buffer.from(response.data),
      contentType: typeof contentType === "string" ? contentType : "image/jpeg",
    };
  }

  // --- Preroll Management ---

  async getPrerollSetting(): Promise<string> {
    const response = await this.client.get("/:/prefs");
    const prefs = response.data?.MediaContainer?.Setting || [];
    const prerollPref = prefs.find((p: { id: string }) => p.id === "CinemaTrailersPrerollID");
    return prerollPref?.value ?? "";
  }

  async setPrerollPath(path: string): Promise<void> {
    await this.client.put("/:/prefs", null, {
      params: { CinemaTrailersPrerollID: path },
    });
  }

  async clearPreroll(): Promise<void> {
    await this.client.put("/:/prefs", null, {
      params: { CinemaTrailersPrerollID: "" },
    });
  }

  async testConnection(): Promise<{ ok: boolean; error?: string; serverName?: string }> {
    try {
      // Asks the server even while it is marked unreachable (see
      // BYPASS_BREAKER), and reports the first failure rather than retrying.
      const response = await this.client.get("/", { ...BYPASS_BREAKER, ...NO_RETRY });
      if (response.data.MediaContainer) {
        return { ok: true, serverName: response.data.MediaContainer.friendlyName };
      }
      // If no MediaContainer, this is probably not a Plex server
      return { ok: false, error: "This does not appear to be a Plex server — no MediaContainer in response" };
    } catch (error) {
      if (axios.isAxiosError(error)) {
        // Check if this might be a Jellyfin/Emby server instead
        if (error.response?.status === 404 || error.response?.status === 302) {
          return { ok: false, error: "This does not appear to be a Plex server — check your server type selection" };
        }
        if (error.code === "ECONNREFUSED") {
          return { ok: false, error: "Connection refused - server may be offline or unreachable from this network" };
        }
        if (error.code === "ENOTFOUND") {
          return { ok: false, error: "DNS lookup failed - hostname could not be resolved" };
        }
        if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") {
          return { ok: false, error: "Connection timed out - server may be unreachable" };
        }
        if (error.code === "ERR_TLS_CERT_ALTNAME_MISMATCH" || error.code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" || error.message?.includes("certificate")) {
          return { ok: false, error: "TLS certificate verification failed - enable 'Skip TLS Verification' if using a self-signed certificate, or set NODE_EXTRA_CA_CERTS for a custom CA" };
        }
        if (error.response?.status === 401) {
          return { ok: false, error: "Authentication failed - invalid access token" };
        }
        return { ok: false, error: error.message };
      }
      return { ok: false, error: String(error) };
    }
  }

  // --- Watchlist ---

  /**
   * The account's plex.tv watchlist as `source://id` GUID strings, or `null`
   * when it could not be fetched.
   *
   * Null rather than an empty set, deliberately: the sync writes every Plex
   * item's `isWatchlisted` from this set, and an empty set is a real answer —
   * "nothing is watchlisted" — that clears the flag. Returning it for a
   * failed fetch would make every plex.tv outage, timeout or expired token
   * clear the flag on every item the sync touches, and with it the "Is
   * Watchlisted" rule/query criterion. The caller carries the stored flags
   * forward instead. An incomplete answer — pages that stop before
   * `totalSize`, an offset the server ignored, a body that is not a
   * MediaContainer — is null for the same reason: a capped page would clear
   * the flag on every item past the cap.
   */
  async getWatchlistGuids(): Promise<Set<string> | null> {
    const guids = new Set<string>();
    let start = 0;
    try {
      for (let page = 0; ; page++) {
        if (page >= WATCHLIST_MAX_PAGES) {
          return watchlistUnknown(`still had items after ${WATCHLIST_MAX_PAGES} pages`);
        }
        const response = await axios.get(
          `${PLEX_METADATA_ORIGIN}/library/sections/watchlist/all`,
          {
            // A redirect off plex.tv continues without the token
            // (`src/lib/http-credentials.ts`).
            ...confineCredentials(PLEX_METADATA_ORIGIN),
            headers: {
              "X-Plex-Token": this.token,
              Accept: "application/json",
            },
            params: {
              "X-Plex-Container-Start": start,
              "X-Plex-Container-Size": WATCHLIST_PAGE_SIZE,
            },
            timeout: 30000,
          }
        );
        // Anything but a MediaContainer (a proxy's HTML page, an error
        // document) is not "nothing is watchlisted".
        const container = response.data?.MediaContainer;
        if (!container || typeof container !== "object") {
          return watchlistUnknown("plex.tv answered without a MediaContainer");
        }
        // A server that ignored the start offset hands back page one again.
        if (typeof container.offset === "number" && container.offset !== start) {
          return watchlistUnknown(`asked for offset ${start}, got ${container.offset}`);
        }
        const items: Array<{ Guid?: Array<{ id?: string }> }> = Array.isArray(container.Metadata)
          ? container.Metadata
          : [];
        for (const item of items) {
          const itemGuids = item?.Guid ?? [];
          for (const guid of itemGuids) {
            if (guid?.id) guids.add(guid.id);
          }
        }
        start += items.length;

        // Same end rule as the history pager: a short page ends the walk only
        // when no total is reported or the total is reached. A page cut short
        // before the total is an incomplete answer, and reading it as complete
        // would clear the flag on every item past the cut.
        const total = typeof container.totalSize === "number" ? container.totalSize : null;
        if (total != null) {
          if (start >= total) return guids;
          if (items.length === 0) {
            return watchlistUnknown(`stopped at ${start} of ${total} items`);
          }
        } else if (items.length < WATCHLIST_PAGE_SIZE) {
          return guids;
        }
      }
    } catch (error) {
      logger.warn("Plex", "Failed to fetch the plex.tv watchlist — stored watchlist flags are kept unchanged this sync", {
        error: error instanceof Error ? error.message : "Unknown error",
      });
      return null;
    }
  }
}
