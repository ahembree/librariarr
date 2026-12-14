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

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { GET } from "@/app/api/media/history/route";

/**
 * `user` names one account whole, repeatable; `username` splits on "|". A
 * Jellyfin or Emby account name may itself hold a "|": the user page and the
 * History page send `user`, so such an account is never read as two others.
 */
interface Body {
  items: Array<{ serverUsername: string }>;
}

async function get(query: string) {
  return expectJson<Body>(await callRoute(GET, { url: `http://localhost/api/media/history?${query}` }));
}

describe("GET /api/media/history — exact user filter", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
    const prisma = getTestPrisma();
    const user = await createTestUser();
    const server = await createTestServer(user.id, { type: "JELLYFIN" });
    const library = await createTestLibrary(server.id, { type: "MOVIE" });
    const movie = await createTestMediaItem(library.id, { type: "MOVIE", title: "Movie 1" });
    for (const [i, name] of ["a|b", "a", "b", "carol"].entries()) {
      await prisma.watchHistory.create({
        data: { mediaItemId: movie.id, mediaServerId: server.id, serverUsername: name, watchedAt: new Date(Date.UTC(2026, 0, 1 + i)) },
      });
    }
    setMockSession({ userId: user.id, isLoggedIn: true });
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  const names = (body: Body) => body.items.map((i) => i.serverUsername).sort();

  it("matches a name holding a pipe whole", async () => {
    expect(names(await get(new URLSearchParams({ user: "a|b" }).toString()))).toEqual(["a|b"]);
  });

  it("repeats for several names", async () => {
    const qs = new URLSearchParams([["user", "a|b"], ["user", "carol"]]).toString();
    expect(names(await get(qs))).toEqual(["a|b", "carol"]);
  });

  it("keeps `username` splitting on the pipe, and combines with `user`", async () => {
    expect(names(await get(new URLSearchParams({ username: "a|b" }).toString()))).toEqual(["a", "b"]);
    const qs = new URLSearchParams([["username", "a"], ["user", "carol"]]).toString();
    expect(names(await get(qs))).toEqual(["a", "carol"]);
  });

  it("refuses a user param longer than a play list takes", async () => {
    const res = await callRoute(GET, { url: `http://localhost/api/media/history?${new URLSearchParams({ user: "a".repeat(257) })}` });
    expect((await expectJson<{ error: string }>(res, 400)).error).toBe("A user param is at most 256 characters");
    await expectJson(await callRoute(GET, { url: `http://localhost/api/media/history?${new URLSearchParams({ user: "a".repeat(256) })}` }), 200);
  });

  it("refuses more than 200 user params", async () => {
    const qs = new URLSearchParams(Array.from({ length: 201 }, (_, i) => ["user", `u${i}`])).toString();
    await expectJson(await callRoute(GET, { url: `http://localhost/api/media/history?${qs}` }), 400);
  });
});

describe("GET /api/media/history — since", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
    const prisma = getTestPrisma();
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    const library = await createTestLibrary(server.id, { type: "MOVIE" });
    const movie = await createTestMediaItem(library.id, { type: "MOVIE", title: "Movie 1" });
    for (const [i, name] of ["alice", "bob", "carol"].entries()) {
      await prisma.watchHistory.create({
        data: { mediaItemId: movie.id, mediaServerId: server.id, serverUsername: name, watchedAt: new Date(Date.UTC(2026, 0, 1 + i)) },
      });
    }
    setMockSession({ userId: user.id, isLoggedIn: true });
  });

  it("keeps only the plays at or after the instant", async () => {
    const body = await get(new URLSearchParams({ since: "2026-01-02T00:00:00.000Z" }).toString());
    expect(body.items.map((i) => i.serverUsername).sort()).toEqual(["bob", "carol"]);
  });

  it("refuses a value that is not an ISO 8601 date", async () => {
    for (const since of ["yesterday", "0", "June 1", "2026-13-45"]) {
      await expectJson(await callRoute(GET, { url: `http://localhost/api/media/history?${new URLSearchParams({ since })}` }), 400);
    }
  });

  it("accepts a date alone or a date-time with an offset", async () => {
    const byDate = await get(new URLSearchParams({ since: "2026-01-03" }).toString());
    expect(byDate.items.map((i) => i.serverUsername)).toEqual(["carol"]);
    const byOffset = await get(new URLSearchParams({ since: "2026-01-02T01:00:00+01:00" }).toString());
    expect(byOffset.items.map((i) => i.serverUsername).sort()).toEqual(["bob", "carol"]);
  });
});
