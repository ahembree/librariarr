import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import {
  callRoute,
  expectJson,
  createTestUser,
  createTestServer,
  createTestLibrary,
  createTestMediaItem,
} from "../../setup/test-helpers";

const fake = vi.hoisted(() => ({
  /** library key → listed items */
  catalog: {} as Record<string, Array<{ ratingKey: string; addedAt?: number }>>,
  setAddedAt: (() => Promise.resolve()) as (...args: unknown[]) => Promise<void>,
  listingFails: new Set<string>(),
}));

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
  createMediaServerClient: vi.fn(function () {
    return {
      getLibraryItemsPage: vi.fn(async (key: string, _type: string, offset: number, limit: number) => {
        if (fake.listingFails.has(key)) throw new Error("listing failed");
        const all = fake.catalog[key] ?? [];
        return { items: all.slice(offset, offset + limit), total: all.length };
      }),
      setAddedAt: (...args: unknown[]) => fake.setAddedAt(...args),
    };
  }),
}));

import { POST } from "@/app/api/settings/added-at/drift/route";
import type { DriftApplyResult, DriftPreview } from "@/lib/sync/added-at-drift";

const prisma = getTestPrisma();
const ORIGINAL = new Date("2021-03-04T05:06:07.000Z");
const RESET = new Date("2026-05-30T10:00:00.000Z");
const secs = (d: Date) => Math.floor(d.getTime() / 1000);

async function seed(preserve = true) {
  const user = await createTestUser();
  setMockSession({ isLoggedIn: true, userId: user.id });
  await prisma.appSettings.create({ data: { userId: user.id, preserveOriginalAddedAt: preserve } });
  const server = await createTestServer(user.id, { type: "PLEX" });
  const library = await createTestLibrary(server.id, { key: "1", type: "MOVIE" });
  return { user, server, library };
}

async function stored(libraryId: string, ratingKey: string, addedAt: Date, title = ratingKey) {
  return createTestMediaItem(libraryId, { ratingKey, addedAt, title });
}

async function streamResult<T>(response: Response): Promise<{ result: T; events: Array<{ type: string }> }> {
  expect(response.status).toBe(200);
  const events = (await response.text())
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
  const last = events.at(-1);
  if (last.type !== "result") throw new Error(`stream ended with ${JSON.stringify(last)}`);
  return { result: last.result as T, events };
}

const setAddedAt = vi.fn(async (..._args: unknown[]) => {});

beforeEach(async () => {
  await cleanDatabase();
  clearMockSession();
  fake.catalog = {};
  fake.listingFails = new Set();
  setAddedAt.mockReset();
  setAddedAt.mockResolvedValue(undefined);
  fake.setAddedAt = setAddedAt;
});

afterAll(async () => {
  await cleanDatabase();
  await disconnectTestDb();
});

describe("POST /api/settings/added-at/drift", () => {
  it("requires a session", async () => {
    const response = await callRoute(POST, { method: "POST", body: { mode: "preview" } });
    await expectJson(response, 401);
  });

  it("validates the mode", async () => {
    await seed();
    const response = await callRoute(POST, { method: "POST", body: { mode: "everything" } });
    const body = await expectJson<{ error: string }>(response, 400);
    expect(body.error).toBe("Validation failed");
  });

  it("refuses while preservation is off", async () => {
    await seed(false);
    const response = await callRoute(POST, { method: "POST", body: { mode: "preview" } });
    const body = await expectJson<{ error: string }>(response, 409);
    expect(body.error).toMatch(/Preserve original date added/);
  });

  it("refuses without an enabled Plex library", async () => {
    const user = await createTestUser();
    setMockSession({ isLoggedIn: true, userId: user.id });
    await prisma.appSettings.create({ data: { userId: user.id, preserveOriginalAddedAt: true } });
    const jellyfin = await createTestServer(user.id, { type: "JELLYFIN" });
    await createTestLibrary(jellyfin.id, { key: "1", type: "MOVIE" });
    const response = await callRoute(POST, { method: "POST", body: { mode: "preview" } });
    await expectJson(response, 400);
  });

  it("previews only the items Plex dates later than the preserved date, and changes nothing", async () => {
    const { library } = await seed();
    await stored(library.id, "reset", ORIGINAL, "Heat");
    await stored(library.id, "same", ORIGINAL);
    await stored(library.id, "rounding", ORIGINAL);
    await stored(library.id, "earlier", RESET);
    await stored(library.id, "gone", ORIGINAL);
    fake.catalog["1"] = [
      { ratingKey: "reset", addedAt: secs(RESET) },
      { ratingKey: "same", addedAt: secs(ORIGINAL) },
      { ratingKey: "rounding", addedAt: secs(ORIGINAL) + 30 },
      { ratingKey: "earlier", addedAt: secs(ORIGINAL) },
      { ratingKey: "unstored", addedAt: secs(RESET) },
    ];

    const { result, events } = await streamResult<DriftPreview>(
      await callRoute(POST, { method: "POST", body: { mode: "preview" } }),
    );

    expect(events[0]).toMatchObject({ type: "plan", phases: [{ key: library.id }] });
    expect(result.total).toBe(1);
    expect(result.items).toEqual([
      expect.objectContaining({
        ratingKey: "reset",
        title: "Heat",
        plexAddedAt: RESET.toISOString(),
        originalAddedAt: ORIGINAL.toISOString(),
      }),
    ]);
    expect(setAddedAt).not.toHaveBeenCalled();
  });

  it("applies by re-reading the libraries and writing each out-of-sync date", async () => {
    const { server, library } = await seed();
    await stored(library.id, "a", ORIGINAL);
    await stored(library.id, "b", ORIGINAL);
    await stored(library.id, "c", ORIGINAL);
    fake.catalog["1"] = [
      { ratingKey: "a", addedAt: secs(RESET) },
      { ratingKey: "b", addedAt: secs(RESET) },
      { ratingKey: "c", addedAt: secs(ORIGINAL) },
    ];

    const { result } = await streamResult<DriftApplyResult>(
      await callRoute(POST, { method: "POST", body: { mode: "apply" } }),
    );

    expect(result).toMatchObject({ total: 2, restored: 2, failed: 0, refusedServers: [] });
    expect(setAddedAt).toHaveBeenCalledTimes(2);
    expect(setAddedAt).toHaveBeenCalledWith("1", "a", "MOVIE", ORIGINAL);
    expect(setAddedAt).toHaveBeenCalledWith("1", "b", "MOVIE", ORIGINAL);
    expect(server.id).toBeTruthy();
  });

  it("reports a server that refuses the edit and a library it cannot read", async () => {
    const { server, library } = await seed();
    const other = await createTestLibrary(server.id, { key: "2", type: "MOVIE", title: "Other" });
    await stored(library.id, "a", ORIGINAL);
    fake.catalog["1"] = [{ ratingKey: "a", addedAt: secs(RESET) }];
    fake.listingFails.add("2");
    setAddedAt.mockRejectedValue(Object.assign(new Error("Forbidden"), { response: { status: 403 } }));

    const { result } = await streamResult<DriftApplyResult>(
      await callRoute(POST, { method: "POST", body: { mode: "apply" } }),
    );

    expect(result.restored).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.refusedServers).toEqual([server.name]);
    expect(result.libraries.find((l) => l.libraryTitle === "Other")?.error).toBe("listing failed");
    expect(other.id).toBeTruthy();
  });
});
