import { describe, it, expect, beforeEach, vi } from "vitest";
import type { AxiosRequestConfig } from "axios";

const { mockAxiosCreate, requestInterceptors } = vi.hoisted(() => {
  const requestInterceptors: Array<(config: AxiosRequestConfig) => unknown> = [];
  const fakeClient = {
    get: vi.fn(),
    post: vi.fn(),
    interceptors: {
      request: {
        use: vi.fn((onFulfilled: (config: AxiosRequestConfig) => unknown) => {
          requestInterceptors.push(onFulfilled);
        }),
      },
      response: {
        use: vi.fn(),
      },
    },
  };
  return {
    mockAxiosCreate: vi.fn(() => fakeClient),
    requestInterceptors,
  };
});

vi.mock("axios", () => {
  return {
    default: {
      create: mockAxiosCreate,
      isAxiosError: vi.fn(() => false),
    },
  };
});

vi.mock("@/lib/http-retry", () => ({
  configureRetry: vi.fn(),
  NO_RETRY: { __noRetry: true },
  NO_BREAKER_MARK: { __noBreakerMark: true },
}));

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/media-server/health-cache", () => ({
  isUnreachable: vi.fn(() => false),
  markUnreachable: vi.fn(),
  clearUnreachable: vi.fn(),
  getLastFailureMessage: vi.fn(() => undefined),
  ServerUnreachableError: class ServerUnreachableError extends Error {},
}));

import https from "https";
import axios from "axios";
import { JellyfinClient } from "@/lib/jellyfin/client";

/** Recognises the axios-shaped errors these tests throw, as the real guard would. */
const realisticIsAxiosError = (e: unknown) => !!(e as { isAxiosError?: boolean } | null)?.isAxiosError;

describe("JellyfinClient", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps implementations, so a test that swaps this one in
    // must not leak it into the next.
    vi.mocked(axios.isAxiosError).mockImplementation(() => false);
    requestInterceptors.length = 0;
  });

  it("constructs and creates an axios client with the trimmed base URL", () => {
    const client = new JellyfinClient("http://jellyfin:8096/", "jf-token");
    expect(client).toBeInstanceOf(JellyfinClient);
    expect(mockAxiosCreate).toHaveBeenCalledTimes(1);
    const config = (mockAxiosCreate.mock.calls[0] as unknown[])[0] as { baseURL: string };
    // Trailing slashes are stripped by the base constructor.
    expect(config.baseURL).toBe("http://jellyfin:8096");
  });

  it("passes the MediaBrowser auth header via the request interceptor", () => {
    new JellyfinClient("http://jellyfin:8096", "jf-token");

    // The base constructor registers a request interceptor that calls getAuthHeaders().
    expect(requestInterceptors.length).toBe(1);
    const config = { headers: {} as Record<string, string> };
    requestInterceptors[0](config);

    expect(config.headers.Authorization).toBe(
      'MediaBrowser Client="Librariarr", Device="Server", DeviceId="librariarr", Version="1.0.0", Token="jf-token"',
    );
  });

  it("does not create a TLS-skipping agent by default", () => {
    new JellyfinClient("http://jellyfin:8096", "jf-token");
    const config = (mockAxiosCreate.mock.calls[0] as unknown[])[0] as { httpsAgent?: unknown };
    expect(config.httpsAgent).toBeUndefined();
  });

  it("configures a TLS-skipping agent when skipTlsVerify is set", () => {
    new JellyfinClient("https://jellyfin:8096", "jf-token", { skipTlsVerify: true });
    const config = (mockAxiosCreate.mock.calls[0] as unknown[])[0] as { httpsAgent?: unknown };
    expect(config.httpsAgent).toBeInstanceOf(https.Agent);
    expect((config.httpsAgent as https.Agent).options.rejectUnauthorized).toBe(false);
  });

  it("uses 'Jellyfin' as the log prefix via the request debug log", async () => {
    const { logger } = await import("@/lib/logger");
    new JellyfinClient("http://jellyfin:8096", "jf-token");

    requestInterceptors[0]({ headers: {}, method: "get", url: "/Items" });
    expect(logger.debug).toHaveBeenCalledWith("Jellyfin", "GET /Items");
  });

  describe("fetchImage", () => {
    function newClient() {
      const client = new JellyfinClient("http://jellyfin:8096", "jf-token");
      const axiosClient = mockAxiosCreate.mock.results[0].value as { get: ReturnType<typeof vi.fn> };
      axiosClient.get.mockResolvedValue({
        data: Buffer.from("image-data"),
        headers: { "content-type": "image/jpeg" },
      });
      return { client, axiosClient };
    }

    it("requests the bare image path when no width is given", async () => {
      const { client, axiosClient } = newClient();
      await client.fetchImage("/Items/abc/Images/Primary");
      expect(axiosClient.get.mock.calls[0][0]).toBe("/Items/abc/Images/Primary");
    });

    // The breaker is shared with the job worker: a slow poster must not mark
    // the server down for a sync that is reaching it fine.
    it("does not let an artwork failure mark the server unreachable", async () => {
      const { client, axiosClient } = newClient();
      await client.fetchImage("/Items/abc/Images/Primary", { width: 400 });
      expect(axiosClient.get.mock.calls[0][1]).toMatchObject({ __noBreakerMark: true });
    });

    it("asks the server to resize when a width is given", async () => {
      // maxWidth only ever shrinks, so a source narrower than the hint comes
      // back untouched — exactly what the local withoutEnlargement resize wants.
      const { client, axiosClient } = newClient();
      await client.fetchImage("/Items/abc/Images/Primary", { width: 400 });
      expect(axiosClient.get.mock.calls[0][0]).toBe("/Items/abc/Images/Primary?maxWidth=400");
    });

    it("appends to a path that already carries a query string", async () => {
      const { client, axiosClient } = newClient();
      await client.fetchImage("/Items/abc/Images/Primary?tag=xyz", { width: 640 });
      expect(axiosClient.get.mock.calls[0][0]).toBe("/Items/abc/Images/Primary?tag=xyz&maxWidth=640");
    });

    it("still normalises a bare item id into an image path", async () => {
      const { client, axiosClient } = newClient();
      await client.fetchImage("abc", { width: 400 });
      expect(axiosClient.get.mock.calls[0][0]).toBe("/Items/abc/Images/Primary?maxWidth=400");
    });
  });

  describe("getSessions", () => {
    function makeClientWithSessions(sessions: unknown[]) {
      const client = new JellyfinClient("http://jellyfin:8096", "jf-token");
      const axiosClient = mockAxiosCreate.mock.results[0].value as { get: ReturnType<typeof vi.fn> };
      axiosClient.get.mockResolvedValue({ data: sessions });
      return client;
    }

    // The shape a real server returns: SessionManager strips MediaSources and
    // MediaStreams from NowPlayingItem, leaving Width/Height as the only
    // source dimensions available. Reading the stripped fields left every
    // session looking sub-4K, so the "4K Transcoding" criterion never fired.
    it("reports the source resolution from the item's own Width/Height", async () => {
      const client = makeClientWithSessions([
        {
          Id: "sess1",
          UserId: "u1",
          UserName: "bob",
          Client: "Jellyfin Web",
          DeviceName: "Chrome",
          NowPlayingItem: {
            Id: "item1",
            Name: "Movie",
            Type: "Movie",
            Width: 3840,
            Height: 2160,
            // No MediaSources — the server does not send them here.
          },
          PlayState: { IsPaused: false, CanSeek: true },
          TranscodingInfo: { IsVideoDirect: true, IsAudioDirect: false },
        },
      ]);

      const sessions = await client.getSessions();

      expect(sessions).toHaveLength(1);
      expect(sessions[0].mediaWidth).toBe(3840);
      expect(sessions[0].mediaHeight).toBe(2160);
      // Video direct-streams, audio is re-encoded.
      expect(sessions[0].transcoding?.videoDecision).toBe("copy");
      expect(sessions[0].transcoding?.audioDecision).toBe("transcode");
    });

    it("carries an episode's season and episode numbers, so it can be named by show and SxxExx", async () => {
      const client = makeClientWithSessions([
        {
          Id: "sess-ep",
          UserId: "u1",
          UserName: "bob",
          Client: "Jellyfin Web",
          DeviceName: "Chrome",
          NowPlayingItem: {
            Id: "ep1",
            Name: "Pilot",
            Type: "Episode",
            SeriesName: "Breaking Bad",
            SeasonName: "Season 1",
            ParentIndexNumber: 1,
            IndexNumber: 1,
          },
          PlayState: { IsPaused: false, CanSeek: true },
        },
      ]);

      const [session] = await client.getSessions();

      expect(session).toMatchObject({
        type: "episode",
        title: "Pilot",
        grandparentTitle: "Breaking Bad",
        seasonNumber: 1,
        episodeNumber: 1,
      });
    });

    it("falls back to the media stream dimensions when a server does send them", async () => {
      const client = makeClientWithSessions([
        {
          Id: "sess1b",
          UserId: "u1",
          UserName: "bob",
          Client: "Jellyfin Web",
          DeviceName: "Chrome",
          NowPlayingItem: {
            Id: "item1",
            Name: "Movie",
            Type: "Movie",
            MediaSources: [
              {
                Id: "src1",
                Name: "src",
                MediaStreams: [
                  { Type: "Audio", Codec: "truehd", Channels: 8 },
                  { Type: "Video", Codec: "hevc", Width: 3840, Height: 2160 },
                ],
              },
            ],
          },
          PlayState: { IsPaused: false, CanSeek: true },
        },
      ]);

      const sessions = await client.getSessions();

      expect(sessions[0].mediaWidth).toBe(3840);
      expect(sessions[0].mediaHeight).toBe(2160);
    });

    // Jellyfin has no `local` flag; RemoteEndPoint is populated for LAN
    // clients too, so its mere presence must not mean "remote" — that marked
    // every session WAN and made "Remote Transcoding" match all of them.
    it("classifies a LAN client as local", async () => {
      const client = makeClientWithSessions([
        {
          Id: "sess-lan",
          UserId: "u1",
          UserName: "bob",
          Client: "Jellyfin Web",
          DeviceName: "Chrome",
          NowPlayingItem: { Id: "i", Name: "Movie", Type: "Movie" },
          PlayState: { IsPaused: false, CanSeek: true },
          RemoteEndPoint: "192.168.1.50:54321",
        },
      ]);

      const sessions = await client.getSessions();

      expect(sessions[0].player.local).toBe(true);
      expect(sessions[0].player.address).toBe("192.168.1.50:54321");
      expect(sessions[0].session.location).toBe("lan");
    });

    it("classifies a public client as remote", async () => {
      const client = makeClientWithSessions([
        {
          Id: "sess-wan",
          UserId: "u1",
          UserName: "bob",
          Client: "Jellyfin Web",
          DeviceName: "Chrome",
          NowPlayingItem: { Id: "i", Name: "Movie", Type: "Movie" },
          PlayState: { IsPaused: false, CanSeek: true },
          RemoteEndPoint: "203.0.113.9:44100",
        },
      ]);

      const sessions = await client.getSessions();

      expect(sessions[0].player.local).toBe(false);
      expect(sessions[0].session.location).toBe("wan");
    });

    // HardwareAccelerationType is the server's CONFIGURED accel (reported even
    // when a job falls back to software), so it is not a per-job HW signal and
    // is intentionally not captured. HW detection is Plex-only.
    it("does not populate per-job HW fields from Jellyfin", async () => {
      const client = makeClientWithSessions([
        {
          Id: "sess-hw",
          UserId: "u1",
          UserName: "bob",
          Client: "Jellyfin Web",
          DeviceName: "Chrome",
          NowPlayingItem: { Id: "i", Name: "Movie", Type: "Movie" },
          PlayState: { IsPaused: false, CanSeek: true },
          TranscodingInfo: {
            IsVideoDirect: false,
            IsAudioDirect: true,
            HardwareAccelerationType: "qsv",
          },
        },
      ]);

      const sessions = await client.getSessions();

      expect(sessions[0].transcoding?.hwEncode).toBeUndefined();
      expect(sessions[0].transcoding?.hwDecode).toBeUndefined();
      // No fabricated speed either — Jellyfin reports none.
      expect(sessions[0].transcoding?.speed).toBeUndefined();
    });

    it("does not report an audio-only (music) transcode as a video transcode", async () => {
      // Jellyfin sets IsVideoDirect=false for a music transcode (there is no
      // video), which must NOT surface as videoDecision "transcode" or the
      // "Video Transcoding" criterion would kill music streams.
      const client = makeClientWithSessions([
        {
          Id: "sess-music",
          UserId: "u1",
          UserName: "bob",
          Client: "Jellyfin Web",
          DeviceName: "Chrome",
          NowPlayingItem: { Id: "trk", Name: "Song", Type: "Audio" },
          PlayState: { IsPaused: false, CanSeek: true },
          TranscodingInfo: { IsVideoDirect: false, IsAudioDirect: false },
        },
      ]);

      const sessions = await client.getSessions();

      expect(sessions[0].type).toBe("track");
      expect(sessions[0].transcoding?.videoDecision).toBe("copy");
      expect(sessions[0].transcoding?.audioDecision).toBe("transcode");
    });

    it("still reports a real video transcode as a video transcode", async () => {
      const client = makeClientWithSessions([
        {
          Id: "sess-vid",
          UserId: "u1",
          UserName: "bob",
          Client: "Jellyfin Web",
          DeviceName: "Chrome",
          NowPlayingItem: { Id: "m", Name: "Movie", Type: "Movie" },
          PlayState: { IsPaused: false, CanSeek: true },
          TranscodingInfo: { IsVideoDirect: false, IsAudioDirect: true },
        },
      ]);

      const sessions = await client.getSessions();

      expect(sessions[0].transcoding?.videoDecision).toBe("transcode");
      expect(sessions[0].transcoding?.audioDecision).toBe("copy");
    });

    it("leaves the resolution undefined when the item carries no video stream", async () => {
      const client = makeClientWithSessions([
        {
          Id: "sess2",
          UserId: "u1",
          UserName: "bob",
          Client: "Jellyfin Web",
          DeviceName: "Chrome",
          NowPlayingItem: { Id: "item2", Name: "Track", Type: "Audio" },
          PlayState: { IsPaused: false, CanSeek: true },
        },
      ]);

      const sessions = await client.getSessions();

      expect(sessions[0].mediaWidth).toBeUndefined();
      expect(sessions[0].mediaHeight).toBeUndefined();
    });
  });

  describe("terminateSession", () => {
    function axiosClient() {
      new JellyfinClient("http://jellyfin:8096", "jf-token");
      return mockAxiosCreate.mock.results[0].value as { post: ReturnType<typeof vi.fn> };
    }

    // Stopping playback carries no reason on Jellyfin/Emby, so the configured
    // message has to be pushed separately or the user never sees it.
    it("shows the reason to the client before stopping playback", async () => {
      const post = axiosClient().post;
      post.mockResolvedValue({ data: {} });
      const client = new JellyfinClient("http://jellyfin:8096", "jf-token");

      await client.terminateSession("sess1", "Server is in maintenance mode.");

      expect(post).toHaveBeenNthCalledWith(1, "/Sessions/sess1/Message", {
        Header: "Playback stopped",
        Text: "Server is in maintenance mode.",
        TimeoutMs: 15000,
      });
      expect(post).toHaveBeenNthCalledWith(2, "/Sessions/sess1/Playing/Stop");
    });

    it("still stops playback when the client cannot display a message", async () => {
      const post = axiosClient().post;
      post.mockRejectedValueOnce(new Error("client does not support messages"));
      post.mockResolvedValue({ data: {} });
      const client = new JellyfinClient("http://jellyfin:8096", "jf-token");

      await client.terminateSession("sess1", "Bye");

      expect(post).toHaveBeenLastCalledWith("/Sessions/sess1/Playing/Stop");
    });

    it("skips the message when no reason is given", async () => {
      const post = axiosClient().post;
      post.mockResolvedValue({ data: {} });
      const client = new JellyfinClient("http://jellyfin:8096", "jf-token");

      await client.terminateSession("sess1", "");

      expect(post).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledWith("/Sessions/sess1/Playing/Stop");
    });

    // These requests carry the admin token. A raw `../System/Shutdown?x=` would
    // resolve to POST /System/Shutdown once the URL parser removes the `..`.
    it("keeps a hostile session id inside one path segment", async () => {
      const post = axiosClient().post;
      post.mockResolvedValue({ data: {} });
      const client = new JellyfinClient("http://jellyfin:8096", "jf-token");

      await client.terminateSession("../System/Shutdown?x=", "Bye");

      const paths = post.mock.calls.map(([path]) => path as string);
      expect(paths).toEqual([
        "/Sessions/..%2FSystem%2FShutdown%3Fx%3D/Message",
        "/Sessions/..%2FSystem%2FShutdown%3Fx%3D/Playing/Stop",
      ]);
      for (const path of paths) {
        const resolved = new URL(path, "http://jellyfin:8096");
        expect(resolved.pathname.startsWith("/Sessions/")).toBe(true);
        expect(resolved.search).toBe("");
      }
    });

    it.each(["..", ".", ""])("refuses the dot segment or empty id %j without calling the server", async (id) => {
      const post = axiosClient().post;
      post.mockResolvedValue({ data: {} });
      const client = new JellyfinClient("http://jellyfin:8096", "jf-token");

      await expect(client.terminateSession(id, "")).rejects.toThrow("Invalid session id");
      expect(post).not.toHaveBeenCalled();
    });
  });

  describe("notifySession", () => {
    it("posts a client message WITHOUT stopping playback", async () => {
      new JellyfinClient("http://jellyfin:8096", "jf-token");
      const post = (mockAxiosCreate.mock.results[0].value as { post: ReturnType<typeof vi.fn> }).post;
      post.mockResolvedValue({ data: {} });
      const client = new JellyfinClient("http://jellyfin:8096", "jf-token");

      await client.notifySession("sess1", "Your stream will end soon");

      expect(post).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledWith("/Sessions/sess1/Message", {
        Header: "Notice",
        Text: "Your stream will end soon",
        TimeoutMs: 60000,
      });
      // No Playing/Stop — this only warns.
      expect(post).not.toHaveBeenCalledWith("/Sessions/sess1/Playing/Stop");
    });
  });

  describe("listUsernames", () => {
    it("returns non-empty names from /Users", async () => {
      new JellyfinClient("http://jellyfin:8096", "jf-token");
      const get = (mockAxiosCreate.mock.results[0].value as { get: ReturnType<typeof vi.fn> }).get;
      get.mockResolvedValue({ data: [{ Name: "alice" }, { Name: "" }, { Name: "bob" }, {}] });
      const client = new JellyfinClient("http://jellyfin:8096", "jf-token");

      const names = await client.listUsernames();

      expect(get).toHaveBeenCalledWith("/Users");
      expect(names).toEqual(["alice", "bob"]);
    });
  });

  describe("listUserAvatars", () => {
    it("points each user with a picture at its image on the server", async () => {
      new JellyfinClient("http://jellyfin:8096", "jf-token");
      const get = (mockAxiosCreate.mock.results[0].value as { get: ReturnType<typeof vi.fn> }).get;
      get.mockResolvedValue({
        data: [
          { Name: "alice", Id: "a1b2c3", PrimaryImageTag: "tag 1" },
          { Name: "bob", Id: "d4e5f6" },
          { Name: "carol", Id: "../../x", PrimaryImageTag: "t" },
          { Id: "g7", PrimaryImageTag: "t" },
        ],
      });
      const client = new JellyfinClient("http://jellyfin:8096", "jf-token");

      expect(await client.listUserAvatars()).toEqual([
        { id: "a1b2c3", name: "alice", avatar: "/Users/a1b2c3/Images/Primary?tag=tag%201" },
      ]);
      expect(get).toHaveBeenCalledWith("/Users");
    });
  });

  describe("resolveLibraryKey", () => {
    function newClient(ancestors: unknown) {
      const client = new JellyfinClient("http://jellyfin:8096", "jf-token");
      const axiosClient = mockAxiosCreate.mock.results[0].value as { get: ReturnType<typeof vi.fn> };
      axiosClient.get.mockImplementation(async (url: string) => {
        if (url === "/Users/Me") return { data: { Id: "u-admin" } };
        if (url.endsWith("/Ancestors")) return { data: ancestors };
        throw new Error(`unexpected ${url}`);
      });
      return { client, axiosClient };
    }

    it("returns the id of the CollectionFolder ancestor — the library's VirtualFolders ItemId", async () => {
      // Jellyfin items carry no library section, so the incremental sync had no
      // way to place a new item and escalated every add to a full sync.
      const { client, axiosClient } = newClient([
        { Id: "season-1", Type: "Season" },
        { Id: "series-1", Type: "Series" },
        { Id: "lib-tv", Type: "CollectionFolder" },
        { Id: "root", Type: "AggregateFolder" },
      ]);
      await expect(client.resolveLibraryKey("ep-1")).resolves.toBe("lib-tv");
      expect(axiosClient.get).toHaveBeenCalledWith("/Items/ep-1/Ancestors", { params: { UserId: "u-admin" } });
    });

    it("returns null when no ancestor is a library", async () => {
      const { client } = newClient([{ Id: "root", Type: "AggregateFolder" }]);
      await expect(client.resolveLibraryKey("x")).resolves.toBeNull();
    });

    it("returns null for an unexpected response shape", async () => {
      const { client } = newClient({ not: "an array" });
      await expect(client.resolveLibraryKey("x")).resolves.toBeNull();
    });
  });

  describe("music MusicBrainz ids", () => {
    it("maps a track's own and its album artist's MusicBrainz ids", async () => {
      const client = new JellyfinClient("http://jellyfin:8096", "jf-token");
      const axiosClient = mockAxiosCreate.mock.results[0].value as { get: ReturnType<typeof vi.fn> };
      axiosClient.get.mockImplementation(async (url: string) => {
        if (url === "/Users/Me") return { data: { Id: "u-admin" } };
        return {
          data: {
            Id: "track-1", Name: "Song", Type: "Audio", AlbumArtist: "Artist",
            ProviderIds: {
              MusicBrainzTrack: "1a2b3c4d-1111-2222-3333-444455556666",
              MusicBrainzAlbumArtist: "0383dadf-2a4e-4d10-a46a-e9e041da8eb3",
              MusicBrainzArtist: "99999999-9999-9999-9999-999999999999",
            },
          },
        };
      });
      const item = await client.getItemMetadata("track-1");
      // The album artist wins over the track artist: it is the id Lidarr keys
      // the artist by.
      expect(item.Guid).toEqual([
        { id: "mbid://1a2b3c4d-1111-2222-3333-444455556666" },
        { id: "musicbrainz://0383dadf-2a4e-4d10-a46a-e9e041da8eb3" },
      ]);
    });
  });

  describe("getDetailedWatchHistory", () => {
    const USERS = [{ Id: "u1", Name: "Alice" }, { Id: "u2", Name: "Bob" }];
    const played = (id: string) => ({
      data: { Items: [{ Id: id, UserData: { PlayCount: 1, LastPlayedDate: "2024-01-02T00:00:00.000Z" } }] },
    });

    function newClient(perUser: Record<string, () => Promise<unknown>>) {
      const client = new JellyfinClient("http://jellyfin:8096", "jf-token");
      const axiosClient = mockAxiosCreate.mock.results[0].value as { get: ReturnType<typeof vi.fn> };
      axiosClient.get.mockImplementation(async (url: string) => {
        if (url === "/Users") return { data: USERS };
        const m = url.match(/^\/Users\/(.+)\/Items$/);
        if (m && perUser[m[1]]) return perUser[m[1]]();
        throw new Error(`unexpected ${url}`);
      });
      return { client, axiosClient };
    }

    it("asks only for the item types a library stores", async () => {
      const { client, axiosClient } = newClient({ u1: async () => played("m1"), u2: async () => played("m2") });
      await client.getDetailedWatchHistory();
      const params = axiosClient.get.mock.calls.find((c) => c[0] === "/Users/u1/Items")?.[1]?.params;
      expect(params?.IncludeItemTypes).toBe("Movie,Episode,Audio");
      expect(params?.IsPlayed).toBe(true);
    });

    it.each([
      ["a dropped connection", Object.assign(new Error("socket hang up"), { isAxiosError: true, code: "ECONNRESET" })],
      [
        "a 503",
        Object.assign(new Error("Request failed with status code 503"), { isAxiosError: true, response: { status: 503 } }),
      ],
    ])("rethrows a transient per-user failure (%s) so the caller keeps its stored history", async (_label, error) => {
      // Swallowing it handed the caller a PARTIAL history that the native
      // watch-history sync then committed with a destructive full replace,
      // deleting every play this user's pages never delivered.
      vi.mocked(axios.isAxiosError).mockImplementation(realisticIsAxiosError);
      const { client } = newClient({
        u1: async () => played("m1"),
        u2: async () => { throw error; },
      });
      await expect(client.getDetailedWatchHistory()).rejects.toBe(error);
    });

    it("skips a user the key cannot read (403) and keeps the others", async () => {
      // A permanent condition: failing the whole scan for it would block every
      // history sync on the server.
      vi.mocked(axios.isAxiosError).mockImplementation(realisticIsAxiosError);
      const { client } = newClient({
        u1: async () => played("m1"),
        u2: async () => { throw Object.assign(new Error("forbidden"), { isAxiosError: true, response: { status: 403 } }); },
      });
      const { logger } = await import("@/lib/logger");

      const entries = await client.getDetailedWatchHistory();

      expect(entries).toEqual([
        { ratingKey: "m1", username: "Alice", watchedAt: "2024-01-02T00:00:00.000Z", deviceName: null, platform: null },
      ]);
      expect(logger.warn).toHaveBeenCalledWith("Jellyfin", 'Skipping watch history for user "Bob" (HTTP 403)');
    });
  });
});
