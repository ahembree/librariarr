import { describe, it, expect, beforeEach, vi } from "vitest";
import { cachedAvatar, AVATAR_FAILURE_TTL_MS } from "@/lib/avatars/cached-avatar";
import { appCache } from "@/lib/cache/memory-cache";

const WEBP = Buffer.from("RIFF0000WEBPVP8 ");

describe("cachedAvatar", () => {
  beforeEach(() => appCache.clear());

  it("loads once and serves the cached avatar after", async () => {
    const load = vi.fn().mockResolvedValue(WEBP);
    expect(await cachedAvatar("k", load)).toBe(WEBP);
    expect(await cachedAvatar("k", load)).toBe(WEBP);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("shares one load between concurrent callers", async () => {
    const load = vi.fn().mockResolvedValue(WEBP);
    await Promise.all([cachedAvatar("k", load), cachedAvatar("k", load)]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("keeps a failure only until it is ten minutes old", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const load = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(WEBP);
      expect(await cachedAvatar("k", load)).toBeNull();
      vi.setSystemTime(Date.now() + AVATAR_FAILURE_TTL_MS - 1000);
      expect(await cachedAvatar("k", load)).toBeNull();
      vi.setSystemTime(Date.now() + 2000);
      expect(await cachedAvatar("k", load)).toBe(WEBP);
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not cache a result that finished after the key was invalidated", async () => {
    let finish!: (v: Buffer | null) => void;
    const load = vi.fn().mockReturnValueOnce(new Promise<Buffer | null>((r) => (finish = r))).mockResolvedValue(WEBP);
    const pending = cachedAvatar("k", load);
    appCache.invalidate("k");
    finish(null);
    expect(await pending).toBeNull();
    expect(await cachedAvatar("k", load)).toBe(WEBP);
  });
});
