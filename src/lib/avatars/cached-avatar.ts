import { appCache } from "@/lib/cache/memory-cache";

/** A fetched avatar is kept an hour; a failure ten minutes, so a dead host is not asked on every load. */
export const AVATAR_TTL_MS = 60 * 60_000;
export const AVATAR_FAILURE_TTL_MS = 10 * 60_000;

interface CachedAvatar {
  data: Buffer | null;
  fetchedAt: number;
}

/**
 * An avatar from the cache, or `load()`ed and cached. Successes and failures go
 * through the same single-flight `getOrSet`, so an invalidation during a fetch
 * keeps either out of the cache; a failure older than `AVATAR_FAILURE_TTL_MS`
 * is dropped and loaded again.
 */
export async function cachedAvatar(key: string, load: () => Promise<Buffer | null>): Promise<Buffer | null> {
  const read = () =>
    appCache.getOrSet<CachedAvatar>(key, async () => ({ data: await load(), fetchedAt: Date.now() }), AVATAR_TTL_MS);
  let result = await read();
  if (result.data === null && Date.now() - result.fetchedAt > AVATAR_FAILURE_TTL_MS) {
    appCache.invalidate(key);
    result = await read();
  }
  return result.data;
}
