import { describe, it, expect, beforeEach, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSeerrRequestStats: vi.fn(),
  findFirst: vi.fn(),
  fetchAvatar: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: { seerrInstance: { findFirst: mocks.findFirst } } }));
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/seerr/request-stats", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/seerr/request-stats")>()),
  getSeerrRequestStats: mocks.getSeerrRequestStats,
}));
vi.mock("@/lib/avatars/avatar-proxy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/avatars/avatar-proxy")>()),
  fetchAvatar: mocks.fetchAvatar,
}));

import { getSeerrUserAvatar } from "@/lib/seerr/user-avatar";
import { appCache } from "@/lib/cache/memory-cache";

const WEBP = Buffer.from("RIFF0000WEBPVP8 ");

function statsWith(avatar: string | null, avatarInstanceId: string | null = "inst-1") {
  return { configured: true, partial: false, users: [{ userKey: "alice", avatar, avatarInstanceId }], totals: {} };
}

describe("getSeerrUserAvatar", () => {
  beforeEach(() => {
    appCache.clear();
    mocks.findFirst.mockResolvedValue({ url: "http://seerr.local:5055", externalUrl: null });
    mocks.fetchAvatar.mockResolvedValue(WEBP);
  });

  it("fetches the avatar Seerr reported, from the instance it came from, scoped to the admin", async () => {
    mocks.getSeerrRequestStats.mockResolvedValue(statsWith("/avatarproxy/alice"));
    expect(await getSeerrUserAvatar("admin-1", "alice")).toBe(WEBP);
    expect(mocks.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "inst-1", userId: "admin-1", enabled: true } }),
    );
    expect(mocks.fetchAvatar.mock.calls[0][0].url.href).toBe("http://seerr.local:5055/avatarproxy/alice");
  });

  it("does not fetch for an unknown user, a user without an avatar, or a refused address", async () => {
    mocks.getSeerrRequestStats.mockResolvedValue(statsWith(null));
    expect(await getSeerrUserAvatar("admin-1", "alice")).toBeNull();
    expect(await getSeerrUserAvatar("admin-1", "bob")).toBeNull();
    appCache.clear();
    mocks.getSeerrRequestStats.mockResolvedValue(statsWith("http://10.0.0.5/avatar.png"));
    expect(await getSeerrUserAvatar("admin-1", "alice")).toBeNull();
    expect(mocks.fetchAvatar).not.toHaveBeenCalled();
  });

  it("does not fetch when the instance is gone or disabled", async () => {
    mocks.getSeerrRequestStats.mockResolvedValue(statsWith("/avatarproxy/alice"));
    mocks.findFirst.mockResolvedValue(null);
    expect(await getSeerrUserAvatar("admin-1", "alice")).toBeNull();
    expect(mocks.fetchAvatar).not.toHaveBeenCalled();
  });

  it("answers null, cached, when the lookup throws", async () => {
    mocks.getSeerrRequestStats.mockRejectedValue(new Error("database unavailable"));
    expect(await getSeerrUserAvatar("admin-1", "alice")).toBeNull();
    expect(await getSeerrUserAvatar("admin-1", "alice")).toBeNull();
    expect(mocks.getSeerrRequestStats).toHaveBeenCalledTimes(1);
  });

  it("does not cache a failure that ends after the Seerr caches were dropped", async () => {
    const { invalidateSeerrCaches } = await import("@/lib/seerr/request-stats");
    mocks.getSeerrRequestStats.mockResolvedValue(statsWith("/avatarproxy/alice"));
    let finish!: (v: Buffer | null) => void;
    mocks.fetchAvatar.mockReturnValueOnce(new Promise((r) => (finish = r)));
    const pending = getSeerrUserAvatar("admin-1", "alice");
    await vi.waitFor(() => expect(mocks.fetchAvatar).toHaveBeenCalledTimes(1));
    invalidateSeerrCaches();
    finish(null);
    expect(await pending).toBeNull();
    expect(await getSeerrUserAvatar("admin-1", "alice")).toBe(WEBP);
    expect(mocks.fetchAvatar).toHaveBeenCalledTimes(2);
  });

  it("fetches again once a cached failure is ten minutes old", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      mocks.getSeerrRequestStats.mockResolvedValue(statsWith("/avatarproxy/alice"));
      mocks.fetchAvatar.mockResolvedValueOnce(null);
      expect(await getSeerrUserAvatar("admin-1", "alice")).toBeNull();
      vi.setSystemTime(Date.now() + 5 * 60_000);
      expect(await getSeerrUserAvatar("admin-1", "alice")).toBeNull();
      vi.setSystemTime(Date.now() + 6 * 60_000);
      expect(await getSeerrUserAvatar("admin-1", "alice")).toBe(WEBP);
      expect(mocks.fetchAvatar).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caches a fetched avatar and, for a while, a failure", async () => {
    mocks.getSeerrRequestStats.mockResolvedValue(statsWith("/avatarproxy/alice"));
    await getSeerrUserAvatar("admin-1", "alice");
    await getSeerrUserAvatar("admin-1", "alice");
    expect(mocks.fetchAvatar).toHaveBeenCalledTimes(1);

    appCache.clear();
    mocks.fetchAvatar.mockResolvedValue(null);
    expect(await getSeerrUserAvatar("admin-1", "alice")).toBeNull();
    expect(await getSeerrUserAvatar("admin-1", "alice")).toBeNull();
    expect(mocks.fetchAvatar).toHaveBeenCalledTimes(2);
  });
});
