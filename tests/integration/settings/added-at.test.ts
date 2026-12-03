import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import { callRoute, expectJson, createTestUser, createTestServer, createTestLibrary } from "../../setup/test-helpers";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Import route handlers AFTER mocks
import { GET, PUT } from "@/app/api/settings/added-at/route";

const prisma = getTestPrisma();

type Body = { preserveOriginalAddedAt: boolean; restorePlexAddedAt: boolean };

async function signedIn() {
  const user = await createTestUser();
  setMockSession({ isLoggedIn: true, userId: user.id });
  return user;
}

async function stored(userId: string) {
  return prisma.appSettings.findUnique({
    where: { userId },
    select: { preserveOriginalAddedAt: true, restorePlexAddedAt: true },
  });
}

async function seedLedger(userId: string) {
  const server = await createTestServer(userId);
  const library = await createTestLibrary(server.id, { key: "1", type: "MOVIE" });
  await prisma.originalAddedAt.create({
    data: { libraryId: library.id, dedupKey: "movie:tmdb:1", addedAt: new Date("2021-01-01"), lastSeenAt: new Date() },
  });
}

beforeEach(async () => {
  await cleanDatabase();
  clearMockSession();
});

afterAll(async () => {
  await cleanDatabase();
  await disconnectTestDb();
});

describe("GET /api/settings/added-at", () => {
  it("returns 401 when not authenticated", async () => {
    await expectJson(await callRoute(GET), 401);
  });

  it("is off by default", async () => {
    await signedIn();
    const body = await expectJson<Body>(await callRoute(GET));
    expect(body).toEqual({ preserveOriginalAddedAt: false, restorePlexAddedAt: false });
  });

  it("returns the saved values", async () => {
    const user = await signedIn();
    await prisma.appSettings.create({
      data: { userId: user.id, preserveOriginalAddedAt: true, restorePlexAddedAt: true },
    });
    const body = await expectJson<Body>(await callRoute(GET));
    expect(body).toEqual({ preserveOriginalAddedAt: true, restorePlexAddedAt: true });
  });
});

describe("PUT /api/settings/added-at", () => {
  it("returns 401 when not authenticated", async () => {
    const res = await callRoute(PUT, { method: "PUT", body: { preserveOriginalAddedAt: true, restorePlexAddedAt: false } });
    await expectJson(res, 401);
  });

  it("saves both switches", async () => {
    const user = await signedIn();
    const res = await callRoute(PUT, { method: "PUT", body: { preserveOriginalAddedAt: true, restorePlexAddedAt: true } });
    expect(await expectJson<Body>(res)).toEqual({ preserveOriginalAddedAt: true, restorePlexAddedAt: true });
    expect(await stored(user.id)).toEqual({ preserveOriginalAddedAt: true, restorePlexAddedAt: true });
    expect(await expectJson<Body>(await callRoute(GET))).toEqual({ preserveOriginalAddedAt: true, restorePlexAddedAt: true });
  });

  it("refuses writing back to Plex without preservation", async () => {
    const user = await signedIn();
    const res = await callRoute(PUT, { method: "PUT", body: { preserveOriginalAddedAt: false, restorePlexAddedAt: true } });
    const body = await expectJson<{ error: string; details: string[] }>(res, 400);
    expect(body.error).toBe("Validation failed");
    expect(body.details).toEqual([
      "restorePlexAddedAt: Restoring the date in Plex requires preserving the original date added",
    ]);
    expect(await stored(user.id)).toBeNull();
  });

  it("returns 400 for a missing or non-boolean value", async () => {
    await signedIn();
    await expectJson(await callRoute(PUT, { method: "PUT", body: { preserveOriginalAddedAt: true } }), 400);
    await expectJson(
      await callRoute(PUT, { method: "PUT", body: { preserveOriginalAddedAt: "yes", restorePlexAddedAt: false } }),
      400,
    );
  });

  it("clears the recorded dates when preservation is turned off", async () => {
    const user = await signedIn();
    await prisma.appSettings.create({ data: { userId: user.id, preserveOriginalAddedAt: true } });
    await seedLedger(user.id);

    await expectJson(await callRoute(PUT, { method: "PUT", body: { preserveOriginalAddedAt: false, restorePlexAddedAt: false } }));

    expect(await prisma.originalAddedAt.count()).toBe(0);
    expect(await stored(user.id)).toEqual({ preserveOriginalAddedAt: false, restorePlexAddedAt: false });
  });

  it("keeps the recorded dates while preservation stays on", async () => {
    const user = await signedIn();
    await prisma.appSettings.create({ data: { userId: user.id, preserveOriginalAddedAt: true } });
    await seedLedger(user.id);

    await expectJson(await callRoute(PUT, { method: "PUT", body: { preserveOriginalAddedAt: true, restorePlexAddedAt: true } }));

    expect(await prisma.originalAddedAt.count()).toBe(1);
  });
});
