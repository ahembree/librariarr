import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import { callRoute, expectJson, createTestUser } from "../../setup/test-helpers";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { GET, PUT } from "@/app/api/settings/user-page-layout/route";

const prisma = getTestPrisma();

const LAYOUT = {
  cards: [
    { id: "activity", size: 12 },
    { id: "top-movies", size: 6, heightPx: 400 },
    {
      id: "custom-abc",
      size: 6,
      config: { chartType: "bar", dimension: "genre" },
      display: { hidden: ["Drama"] },
    },
  ],
};

async function signIn() {
  const user = await createTestUser();
  setMockSession({ isLoggedIn: true, userId: user.id });
  return user;
}

function put(body: unknown) {
  return callRoute(PUT, { method: "PUT", body });
}

describe("/api/settings/user-page-layout", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  it("returns 401 when not authenticated", async () => {
    await expectJson(await callRoute(GET), 401);
    await expectJson(await put({ layout: LAYOUT }), 401);
  });

  it("answers no layout (the page's default) and revision 0 before one is saved", async () => {
    await signIn();
    const body = await expectJson<{ layout: unknown; revision: number }>(await callRoute(GET));
    expect(body).toEqual({ layout: null, revision: 0 });
  });

  it("saves a layout and reads it back with the next revision", async () => {
    const user = await signIn();
    const saved = await expectJson<{ layout: unknown; revision: number }>(await put({ layout: LAYOUT, revision: 0 }));
    expect(saved.revision).toBe(1);
    const read = await expectJson<{ layout: unknown; revision: number }>(await callRoute(GET));
    expect(read).toEqual({ layout: LAYOUT, revision: 1 });
    const row = await prisma.appSettings.findUnique({ where: { userId: user.id } });
    expect(row?.userPageLayout).toEqual(LAYOUT);
    // The dashboard's layout is untouched.
    expect(row?.dashboardLayout).toBeNull();
  });

  it("keeps an empty layout (every card removed)", async () => {
    await signIn();
    await expectJson(await put({ layout: { cards: [] } }));
    const read = await expectJson<{ layout: unknown }>(await callRoute(GET));
    expect(read.layout).toEqual({ cards: [] });
  });

  it("refuses a save based on an older revision", async () => {
    await signIn();
    await expectJson(await put({ layout: LAYOUT, revision: 0 }));
    const res = await put({ layout: { cards: [] }, revision: 0 });
    const body = await expectJson<{ code: string; revision: number }>(res, 409);
    expect(body).toMatchObject({ code: "stale_revision", revision: 1 });
    const read = await expectJson<{ layout: unknown }>(await callRoute(GET));
    expect(read.layout).toEqual(LAYOUT);
  });

  it("refuses a revision for a row that does not exist yet", async () => {
    await signIn();
    await expectJson(await put({ layout: LAYOUT, revision: 3 }), 409);
  });

  it("saves unconditionally without a revision", async () => {
    await signIn();
    await expectJson(await put({ layout: LAYOUT, revision: 0 }));
    const saved = await expectJson<{ revision: number }>(await put({ layout: { cards: [] } }));
    expect(saved.revision).toBe(2);
  });

  it.each([
    ["an unknown card", { cards: [{ id: "stats", size: 12 }] }],
    ["a repeated card", { cards: [{ id: "activity", size: 12 }, { id: "activity", size: 6 }] }],
    ["a size out of range", { cards: [{ id: "activity", size: 2 }] }],
    ["a malformed custom card", { cards: [{ id: "custom-x", size: 6, config: { chartType: "bar" } }] }],
    ["a config on a built-in card", { cards: [{ id: "devices", size: 6, config: { chartType: "bar", dimension: "genre" } }] }],
    ["malformed display choices", { cards: [{ id: "activity", size: 12, display: { view: "pie" } }] }],
  ])("refuses %s", async (_label, layout) => {
    await signIn();
    const body = await expectJson<{ error: string }>(await put({ layout }), 400);
    expect(body.error).toBe("Invalid user page layout");
  });

  it("refuses a body that is not a layout", async () => {
    await signIn();
    const body = await expectJson<{ error: string }>(await put({ layout: { main: [] } }), 400);
    expect(body.error).toBe("Validation failed");
  });
});
