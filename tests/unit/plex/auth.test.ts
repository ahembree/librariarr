import { describe, it, expect, beforeEach, vi } from "vitest";

const mockPrisma = {
  $executeRaw: vi.fn(),
  systemConfig: {
    findUniqueOrThrow: vi.fn(),
  },
};

vi.mock("@/lib/db", () => ({
  prisma: mockPrisma,
}));

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const mockAxiosGet = vi.fn();
const mockAxiosPost = vi.fn();

vi.mock("axios", () => ({
  default: {
    get: mockAxiosGet,
    post: mockAxiosPost,
  },
}));

// Must clear the cached client ID between tests since the module caches it
let createPlexPin: typeof import("@/lib/plex/auth").createPlexPin;
let checkPlexPin: typeof import("@/lib/plex/auth").checkPlexPin;
let getPlexUser: typeof import("@/lib/plex/auth").getPlexUser;
let getPlexResources: typeof import("@/lib/plex/auth").getPlexResources;
let getPlexFriends: typeof import("@/lib/plex/auth").getPlexFriends;
let getPlexAccountPictures: typeof import("@/lib/plex/auth").getPlexAccountPictures;
let getPlexAuthUrl: typeof import("@/lib/plex/auth").getPlexAuthUrl;
let getPlexClientId: typeof import("@/lib/plex/auth").getPlexClientId;
let PLEX_PRODUCT: string;
let PLEX_VERSION: string;

beforeEach(async () => {
  vi.clearAllMocks();
  // clearAllMocks keeps queued `mock*Once` answers, which would otherwise leak
  // into the next test if one went unconsumed.
  mockPrisma.systemConfig.findUniqueOrThrow.mockReset();
  mockPrisma.$executeRaw.mockReset();
  mockPrisma.$executeRaw.mockResolvedValue(1);
  mockAxiosGet.mockReset();
  mockAxiosPost.mockReset();
  // Reset module to clear cachedClientId
  vi.resetModules();

  // Re-mock after resetModules
  vi.doMock("@/lib/db", () => ({ prisma: mockPrisma }));
  vi.doMock("@/lib/logger", () => ({
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  }));
  vi.doMock("axios", () => ({
    default: { get: mockAxiosGet, post: mockAxiosPost },
  }));

  const auth = await import("@/lib/plex/auth");
  createPlexPin = auth.createPlexPin;
  checkPlexPin = auth.checkPlexPin;
  getPlexUser = auth.getPlexUser;
  getPlexResources = auth.getPlexResources;
  getPlexFriends = auth.getPlexFriends;
  getPlexAccountPictures = auth.getPlexAccountPictures;
  getPlexAuthUrl = auth.getPlexAuthUrl;
  getPlexClientId = auth.getPlexClientId;
  PLEX_PRODUCT = auth.PLEX_PRODUCT;
  PLEX_VERSION = auth.PLEX_VERSION;
});

describe("Plex Auth", () => {
  describe("getPlexClientId", () => {
    it("creates the row if missing and returns the stored client ID", async () => {
      mockPrisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
        id: "singleton",
        plexClientId: "test-uuid-123",
      });
      const result = await getPlexClientId();
      expect(result).toBe("test-uuid-123");
      // A fresh random UUID, kept only when no row exists yet.
      const [sql, uuid] = mockPrisma.$executeRaw.mock.calls[0];
      expect(sql.join("?")).toContain('ON CONFLICT ("id") DO NOTHING');
      expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(mockPrisma.systemConfig.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: "singleton" },
        select: { plexClientId: true },
      });
    });

    it("caches the client ID on subsequent calls", async () => {
      mockPrisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
        id: "singleton",
        plexClientId: "cached-uuid",
      });
      const first = await getPlexClientId();
      const second = await getPlexClientId();
      expect(first).toBe("cached-uuid");
      expect(second).toBe("cached-uuid");
      expect(mockPrisma.systemConfig.findUniqueOrThrow).toHaveBeenCalledTimes(1);
    });
  });

  describe("constants", () => {
    it("exports correct product name", () => {
      expect(PLEX_PRODUCT).toBe("Librariarr");
    });

    it("exports a semver version string", () => {
      expect(PLEX_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    });
  });

  describe("createPlexPin", () => {
    it("posts to plex.tv and returns pin data", async () => {
      mockPrisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
        plexClientId: "client-id",
      });
      const pinData = {
        id: 1841672635,
        code: "8tbrcb4zyk6gdqvbqakr3wtzb",
        product: "Librariarr",
        trusted: false,
        clientIdentifier: "client-id",
        expiresIn: 1800,
        createdAt: "2026-10-16T12:00:00Z",
        expiresAt: "2026-10-16T12:30:00Z",
        authToken: null,
        newRegistration: null,
      };
      mockAxiosPost.mockResolvedValueOnce({ data: pinData });

      const result = await createPlexPin();
      expect(result).toEqual(pinData);
      expect(mockAxiosPost).toHaveBeenCalledWith(
        "https://plex.tv/api/v2/pins",
        { strong: true },
        {
          headers: {
            "X-Plex-Product": "Librariarr",
            "X-Plex-Version": PLEX_VERSION,
            "X-Plex-Client-Identifier": "client-id",
            Accept: "application/json",
          },
        }
      );
    });
  });

  describe("checkPlexPin", () => {
    it("checks pin status without code", async () => {
      mockPrisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
        plexClientId: "client-id",
      });
      // file deepcode ignore HardcodedNonCryptoSecret/test: test file
      const pinData = { id: 123, code: "ABC", authToken: "token-123" };
      mockAxiosGet.mockResolvedValueOnce({ data: pinData });

      const result = await checkPlexPin(123);
      expect(result).toEqual(pinData);
      expect(mockAxiosGet).toHaveBeenCalledWith(
        "https://plex.tv/api/v2/pins/123",
        expect.objectContaining({
          params: undefined,
        })
      );
    });

    it("checks pin status with code", async () => {
      mockPrisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
        plexClientId: "client-id",
      });
      mockAxiosGet.mockResolvedValueOnce({ data: { id: 123 } });

      await checkPlexPin(123, "CODE");
      expect(mockAxiosGet).toHaveBeenCalledWith(
        "https://plex.tv/api/v2/pins/123",
        expect.objectContaining({
          params: { code: "CODE" },
        })
      );
    });
  });

  describe("getPlexUser", () => {
    it("fetches user with auth token", async () => {
      mockPrisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
        plexClientId: "client-id",
      });
      const userData = { id: 1, username: "testuser", email: "test@example.com" };
      mockAxiosGet.mockResolvedValueOnce({ data: userData });

      const result = await getPlexUser("auth-token-123");
      expect(result).toEqual(userData);
      expect(mockAxiosGet).toHaveBeenCalledWith("https://plex.tv/api/v2/user", {
        headers: {
          "X-Plex-Product": "Librariarr",
          "X-Plex-Version": PLEX_VERSION,
          "X-Plex-Client-Identifier": "client-id",
          Accept: "application/json",
          "X-Plex-Token": "auth-token-123",
        },
      });
    });
  });

  describe("getPlexResources", () => {
    it("fetches resources with includeHttps", async () => {
      mockPrisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
        plexClientId: "client-id",
      });
      const resources = [{ name: "Server1", clientIdentifier: "abc" }];
      mockAxiosGet.mockResolvedValueOnce({ data: resources });

      const result = await getPlexResources("auth-token");
      expect(result).toEqual(resources);
      expect(mockAxiosGet).toHaveBeenCalledWith(
        "https://plex.tv/api/v2/resources",
        expect.objectContaining({
          params: { includeHttps: 1, includeRelay: 0 },
        })
      );
    });
  });

  describe("getPlexAccountPictures", () => {
    it("reads the owner, friends and Home users from plex.tv, each list on its own", async () => {
      mockPrisma.systemConfig.findUniqueOrThrow.mockResolvedValue({ plexClientId: "client-id" });
      mockAxiosGet.mockImplementation(async (url: string) => {
        if (url.endsWith("/api/v2/user")) return { data: { id: 99, username: "owner", title: "Owner", thumb: "https://plex.tv/users/o/avatar" } };
        if (url.endsWith("/api/v2/friends"))
          return { data: { users: [{ id: 7, username: "bob", friendlyName: "Bob Smith", thumb: "https://plex.tv/users/b/avatar" }, { id: 8, username: "nopic" }] } };
        if (url.endsWith("/api/users"))
          return {
            data: '<?xml version="1.0"?><MediaContainer><User id="12" title="Carol &amp; Co" username="carol" thumb="https://plex.tv/users/c/avatar?c=1&amp;x=2"><Server id="1"/></User><User id="13" title="nopic"/></MediaContainer>',
          };
        throw new Error("home users unavailable");
      });
      expect(await getPlexAccountPictures("auth-token")).toEqual([
        { id: "99", names: ["owner", "Owner"], thumb: "https://plex.tv/users/o/avatar", owner: true },
        { id: "7", names: ["bob", "Bob Smith"], thumb: "https://plex.tv/users/b/avatar", owner: false },
        { id: "12", names: ["carol", "Carol & Co"], thumb: "https://plex.tv/users/c/avatar?c=1&x=2", owner: false },
      ]);
      for (const call of mockAxiosGet.mock.calls) {
        expect(call[0]).toMatch(/^https:\/\/plex\.tv\//);
        expect(call[1].headers["X-Plex-Token"]).toBe("auth-token");
      }
    });
  });

  describe("parseUserTags", () => {
    it("reads User attributes without expanding any entity the document declares", async () => {
      const { parseUserTags } = await import("@/lib/plex/auth");
      const xml = '<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><MediaContainer><User id="1" username="a&e;" title="&#65;&#x42;" thumb="t"/></MediaContainer>';
      expect(parseUserTags(xml)).toEqual([{ id: "1", username: "a&e;", title: "AB", thumb: "t" }]);
    });
  });

  describe("getPlexFriends", () => {
    it("unwraps the { users: [...] } response the v2 friends endpoint returns", async () => {
      // Regression: the endpoint wraps the list in an object, so mapping over
      // `response.data` directly threw and every Plex user got an empty friends
      // list — the excluded-users picker only ever showed the owner and whoever
      // was streaming. The array lives under `users`.
      mockPrisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
        plexClientId: "client-id",
      });
      mockAxiosGet.mockResolvedValueOnce({
        data: {
          users: [
            { username: "friend1", title: "friend1" },
            { username: "friend2" },
            // Managed/home user: no login username, only a title.
            { title: "friend3" },
          ],
        },
      });

      const result = await getPlexFriends("auth-token");
      expect(result).toEqual(["friend1", "friend2", "friend3"]);
    });

    it("still accepts a bare-array response", async () => {
      // Belt-and-suspenders: older/other deployments have returned a bare array.
      mockPrisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
        plexClientId: "client-id",
      });
      mockAxiosGet.mockResolvedValueOnce({
        data: [{ username: "friend1", title: "friend1" }, { username: "friend2" }],
      });

      const result = await getPlexFriends("auth-token");
      expect(result).toEqual(["friend1", "friend2"]);
    });

    it("prefers the display title Plex reports on sessions over the login username", async () => {
      // The excluded-users picker is matched against a session's User@title,
      // which is the account's friendly ("Full Name") when one is set — not the
      // login username. So a friend who set a friendly name must surface by that
      // name here, or excluding them would never match their session.
      mockPrisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
        plexClientId: "client-id",
      });
      mockAxiosGet.mockResolvedValueOnce({
        data: {
          users: [
            { username: "dad_login", title: "dad_login", friendlyName: "Dad" },
            // No friendly name set -> falls back to the login username.
            { username: "mom_login", title: "mom_login", friendlyName: "" },
          ],
        },
      });

      const result = await getPlexFriends("auth-token");
      expect(result).toEqual(["Dad", "mom_login"]);
    });

    it("returns empty array on error", async () => {
      mockPrisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
        plexClientId: "client-id",
      });
      mockAxiosGet.mockRejectedValueOnce(new Error("fail"));
      const result = await getPlexFriends("auth-token");
      expect(result).toEqual([]);
    });

    it("returns empty array for an unexpected response shape", async () => {
      // Neither a bare array nor `{ users: [...] }` — must not throw.
      mockPrisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
        plexClientId: "client-id",
      });
      mockAxiosGet.mockResolvedValueOnce({ data: { unexpected: true } });
      const result = await getPlexFriends("auth-token");
      expect(result).toEqual([]);
    });

    it("filters out empty usernames", async () => {
      mockPrisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
        plexClientId: "client-id",
      });
      mockAxiosGet.mockResolvedValueOnce({
        data: {
          users: [{ username: "friend1" }, { username: "", title: "" }, {}],
        },
      });
      const result = await getPlexFriends("auth-token");
      expect(result).toEqual(["friend1"]);
    });
  });

  describe("getPlexAuthUrl", () => {
    it("constructs auth URL with params", async () => {
      mockPrisma.systemConfig.findUniqueOrThrow.mockResolvedValueOnce({
        plexClientId: "my-client-id",
      });

      const url = await getPlexAuthUrl("PIN-CODE");
      expect(url).toBe(
        "https://app.plex.tv/auth#?clientID=my-client-id&code=PIN-CODE" +
          "&context%5Bdevice%5D%5Bproduct%5D=Librariarr" +
          `&context%5Bdevice%5D%5Bversion%5D=${PLEX_VERSION}`,
      );
    });
  });
});
