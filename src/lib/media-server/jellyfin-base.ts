import axios, { type AxiosInstance } from "axios";
import https from "https";
import { NO_BREAKER_MARK, NO_RETRY } from "@/lib/http-retry";
import { ARTIST_MBID_SCHEME, firstMbid } from "@/lib/media/musicbrainz";
import { BYPASS_BREAKER } from "./health-cache";
import { confineCredentials } from "@/lib/http-credentials";
import { instrumentMediaServerClient, normalizeMediaServerUrl } from "./http-instrumentation";
import type { MediaServerClient, MediaServerClientOptions, LibraryItemType } from "./client";
import type {
  MediaSession,
  MediaMetadataItem,
  MediaLibrarySection,
  MediaInfo,
  MediaPart,
  MediaStream,
  MediaTag,
  MediaRole,
  WatchHistoryEntry,
} from "./types";
import type {
  JellyfinItem,
  JellyfinLibrary,
  JellyfinMediaSource,
  JellyfinMediaStream,
  JellyfinSession,
  JellyfinItemsResponse,
} from "@/lib/jellyfin/types";
import { logger } from "@/lib/logger";
import { isPrivateAddress } from "@/lib/media-server/local-address";
import { mapWithConcurrency } from "@/lib/concurrency";
import { normalizeResolutionFromDimensions } from "@/lib/resolution";

/**
 * How many users' play histories `getDetailedWatchHistory` walks at once.
 * Each walk pages the server's whole played set for that user, so a small
 * number keeps a household's scan from crowding the server's own clients.
 */
const USER_HISTORY_CONCURRENCY = 3;

// Fields to request from Jellyfin/Emby /Items endpoint (must be valid ItemFields enum values)
export const ITEM_FIELDS = [
  "Overview",
  "Genres",
  "Studios",
  "ProviderIds",
  "DateCreated",
  "MediaSources",
  "MediaStreams",
  "People",
  "Path",
  "Taglines",
  "OriginalTitle",
].join(",");

function mapLibraryType(collectionType?: string): string | null {
  switch (collectionType) {
    case "movies":
      return "movie";
    case "tvshows":
      return "show";
    case "music":
      return "artist";
    default:
      return null;
  }
}

function mapItemType(type: string): string {
  switch (type) {
    case "Movie":
      return "movie";
    case "Series":
      return "show";
    case "Season":
      return "season";
    case "Episode":
      return "episode";
    case "MusicArtist":
      return "artist";
    case "MusicAlbum":
      return "album";
    case "Audio":
      return "track";
    default:
      return type.toLowerCase();
  }
}

function ticksToMs(ticks?: number): number | undefined {
  if (ticks == null) return undefined;
  return Math.round(ticks / 10000);
}

function isoToEpoch(iso?: string): number | undefined {
  if (!iso) return undefined;
  const ms = new Date(iso).getTime();
  return isNaN(ms) ? undefined : Math.floor(ms / 1000);
}

function isoToDate(iso?: string): string | undefined {
  if (!iso) return undefined;
  return iso.substring(0, 10);
}

function mapStreamType(type: string): number {
  switch (type) {
    case "Video":
      return 1;
    case "Audio":
      return 2;
    case "Subtitle":
      return 3;
    default:
      return 0;
  }
}

/**
 * The path of a session endpoint, with the session id as exactly one segment.
 *
 * Session ids reach here from a request body (the terminate route, which a
 * `streams:write` API key can call), and the request goes out with the
 * server's admin token. Interpolated raw, an id of `../System/Shutdown?x=`
 * would turn "stop this stream" into any admin POST on the server: the URL
 * parser resolves `..` before the request is sent and `?` pushes the rest of
 * the path into the query string. Encoding keeps `/`, `?`, `#` and `%` inside
 * the segment; `.` and `..` are refused because encoding leaves them dot
 * segments.
 */
function sessionPath(sessionId: string, endpoint: "Message" | "Playing/Stop"): string {
  if (sessionId === "" || sessionId === "." || sessionId === "..") {
    throw new Error(`Invalid session id "${sessionId}"`);
  }
  return `/Sessions/${encodeURIComponent(sessionId)}/${endpoint}`;
}

/**
 * Shared base class for Jellyfin and Emby clients.
 * Both APIs are nearly identical (Jellyfin forked from Emby).
 * Subclasses override auth header format and log prefix.
 */
export abstract class JellyfinCompatClient implements MediaServerClient {
  readonly bulkListingIncomplete = false;
  protected readonly baseURL: string;
  protected readonly token: string;
  protected readonly client: AxiosInstance;
  private cachedUserId: string | null = null;

  protected abstract getAuthHeaders(): Record<string, string>;
  protected abstract get logPrefix(): string;

  constructor(
    baseURL: string,
    token: string,
    options?: MediaServerClientOptions
  ) {
    this.baseURL = normalizeMediaServerUrl(baseURL);
    this.token = token;

    const axiosConfig: Record<string, unknown> = {
      baseURL: this.baseURL,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      timeout: 30000,
      // The token stays on this server: no absolute request URL, and no token
      // on a redirect that leaves it (`src/lib/http-credentials.ts`).
      ...confineCredentials(this.baseURL),
    };

    if (options?.skipTlsVerify) {
      axiosConfig.httpsAgent = new https.Agent({ rejectUnauthorized: false });
    }

    this.client = axios.create(axiosConfig);

    instrumentMediaServerClient(this.client, {
      baseURL: this.baseURL,
      logPrefix: () => this.logPrefix,
      // Auth headers added via interceptor — safe because requests only fire
      // after the subclass constructor has completed.
      beforeRequest: (config) => {
        Object.assign(config.headers, this.getAuthHeaders());
      },
    });
  }

  // ----------------------------------------------------------------
  // MediaServerClient implementation
  // ----------------------------------------------------------------

  async testConnection(): Promise<{ ok: boolean; error?: string; serverName?: string }> {
    try {
      // First hit the public endpoint to check connectivity and get server name.
      // Both requests ask the server even while it is marked unreachable (see
      // BYPASS_BREAKER), and report the first failure rather than retrying.
      const publicResponse = await this.client.get("/System/Info/Public", { ...BYPASS_BREAKER, ...NO_RETRY });
      if (!publicResponse.data?.ServerName) {
        return { ok: false, error: `This does not appear to be a ${this.logPrefix} server` };
      }
      const serverName = publicResponse.data.ServerName as string;

      // Now hit an authenticated endpoint to verify the API key is valid
      // /System/Info requires authentication, unlike /System/Info/Public
      try {
        await this.client.get("/System/Info", { ...BYPASS_BREAKER, ...NO_RETRY });
      } catch (authError) {
        if (axios.isAxiosError(authError) && authError.response?.status === 401) {
          return { ok: false, error: "Authentication failed — invalid API key" };
        }
        if (axios.isAxiosError(authError) && authError.response?.status === 403) {
          return { ok: false, error: "Authorization failed — API key does not have admin privileges" };
        }
        throw authError;
      }

      return { ok: true, serverName };
    } catch (error) {
      if (axios.isAxiosError(error)) {
        if (error.code === "ECONNREFUSED")
          return {
            ok: false,
            error: "Connection refused - server may be offline",
          };
        if (error.code === "ENOTFOUND")
          return {
            ok: false,
            error: "DNS lookup failed - hostname could not be resolved",
          };
        if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT")
          return { ok: false, error: "Connection timed out" };
        if (
          error.code === "ERR_TLS_CERT_ALTNAME_MISMATCH" ||
          error.code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
          error.message?.includes("certificate")
        ) {
          return {
            ok: false,
            error:
              "TLS certificate verification failed - enable 'Skip TLS Verification' for self-signed certificates",
          };
        }
        if (error.response?.status === 401)
          return {
            ok: false,
            error: "Authentication failed - invalid API key",
          };
        // 404 on /System/Info/Public likely means this isn't a Jellyfin/Emby server
        if (error.response?.status === 404)
          return {
            ok: false,
            error: `This does not appear to be a ${this.logPrefix} server — check your server type selection`,
          };
        return { ok: false, error: error.message };
      }
      return { ok: false, error: String(error) };
    }
  }

  /**
   * Get the admin/authenticated user's ID. Required for /Items queries.
   * Cached after first call.
   */
  protected async getUserId(): Promise<string> {
    if (this.cachedUserId) return this.cachedUserId;

    // Try /Users/Me first (Jellyfin user access tokens).
    // Emby does not have this endpoint (returns 500 "Unrecognized Guid format"),
    // and Jellyfin API keys return 400. Fall through to /Users on any failure.
    try {
      const response = await this.client.get<{ Id: string }>("/Users/Me");
      this.cachedUserId = response.data.Id;
      return this.cachedUserId;
    } catch {
      // Fall through to /Users list fallback
    }

    // Fallback: list users and pick an administrator. Sort by Id first so the
    // selection is DETERMINISTIC across syncs (otherwise it depends on whatever
    // order the API returns, which can attribute watch history to a different
    // admin run-to-run). A non-admin fallback may have a restricted library
    // view, so warn — it can cause incomplete syncs / wrongful stale deletion.
    const usersRes = await this.client.get<
      Array<{ Id: string; Name: string; Policy?: { IsAdministrator?: boolean } }>
    >("/Users");
    const users = [...(usersRes.data || [])].sort((a, b) => a.Id.localeCompare(b.Id));
    const admin = users.find((u) => u.Policy?.IsAdministrator);
    const selected = admin ?? users[0];
    if (!selected) {
      throw new Error("No users found on server — cannot determine userId for API queries");
    }
    if (admin) {
      logger.debug(this.logPrefix, `Using admin user "${selected.Name}" for API queries (API key auth)`);
    } else {
      logger.warn(this.logPrefix, `No administrator user found; using "${selected.Name}" — library/watch-history queries may be incomplete (restricted view)`);
    }
    this.cachedUserId = selected.Id;
    return this.cachedUserId;
  }

  async getLibraries(): Promise<MediaLibrarySection[]> {
    const response = await this.client.get("/Library/VirtualFolders");
    const folders: JellyfinLibrary[] = response.data || [];
    return folders
      .map((f) => {
        const type = mapLibraryType(f.CollectionType);
        if (!type) return null;
        return {
          key: f.ItemId,
          title: f.Name,
          type,
          agent: "jellyfin",
          scanner: "jellyfin",
        } satisfies MediaLibrarySection;
      })
      .filter((x): x is MediaLibrarySection => x !== null);
  }

  async getLibraryItems(sectionKey: string): Promise<MediaMetadataItem[]> {
    return this.fetchItems(sectionKey, "Movie");
  }

  async getLibraryShows(sectionKey: string): Promise<MediaMetadataItem[]> {
    return this.fetchItems(sectionKey, "Series");
  }

  async getLibraryEpisodes(sectionKey: string): Promise<MediaMetadataItem[]> {
    return this.fetchItems(sectionKey, "Episode");
  }

  async getLibraryTracks(sectionKey: string): Promise<MediaMetadataItem[]> {
    return this.fetchItems(sectionKey, "Audio");
  }

  async getLibraryItemsPage(
    sectionKey: string,
    type: LibraryItemType,
    offset: number,
    limit: number,
  ): Promise<{ items: MediaMetadataItem[]; total: number | null }> {
    const itemTypes = type === "movie" ? "Movie" : type === "episode" ? "Episode" : "Audio";
    const userId = await this.getUserId();

    const response = await this.client.get<JellyfinItemsResponse>(`/Items`, {
      params: {
        UserId: userId,
        ParentId: sectionKey,
        Recursive: true,
        Fields: ITEM_FIELDS,
        EnableUserData: true,
        IncludeItemTypes: itemTypes,
        StartIndex: offset,
        Limit: limit,
      },
      timeout: 120000,
    });

    const items = (response.data.Items || []).map((item) => this.normalizeItem(item));
    // null when the server omits the count, so the caller falls back to the
    // short-page check instead of trusting a bogus total.
    const total =
      typeof response.data.TotalRecordCount === "number"
        ? response.data.TotalRecordCount
        : null;
    return { items, total };
  }

  async getItemMetadata(ratingKey: string): Promise<MediaMetadataItem> {
    const userId = await this.getUserId();
    const response = await this.client.get<JellyfinItem>(
      `/Items/${ratingKey}`,
      {
        params: { UserId: userId, Fields: ITEM_FIELDS },
      }
    );
    return this.normalizeItem(response.data);
  }

  async getPersonExternalIds(personIds: string[]): Promise<Map<string, { tmdbId?: string; imdbId?: string }>> {
    const out = new Map<string, { tmdbId?: string; imdbId?: string }>();
    // The ids travel in the query string, so only ones of the servers' own
    // shape are sent (a GUID, with or without dashes, or Emby's numeric id).
    const ids = [...new Set(personIds)].filter((id) => /^[A-Za-z0-9-]{1,64}$/.test(id));
    if (ids.length === 0) return out;
    const userId = await this.getUserId();
    const response = await this.client.get<{
      Items?: Array<{ Id?: string; ProviderIds?: Record<string, string | null | undefined> }>;
    }>(`/Items`, {
      params: { UserId: userId, Ids: ids.join(","), Fields: "ProviderIds", EnableUserData: false, EnableImages: false },
    });
    for (const item of response.data?.Items ?? []) {
      if (!item?.Id) continue;
      // Provider names differ in case between the two servers and their versions.
      const byName = new Map<string, string>();
      for (const [name, value] of Object.entries(item.ProviderIds ?? {})) {
        if (typeof value === "string" && value.trim()) byName.set(name.toLowerCase(), value.trim());
      }
      out.set(item.Id, { tmdbId: byName.get("tmdb"), imdbId: byName.get("imdb") });
    }
    return out;
  }

  async getWatchHistory(
    ratingKey: string
  ): Promise<WatchHistoryEntry[]> {
    try {
      // Get all users to check per-user play status
      const usersRes = await this.client.get<
        Array<{ Id: string; Name: string }>
      >("/Users");
      const users = usersRes.data || [];

      const entries: WatchHistoryEntry[] = [];

      for (const user of users) {
        try {
          const itemRes = await this.client.get<JellyfinItem>(
            `/Items/${ratingKey}`,
            { params: { UserId: user.Id } }
          );
          const userData = itemRes.data.UserData;
          if (userData && userData.PlayCount > 0) {
            for (let i = 0; i < userData.PlayCount; i++) {
              entries.push({
                username: user.Name,
                watchedAt:
                  i === 0 && userData.LastPlayedDate
                    ? new Date(userData.LastPlayedDate).toISOString()
                    : null,
              });
            }
          }
        } catch {
          // Skip users where we can't access the item
        }
      }

      return entries.sort((a, b) => {
        if (!a.watchedAt && !b.watchedAt) return 0;
        if (!a.watchedAt) return 1;
        if (!b.watchedAt) return -1;
        return (
          new Date(b.watchedAt).getTime() - new Date(a.watchedAt).getTime()
        );
      });
    } catch {
      return [];
    }
  }

  async getDetailedWatchHistory(options?: { signal?: AbortSignal }): Promise<
    Array<{
      ratingKey: string;
      username: string;
      watchedAt: string | null;
      deviceName: string | null;
      platform: string | null;
    }>
  > {
    const entries: Array<{
      ratingKey: string;
      username: string;
      watchedAt: string | null;
      deviceName: string | null;
      platform: string | null;
    }> = [];

    try {
      const signal = options?.signal;
      const usersRes = await this.client.get<
        Array<{ Id: string; Name: string }>
      >("/Users", { signal });
      const users = usersRes.data || [];

      const pageSize = 1000;
      // A few users at a time rather than one after another: each user is a
      // separate walk of the server's played items, and a household of ten
      // would wait for ten in turn. Fails fast — the first transient error
      // stops new users starting and propagates.
      const perUser = await mapWithConcurrency(users, USER_HISTORY_CONCURRENCY, async (user) => {
        const userEntries: typeof entries = [];
        try {
          let startIndex = 0;
          // Page through this user's played items — a single Limit:10000 would
          // hard-truncate users with more than 10k plays.
          while (true) {
            signal?.throwIfAborted();
            const itemsRes = await this.client.get<{
              Items: Array<{
                Id: string;
                UserData?: { PlayCount?: number; LastPlayedDate?: string };
              }>;
            }>(`/Users/${user.Id}/Items`, {
              params: {
                IsPlayed: true,
                Recursive: true,
                Fields: "UserData",
                // Only the types a library stores. Without the filter the scan
                // would also walk every played Series, Season and BoxSet, which
                // can never map to a MediaItem and are dropped on arrival.
                IncludeItemTypes: "Movie,Episode,Audio",
                // Only `Id` and `UserData` are read below. No image tags or
                // blurhashes, and no total count — the paging ends on a short
                // page, so the count query the server runs per page is waste.
                EnableUserData: true,
                EnableImages: false,
                EnableTotalRecordCount: false,
                StartIndex: startIndex,
                Limit: pageSize,
              },
              signal,
            });

            const items = itemsRes.data.Items || [];
            for (const item of items) {
              const playCount = item.UserData?.PlayCount ?? 0;
              if (playCount <= 0) continue;

              for (let i = 0; i < playCount; i++) {
                userEntries.push({
                  ratingKey: item.Id,
                  username: user.Name,
                  watchedAt:
                    i === 0 && item.UserData?.LastPlayedDate
                      ? new Date(item.UserData.LastPlayedDate).toISOString()
                      : null,
                  deviceName: null,
                  platform: null,
                });
              }
            }

            if (items.length < pageSize) break;
            startIndex += pageSize;
          }
        } catch (error) {
          // A user the key cannot read (401/403) or that no longer exists (404)
          // is skipped: that is a permanent condition, and failing the whole
          // scan for it would block every history sync on the server. Anything
          // else — a timeout, a 5xx, a dropped connection mid-page — is
          // transient and must propagate: swallowing it would hand the caller a
          // PARTIAL history that it then commits with a destructive full
          // replace, deleting every play this user's pages never delivered.
          const status = axios.isAxiosError(error) ? error.response?.status : undefined;
          if (status === 401 || status === 403 || status === 404) {
            logger.warn(
              this.logPrefix,
              `Skipping watch history for user "${user.Name}" (HTTP ${status})`,
            );
            return [];
          }
          throw error;
        }
        return userEntries;
      });
      // In the server's user order, whatever order the walks finished in.
      // A loop, not a spread: one user can hold more plays than a call's
      // argument list allows.
      for (const userEntries of perUser) {
        for (const entry of userEntries) entries.push(entry);
      }
    } catch (error) {
      // Re-throw a hard failure (e.g. /Users unreachable) so the caller can
      // skip the destructive full-replace instead of wiping stored history.
      throw error;
    }

    return entries;
  }

  /**
   * The library an item belongs to, as the `ItemId` `getLibraries()` reports
   * for it, or null when no ancestor is a library.
   *
   * Jellyfin/Emby items do not name their library — `BaseItemDto` has no
   * section field, unlike Plex's `librarySectionID` — so without this the
   * incremental sync has no way to place an item it has never stored, and would
   * escalate EVERY new item on these servers to a whole-server sync.
   * `/Items/{id}/Ancestors` walks the parent chain (season → series → library
   * → root); the `CollectionFolder` in it IS the library, and its id is the id
   * `/Library/VirtualFolders` reports as `ItemId`.
   */
  async resolveLibraryKey(ratingKey: string): Promise<string | null> {
    const userId = await this.getUserId();
    const response = await this.client.get<Array<{ Id?: string; Type?: string }>>(
      `/Items/${ratingKey}/Ancestors`,
      { params: { UserId: userId } },
    );
    const ancestors = Array.isArray(response.data) ? response.data : [];
    const library = ancestors.find((a) => a.Type === "CollectionFolder" && a.Id);
    return library?.Id ?? null;
  }

  async getSessions(): Promise<MediaSession[]> {
    try {
      const response =
        await this.client.get<JellyfinSession[]>("/Sessions");
      const sessions = response.data || [];
      return sessions
        .filter((s) => s.NowPlayingItem)
        .map((s) => this.normalizeSession(s));
    } catch (error) {
      // Propagate rather than swallow to [] — see the note in PlexClient
      // .getSessions. Callers treat a throw as "server unreachable this tick"
      // and preserve their per-server state instead of resetting it.
      logger.debug(this.logPrefix, "Failed to fetch sessions", {
        error: String(error),
      });
      throw error;
    }
  }

  /** Push an on-screen message to a client; best-effort. */
  private async sendClientMessage(
    sessionId: string,
    header: string,
    text: string,
    timeoutMs: number,
  ): Promise<void> {
    await this.client.post(sessionPath(sessionId, "Message"), {
      Header: header,
      Text: text,
      TimeoutMs: timeoutMs,
    });
  }

  /** Warn a playing client without stopping it (for warn_then_terminate). */
  async notifySession(sessionId: string, message: string): Promise<void> {
    // Longer timeout than the termination toast: the warning should stay up
    // through the grace period until the stream actually stops.
    await this.sendClientMessage(sessionId, "Notice", message, 60000);
  }

  /**
   * All usernames known to the server (Jellyfin/Emby `/Users`). Lets the
   * excluded-users picker offer offline users, not just whoever happens to be
   * streaming right now.
   */
  async listUsernames(): Promise<string[]> {
    const res = await this.client.get<Array<{ Name?: string }>>("/Users");
    return (res.data ?? [])
      .map((u) => u.Name)
      .filter((n): n is string => typeof n === "string" && n.length > 0);
  }

  async listUserAvatars(): Promise<Array<{ id: string; name: string; avatar: string }>> {
    const res = await this.client.get<Array<{ Name?: string; Id?: string; PrimaryImageTag?: string }>>("/Users");
    return (res.data ?? []).flatMap((u) =>
      u.Name && u.Id && u.PrimaryImageTag && /^[A-Za-z0-9-]+$/.test(u.Id)
        ? [{ id: u.Id, name: u.Name, avatar: `/Users/${u.Id}/Images/Primary?tag=${encodeURIComponent(u.PrimaryImageTag)}` }]
        : [],
    );
  }

  async terminateSession(sessionId: string, reason?: string): Promise<void> {
    // Unlike Plex's terminate endpoint, stopping playback on Jellyfin/Emby
    // carries no reason — the stream just dies. Push the configured message to
    // the client first so the user sees why. Best-effort: a client that can't
    // display messages must not prevent the termination itself. TimeoutMs
    // outlives the stop so the message stays up after playback ends.
    if (reason) {
      try {
        await this.sendClientMessage(sessionId, "Playback stopped", reason, 15000);
      } catch (error) {
        logger.debug(this.logPrefix, "Could not send termination message", {
          error: String(error),
        });
      }
    }

    await this.client.post(sessionPath(sessionId, "Playing/Stop"));
  }

  async fetchImage(
    path: string,
    options?: { width?: number },
  ): Promise<{ data: Buffer; contentType: string }> {
    // Use the internal axios client (fixed baseURL + auth headers) to avoid SSRF.
    // Only accept relative paths starting with "/".
    const base = path.startsWith("/") ? path : `/Items/${path}/Images/Primary`;
    // Jellyfin/Emby resize server-side when asked, so request the size we are
    // actually going to store rather than pulling the full-resolution original.
    // `maxWidth` only ever shrinks — a source narrower than the hint comes back
    // untouched, which is what the local `withoutEnlargement` resize expects.
    const width = options?.width;
    const relativePath =
      width && width > 0 ? `${base}${base.includes("?") ? "&" : "?"}maxWidth=${width}` : base;
    const response = await this.client.get(relativePath, {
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

  // ----------------------------------------------------------------
  // Internal helpers
  // ----------------------------------------------------------------

  private async fetchItems(
    parentId: string,
    itemTypes?: string
  ): Promise<MediaMetadataItem[]> {
    const userId = await this.getUserId();
    const params: Record<string, string | number | boolean> = {
      UserId: userId,
      ParentId: parentId,
      Recursive: true,
      Fields: ITEM_FIELDS,
      EnableUserData: true,
    };
    if (itemTypes) params.IncludeItemTypes = itemTypes;

    const items: JellyfinItem[] = [];
    let startIndex = 0;
    const pageSize = 500;

    while (true) {
      const response = await this.client.get<JellyfinItemsResponse>(
        `/Items`,
        {
          params: { ...params, StartIndex: startIndex, Limit: pageSize },
          timeout: 120000, // 2 minutes for large library fetches
        }
      );
      const page = response.data.Items || [];
      items.push(...page);
      if (page.length < pageSize) break;
      startIndex += pageSize;
    }

    return items.map((item) => this.normalizeItem(item));
  }

  // ----------------------------------------------------------------
  // Normalization — Jellyfin → Plex-compatible shapes
  // ----------------------------------------------------------------

  protected normalizeItem(item: JellyfinItem): MediaMetadataItem {
    const guids: Array<{ id: string }> = [];
    if (item.ProviderIds) {
      // Case-insensitive lookup — Emby/Jellyfin may use different casing
      const providers = new Map(
        Object.entries(item.ProviderIds).map(([k, v]) => [k.toLowerCase(), v])
      );
      const tmdb = providers.get("tmdb");
      const tvdb = providers.get("tvdb");
      const imdb = providers.get("imdb");
      if (tmdb) guids.push({ id: `tmdb://${tmdb}` });
      if (tvdb) guids.push({ id: `tvdb://${tvdb}` });
      if (imdb) guids.push({ id: `imdb://${imdb}` });
      // Music: the track's own MusicBrainz id, and its (album) artist's — the
      // id Lidarr keys artists by (see src/lib/sync/artist-mbid.ts).
      const trackMbid = firstMbid(providers.get("musicbrainztrack") ?? providers.get("musicbrainzrecording"));
      if (trackMbid) guids.push({ id: `mbid://${trackMbid}` });
      const artistMbid = firstMbid(providers.get("musicbrainzalbumartist") ?? providers.get("musicbrainzartist"));
      if (artistMbid) guids.push({ id: `${ARTIST_MBID_SCHEME}://${artistMbid}` });
    }

    const genreSource =
      item.GenreItems ?? item.Genres?.map((g) => ({ Name: g, Id: "" })) ?? [];
    const genres: MediaTag[] = genreSource.map((g) => ({ tag: g.Name }));

    const people = item.People ?? [];
    const personThumb = (p: { Id?: string; PrimaryImageTag?: string }) =>
      p.Id && p.PrimaryImageTag ? `/Items/${p.Id}/Images/Primary` : undefined;
    // `personId` is the person item's id on this server: the identity the
    // credits are keyed by (`personSourceKey`). An episode lists its guest
    // stars under their own type, after the cast.
    const roles: MediaRole[] = people
      .filter((p) => p.Type === "Actor" || p.Type === "GuestStar")
      .map((p) => ({
        tag: p.Name,
        role: p.Role ?? "",
        thumb: personThumb(p),
        personId: p.Id,
      }));
    const directors: MediaTag[] = people
      .filter((p) => p.Type === "Director")
      .map((p) => ({ tag: p.Name, thumb: personThumb(p), personId: p.Id }));
    const writers: MediaTag[] = people
      .filter((p) => p.Type === "Writer")
      .map((p) => ({ tag: p.Name, thumb: personThumb(p), personId: p.Id }));

    const media: MediaInfo[] | undefined = item.MediaSources?.map((src) =>
      this.normalizeMediaSource(src)
    );

    const thumb = item.ImageTags?.Primary
      ? `/Items/${item.Id}/Images/Primary`
      : undefined;
    const art =
      item.ParentBackdropImageTags?.length && item.SeriesId
        ? `/Items/${item.SeriesId}/Images/Backdrop`
        : item.ImageTags?.Primary
          ? `/Items/${item.Id}/Images/Backdrop`
          : undefined;

    return {
      ratingKey: item.Id,
      key: `/Items/${item.Id}`,
      type: mapItemType(item.Type),
      title: item.Name,
      year: item.ProductionYear,
      summary: item.Overview,
      tagline: item.Tagline,
      studio: item.Studios?.[0]?.Name,
      contentRating: item.OfficialRating,
      rating: item.CommunityRating,
      audienceRating:
        item.CriticRating != null ? item.CriticRating / 10 : undefined,
      thumb,
      art,
      duration: ticksToMs(item.RunTimeTicks),
      originallyAvailableAt: isoToDate(item.PremiereDate),
      addedAt: isoToEpoch(item.DateCreated),
      viewCount: item.UserData?.PlayCount,
      lastViewedAt: isoToEpoch(item.UserData?.LastPlayedDate),
      isWatchlisted: item.UserData?.IsFavorite ?? false,
      // Episode/Season context (also covers Music: Album → parentTitle, Artist → grandparentTitle)
      parentTitle: item.SeasonName ?? item.Album,
      parentRatingKey: item.SeasonId ?? item.AlbumId,
      parentIndex: item.ParentIndexNumber,
      grandparentTitle: item.SeriesName ?? item.AlbumArtist,
      grandparentRatingKey: item.SeriesId ?? item.AlbumArtists?.[0]?.Id,
      parentThumb: item.SeasonId
        ? `/Items/${item.SeasonId}/Images/Primary`
        : item.AlbumId
          ? `/Items/${item.AlbumId}/Images/Primary`
          : undefined,
      grandparentThumb:
        item.SeriesId && item.SeriesPrimaryImageTag
          ? `/Items/${item.SeriesId}/Images/Primary`
          : item.AlbumArtists?.[0]?.Id
            ? `/Items/${item.AlbumArtists[0].Id}/Images/Primary`
            : undefined,
      index: item.IndexNumber,
      titleSort: item.SortName,
      // Nested objects
      Media: media,
      Genre: genres.length > 0 ? genres : undefined,
      Director: directors.length > 0 ? directors : undefined,
      Writer: writers.length > 0 ? writers : undefined,
      Role: roles.length > 0 ? roles : undefined,
      Guid: guids.length > 0 ? guids : undefined,
    } satisfies MediaMetadataItem;
  }

  private normalizeMediaSource(src: JellyfinMediaSource): MediaInfo {
    const streams: MediaStream[] = (src.MediaStreams ?? []).map((s) =>
      this.normalizeStream(s)
    );

    const videoStream = src.MediaStreams?.find((s) => s.Type === "Video");
    const audioStream = src.MediaStreams?.find((s) => s.Type === "Audio");

    const part: MediaPart = {
      id: 0,
      key: "",
      file: src.Path,
      size: src.Size,
      container: src.Container,
      duration: ticksToMs(src.RunTimeTicks),
      Stream: streams,
    };

    return {
      id: 0,
      sourceId: src.Id,
      title: src.Name,
      duration: ticksToMs(src.RunTimeTicks),
      bitrate: src.Bitrate ? Math.round(src.Bitrate / 1000) : undefined,
      width: videoStream?.Width,
      height: videoStream?.Height,
      videoCodec: videoStream?.Codec,
      videoResolution: normalizeResolutionFromDimensions(
        videoStream?.Width,
        videoStream?.Height
      ),
      videoProfile: videoStream?.Profile,
      audioCodec: audioStream?.Codec,
      audioChannels: audioStream?.Channels,
      container: src.Container,
      Part: [part],
    } satisfies MediaInfo;
  }

  private normalizeStream(s: JellyfinMediaStream): MediaStream {
    const hasDovi =
      s.DvProfile != null ||
      s.RpuPresentFlag === 1 ||
      s.BlPresentFlag === 1 ||
      s.ElPresentFlag === 1;

    return {
      id: s.Index,
      index: s.Index,
      streamType: mapStreamType(s.Type),
      codec: s.Codec,
      profile: s.Profile,
      level: s.Level,
      bitrate: s.BitRate ? Math.round(s.BitRate / 1000) : undefined,
      default: s.IsDefault,
      displayTitle: s.DisplayTitle,
      language: s.Language,
      title: s.Title,
      // Video
      width: s.Width,
      height: s.Height,
      frameRate: s.RealFrameRate ?? s.AverageFrameRate,
      bitDepth: s.BitDepth,
      pixelFormat: s.PixelFormat,
      videoRange: s.VideoRange,
      videoRangeType: s.VideoRangeType,
      colorPrimaries: s.ColorPrimaries,
      colorSpace: s.ColorSpace,
      colorTrc: s.ColorTransfer,
      chromaSubsampling: s.ChromaSubsampling,
      anamorphic: s.IsAnamorphic ? "1" : undefined,
      scanType:
        s.IsInterlaced === true
          ? "interlaced"
          : s.IsInterlaced === false
            ? "progressive"
            : undefined,
      // Dolby Vision details
      DOVIPresent: hasDovi || undefined,
      DOVIProfile: s.DvProfile,
      DOVILevel: s.DvLevel,
      DOVIBLCompatID: s.DvBlSignalCompatibilityId,
      DOVIRPUPresent: s.RpuPresentFlag === 1 || undefined,
      DOVIELPresent: s.ElPresentFlag === 1 || undefined,
      DOVIBLPresent: s.BlPresentFlag === 1 || undefined,
      DOVIVersion:
        s.VideoDoViTitle ??
        (s.DvVersionMajor != null
          ? `${s.DvVersionMajor}.${s.DvVersionMinor ?? 0}`
          : undefined),
      // HDR10+
      HDR10PlusPresent: s.Hdr10PlusPresentFlag ?? undefined,
      // Audio
      channels: s.Channels,
      samplingRate: s.SampleRate,
      audioChannelLayout: s.ChannelLayout,
      audioSpatialFormat:
        s.AudioSpatialFormat && s.AudioSpatialFormat !== "None"
          ? s.AudioSpatialFormat
          : undefined,
      // Subtitle
      forced: s.IsForced,
    } satisfies MediaStream;
  }

  private normalizeSession(s: JellyfinSession): MediaSession {
    const item = s.NowPlayingItem!;
    const playState = s.PlayState;
    const transcoding = s.TranscodingInfo;
    // Source dimensions of the file being played (NOT TranscodingInfo's
    // Width/Height, which is the transcode *output*). The transcode manager's
    // "4K Transcoding" criterion reads these — without them every
    // Jellyfin/Emby session looks sub-4K and the criterion never fires.
    //
    // Read them off the item itself: SessionManager builds NowPlayingItem with
    // ItemFields.MediaSources and .MediaStreams explicitly removed, so the
    // per-stream dimensions are never present here however the item looks
    // elsewhere in the API. Width/Height survive that trim. The MediaSources
    // path stays as a fallback for servers that do include it.
    const sourceVideoStream = item.MediaSources?.[0]?.MediaStreams?.find(
      (stream) => stream.Type === "Video",
    );
    const mediaWidth = item.Width ?? sourceVideoStream?.Width;
    const mediaHeight = item.Height ?? sourceVideoStream?.Height;
    // Music (item Type "Audio") has no video track, so a non-direct video
    // decision from TranscodingInfo is meaningless for it.
    const hasVideoContent = item.Type !== "Audio";
    const isLocal = isPrivateAddress(s.RemoteEndPoint);

    return {
      sessionId: s.Id,
      ratingKey: item.Id,
      userId: s.UserId,
      username: s.UserName,
      userThumb: "",
      title: item.Name,
      // Album/AlbumArtist for music, as normalizeItem maps them — without the
      // fallback a played track carries no artist or album.
      parentTitle: item.SeasonName ?? item.Album,
      grandparentTitle: item.SeriesName ?? item.AlbumArtist,
      type: mapItemType(item.Type),
      year: item.ProductionYear,
      ...(item.Type === "Episode" && {
        seasonNumber: item.ParentIndexNumber,
        episodeNumber: item.IndexNumber,
      }),
      thumb: item.ImageTags?.Primary
        ? `/Items/${item.Id}/Images/Primary`
        : undefined,
      grandparentThumb:
        item.SeriesId && item.SeriesPrimaryImageTag
          ? `/Items/${item.SeriesId}/Images/Primary`
          : undefined,
      duration: ticksToMs(item.RunTimeTicks),
      viewOffset: ticksToMs(playState?.PositionTicks),
      mediaWidth,
      mediaHeight,
      player: {
        product: s.Client,
        platform: s.DeviceName,
        state: playState?.IsPaused ? "paused" : "playing",
        address: s.RemoteEndPoint ?? "",
        // Jellyfin/Emby have no `local` flag, so infer it from the client's
        // address. RemoteEndPoint is populated for LAN clients too, so its
        // mere presence says nothing — testing for truthiness would mark every
        // session as WAN and make "Remote Transcoding" match all of them.
        local: isLocal,
      },
      session: {
        bandwidth: 0,
        location: isLocal ? "lan" : "wan",
      },
      ...(transcoding && {
        transcoding: {
          // IsVideoDirect = IsCopyCodec(OutputVideoCodec), and for an
          // audio-only job (music) OutputVideoCodec is null → IsVideoDirect is
          // false. Mapping that straight to "transcode" would report every music
          // transcode as a VIDEO transcode, so "Video Transcoding" would
          // terminate audio-only streams. There is no video to transcode when
          // the item carries none, so force "copy" for audio items.
          videoDecision:
            !hasVideoContent || transcoding.IsVideoDirect ? "copy" : "transcode",
          audioDecision: transcoding.IsAudioDirect ? "copy" : "transcode",
          throttled: false,
          // Jellyfin/Emby report no transcode SPEED (CompletionPercentage is a
          // progress %, not a rate), so leave it unset rather than fabricating
          // "1.0x" — a made-up value the UI would show as if measured and that
          // would defeat the below-realtime warning. HardwareAccelerationType
          // is likewise omitted: it is the server's CONFIGURED accel, reported
          // even when a job silently falls back to software, so it cannot prove
          // a given stream is hardware-accelerated (see hardware-transcode.ts).
        },
      }),
    } satisfies MediaSession;
  }
}
