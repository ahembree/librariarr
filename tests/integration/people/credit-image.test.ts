/**
 * A credited person's photo through the image proxy:
 * `GET /api/media/[id]/image?type=credit|seriesCredit&kind=&index=`.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { rm } from "node:fs/promises";
import sharp from "sharp";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import {
  callRouteWithParams,
  createTestUser,
  createTestServer,
  createTestLibrary,
  createTestMediaItem,
  createTestPersonSource,
  createTestCredit,
  createTestSeriesCredit,
} from "../../setup/test-helpers";

const { mockFetchImage, cacheDir } = vi.hoisted(() => {
  const dir = `/tmp/librariarr-credit-image-test-${process.pid}`;
  process.env.IMAGE_CACHE_DIR = dir;
  return { mockFetchImage: vi.fn(), cacheDir: dir };
});

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/media-server/factory", () => ({
  createMediaServerClient: vi.fn(() => ({ fetchImage: mockFetchImage })),
}));

import { GET } from "@/app/api/media/[id]/image/route";
import { appCache } from "@/lib/cache/memory-cache";
import { CACHE_WIDTH_DEFAULT } from "@/lib/image-url";

const prisma = getTestPrisma();
const PHOTO = "https://img.example.com/people/alex.jpg";
const SHOW_PHOTO = "/Items/p-9/Images/Primary";

const image = (id: string, searchParams: Record<string, string>) =>
  callRouteWithParams(GET, { id }, { searchParams });

describe("GET /api/media/[id]/image — a credited person's photo", () => {
  let userId: string;
  let serverId: string;

  beforeEach(async () => {
    appCache.clear();
    await cleanDatabase();
    clearMockSession();
    await rm(cacheDir, { recursive: true, force: true });
    mockFetchImage.mockReset();
    mockFetchImage.mockResolvedValue({
      data: await sharp({ create: { width: 32, height: 48, channels: 3, background: "#654321" } }).jpeg().toBuffer(),
      contentType: "image/jpeg",
    });
    userId = (await createTestUser()).id;
    setMockSession({ userId, isLoggedIn: true });
    serverId = (await createTestServer(userId)).id;
  });

  afterAll(async () => {
    await rm(cacheDir, { recursive: true, force: true });
    await disconnectTestDb();
  });

  it("serves the photo of the person credited at a kind and place on the item", async () => {
    const library = await createTestLibrary(serverId, { type: "MOVIE" });
    const item = await createTestMediaItem(library.id);
    await createTestCredit(item.id, "Sam Sample");
    await createTestCredit(item.id, await createTestPersonSource("Alex Example", { thumb: PHOTO }), { kind: "DIRECTOR" });

    const res = await image(item.id, { type: "credit", kind: "DIRECTOR", index: "0" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/webp");
    expect(mockFetchImage).toHaveBeenCalledExactlyOnceWith(PHOTO, { width: CACHE_WIDTH_DEFAULT });
  });

  it("is a 404 for a credit without a photo, a place nobody holds, or a kind that is not one", async () => {
    const library = await createTestLibrary(serverId, { type: "MOVIE" });
    const item = await createTestMediaItem(library.id);
    await createTestCredit(item.id, "Sam Sample");

    for (const params of [
      { type: "credit", kind: "ACTOR", index: "0" },
      { type: "credit", kind: "ACTOR", index: "5" },
      { type: "credit", kind: "PRODUCER", index: "0" },
      { type: "credit", kind: "ACTOR", index: "-1" },
      // Past any credit the sync keeps, and past an int: no photo, not a database error.
      { type: "credit", kind: "ACTOR", index: "200" },
      { type: "credit", kind: "ACTOR", index: "3000000000" },
      { type: "seriesCredit", kind: "ACTOR", index: "3000000000" },
      { type: "credit", kind: "ACTOR" },
      { type: "credit", index: "0" },
      { type: "seriesCredit", kind: "ACTOR", index: "0" },
    ] as Array<Record<string, string>>) {
      const res = await image(item.id, params);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "No thumbnail" });
    }
    expect(mockFetchImage).not.toHaveBeenCalled();
  });

  it("serves the photo of a person credited on the episode's show", async () => {
    const library = await createTestLibrary(serverId, { type: "SERIES" });
    const episode = await createTestMediaItem(library.id, { type: "SERIES", parentTitle: "Show 1", seriesKey: "tvdb:1" });
    await prisma.mediaItem.update({ where: { id: episode.id }, data: { grandparentRatingKey: "100" } });
    await createTestSeriesCredit(
      library.id, { showRatingKey: "100", seriesKey: "tvdb:1" },
      await createTestPersonSource("Alex Example", { thumb: SHOW_PHOTO }),
    );
    // Another show's cast is not this episode's.
    await createTestSeriesCredit(
      library.id, { showRatingKey: "200", seriesKey: "tvdb:2" },
      await createTestPersonSource("Sam Sample", { thumb: "/Items/p-1/Images/Primary" }),
    );

    const res = await image(episode.id, { type: "seriesCredit", kind: "ACTOR", index: "0" });
    expect(res.status).toBe(200);
    expect(mockFetchImage).toHaveBeenCalledExactlyOnceWith(SHOW_PHOTO, { width: CACHE_WIDTH_DEFAULT });
    expect((await image(episode.id, { type: "seriesCredit", kind: "ACTOR", index: "1" })).status).toBe(404);
  });

  it("never serves a credit of another account's item", async () => {
    const other = await createTestUser();
    const theirs = await createTestLibrary((await createTestServer(other.id)).id, { type: "MOVIE" });
    const item = await createTestMediaItem(theirs.id);
    await createTestCredit(item.id, await createTestPersonSource("Alex Example", { thumb: PHOTO }));

    const res = await image(item.id, { type: "credit", kind: "ACTOR", index: "0" });
    expect(res.status).toBe(404);
    expect(mockFetchImage).not.toHaveBeenCalled();
  });
});
