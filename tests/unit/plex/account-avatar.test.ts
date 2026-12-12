import { describe, it, expect, beforeEach, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getStoredPlexToken: vi.fn(),
  getPlexUser: vi.fn(),
  fetchAvatar: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/plex/auth", () => ({ getStoredPlexToken: mocks.getStoredPlexToken, getPlexUser: mocks.getPlexUser }));
vi.mock("@/lib/avatars/avatar-proxy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/avatars/avatar-proxy")>()),
  fetchAvatar: mocks.fetchAvatar,
}));

import { getAccountAvatar, invalidateAccountAvatar } from "@/lib/plex/account-avatar";
import { appCache } from "@/lib/cache/memory-cache";

const WEBP = Buffer.from("RIFF0000WEBPVP8 ");

describe("getAccountAvatar", () => {
  beforeEach(() => {
    appCache.clear();
    mocks.getStoredPlexToken.mockResolvedValue("plex-token");
    mocks.getPlexUser.mockResolvedValue({ thumb: "https://plex.tv/users/abc/avatar?c=1" });
    mocks.fetchAvatar.mockResolvedValue(WEBP);
  });

  it("fetches the linked Plex account's picture without sending the token with it", async () => {
    expect(await getAccountAvatar("admin-1")).toBe(WEBP);
    expect(mocks.getStoredPlexToken).toHaveBeenCalledWith("admin-1");
    expect(mocks.getPlexUser).toHaveBeenCalledWith("plex-token");
    expect(mocks.fetchAvatar).toHaveBeenCalledWith({ url: new URL("https://plex.tv/users/abc/avatar?c=1"), pinnedOrigin: null });
  });

  it("answers null without Plex linked, for a picture off the allowlist, and when plex.tv fails", async () => {
    mocks.getStoredPlexToken.mockResolvedValueOnce(null);
    expect(await getAccountAvatar("admin-1")).toBeNull();

    invalidateAccountAvatar();
    mocks.getPlexUser.mockResolvedValueOnce({ thumb: "http://169.254.169.254/latest" });
    expect(await getAccountAvatar("admin-1")).toBeNull();

    invalidateAccountAvatar();
    mocks.getPlexUser.mockRejectedValueOnce(new Error("plex.tv down"));
    expect(await getAccountAvatar("admin-1")).toBeNull();
    expect(mocks.fetchAvatar).not.toHaveBeenCalled();
  });

  it("caches the picture until the account changes", async () => {
    await getAccountAvatar("admin-1");
    await getAccountAvatar("admin-1");
    expect(mocks.getPlexUser).toHaveBeenCalledTimes(1);
    invalidateAccountAvatar();
    await getAccountAvatar("admin-1");
    expect(mocks.getPlexUser).toHaveBeenCalledTimes(2);
  });
});
