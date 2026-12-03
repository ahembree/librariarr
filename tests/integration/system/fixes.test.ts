import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import {
  callRouteWithParams,
  expectJson,
  createTestUser,
  createTestServer,
  createTestLibrary,
  createTestMediaItem,
} from "../../setup/test-helpers";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { mockInvalidate, mockEmit } = vi.hoisted(() => ({ mockInvalidate: vi.fn(), mockEmit: vi.fn() }));
vi.mock("@/lib/cache/invalidate", () => ({ invalidateMediaCaches: mockInvalidate }));
vi.mock("@/lib/events/event-bus", () => ({ eventBus: { emit: mockEmit } }));

import { POST } from "@/app/api/system/fixes/[id]/route";

const FIX = "resolution-aspect-ratio";

async function item(
  libraryId: string,
  resolution: string | null,
  videoWidth: number | null,
  videoHeight: number | null,
) {
  const row = await createTestMediaItem(libraryId, { resolution: resolution ?? undefined });
  return getTestPrisma().mediaItem.update({
    where: { id: row.id },
    data: { resolution, videoWidth, videoHeight },
  });
}

async function resolutionOf(id: string) {
  return (await getTestPrisma().mediaItem.findUniqueOrThrow({ where: { id } })).resolution;
}

describe("POST /api/system/fixes/[id]", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  it("returns 401 when not authenticated", async () => {
    const res = await callRouteWithParams(POST, { id: FIX }, { method: "POST" });
    await expectJson(res, 401);
  });

  it("returns 404 for an unknown fix", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const res = await callRouteWithParams(POST, { id: "nope" }, { method: "POST" });
    await expectJson(res, 404);
  });

  it("corrects rows the width-only rule demoted and is idempotent", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const server = await createTestServer(user.id);
    const lib = await createTestLibrary(server.id);

    const tall4k = await item(lib.id, "1080", 2880, 2160);
    const tall4kB = await item(lib.id, "1080", 2912, 2160);
    const pillar1080 = await item(lib.id, "720", 1440, 1080);
    // Already right, or never written by the old rule: left alone.
    const scope4k = await item(lib.id, "4k", 3840, 1600);
    const scope1080 = await item(lib.id, "1080", 1920, 800);
    const plexLabelled = await item(lib.id, "4k", 2880, 2160);
    const otherValue = await item(lib.id, "2k", 2880, 2160);
    const noDims = await item(lib.id, "720", null, null);
    const heightOnly = await item(lib.id, "1080", 0, 1080);

    const first = await expectJson<{ changed: number }>(
      await callRouteWithParams(POST, { id: FIX }, { method: "POST" }),
    );
    expect(first).toEqual({ changed: 3 });
    expect(mockInvalidate).toHaveBeenCalledOnce();
    expect(mockEmit).toHaveBeenCalledWith(
      expect.objectContaining({ type: "sync:completed", userId: user.id }),
    );

    expect(await resolutionOf(tall4k.id)).toBe("4k");
    expect(await resolutionOf(tall4kB.id)).toBe("4k");
    expect(await resolutionOf(pillar1080.id)).toBe("1080");
    expect(await resolutionOf(scope4k.id)).toBe("4k");
    expect(await resolutionOf(scope1080.id)).toBe("1080");
    expect(await resolutionOf(plexLabelled.id)).toBe("4k");
    expect(await resolutionOf(otherValue.id)).toBe("2k");
    expect(await resolutionOf(noDims.id)).toBe("720");
    expect(await resolutionOf(heightOnly.id)).toBe("1080");

    mockInvalidate.mockClear();
    mockEmit.mockClear();
    const second = await expectJson<{ changed: number }>(
      await callRouteWithParams(POST, { id: FIX }, { method: "POST" }),
    );
    expect(second).toEqual({ changed: 0 });
    expect(mockInvalidate).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it("only touches the signed-in user's servers", async () => {
    const user = await createTestUser();
    const other = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    const otherLib = await createTestLibrary((await createTestServer(other.id)).id);
    const row = await item(otherLib.id, "1080", 2880, 2160);

    const body = await expectJson<{ changed: number }>(
      await callRouteWithParams(POST, { id: FIX }, { method: "POST" }),
    );
    expect(body).toEqual({ changed: 0 });
    expect(await resolutionOf(row.id)).toBe("1080");
  });
});
