/** Reading Jellyfin/Emby people's TMDB and IMDb ids (`fillPersonExternalIds`). */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { createTestUser, createTestServer, createTestPersonSource } from "../../setup/test-helpers";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { fillPersonExternalIds, PERSON_EXTERNAL_ID_BATCH } from "@/lib/people/external-ids";

const prisma = getTestPrisma();

async function jellyfin() {
  const user = await createTestUser();
  return createTestServer(user.id, { type: "JELLYFIN" });
}

beforeEach(async () => {
  await cleanDatabase();
});
afterAll(async () => {
  await disconnectTestDb();
});

describe("fillPersonExternalIds", () => {
  it("does nothing for a client that cannot read them (Plex)", async () => {
    const server = await jellyfin();
    expect(await fillPersonExternalIds({}, server.id)).toEqual({ checked: 0, failed: 0 });
  });

  it("stores the ids and asks for each person once", async () => {
    const server = await jellyfin();
    const a = await createTestPersonSource("Alex Example", { key: `jf:${server.id}:p1`, mediaServerId: server.id });
    const b = await createTestPersonSource("Sam Sample", { key: `jf:${server.id}:p2`, mediaServerId: server.id });
    const unknown = await createTestPersonSource("Casey Cast", { key: `jf:${server.id}:p3`, mediaServerId: server.id });
    const plex = await createTestPersonSource("Dana Director", { key: "plex:d" });
    const getPersonExternalIds = vi.fn(async (ids: string[]) => {
      expect([...ids].sort()).toEqual(["p1", "p2", "p3"]);
      return new Map([["p1", { tmdbId: "555", imdbId: "nm0000001" }], ["p2", {}]]);
    });

    expect(await fillPersonExternalIds({ getPersonExternalIds }, server.id)).toEqual({ checked: 3, failed: 0 });

    const rows = new Map((await prisma.personSource.findMany()).map((row) => [row.id, row]));
    expect(rows.get(a.id)).toMatchObject({ tmdbId: "555", imdbId: "nm0000001" });
    expect(rows.get(b.id)).toMatchObject({ tmdbId: null, imdbId: null });
    expect(rows.get(a.id)?.externalIdsCheckedAt).not.toBeNull();
    expect(rows.get(b.id)?.externalIdsCheckedAt).not.toBeNull();
    // A person the server did not return is still marked as asked.
    expect(rows.get(unknown.id)?.externalIdsCheckedAt).not.toBeNull();
    expect(rows.get(plex.id)?.externalIdsCheckedAt).toBeNull();

    expect(await fillPersonExternalIds({ getPersonExternalIds }, server.id)).toEqual({ checked: 0, failed: 0 });
    expect(getPersonExternalIds).toHaveBeenCalledTimes(1);
  });

  it("asks in batches and leaves a failed batch for the next sync", async () => {
    const server = await jellyfin();
    const total = PERSON_EXTERNAL_ID_BATCH + 5;
    for (let i = 0; i < total; i++) {
      await createTestPersonSource(`Person ${i}`, { key: `jf:${server.id}:p${i}`, mediaServerId: server.id });
    }
    let call = 0;
    const getPersonExternalIds = vi.fn(async (ids: string[]) => {
      call++;
      if (call === 2) throw new Error("timeout");
      return new Map(ids.map((id) => [id, { tmdbId: `t-${id}` }]));
    });

    expect(await fillPersonExternalIds({ getPersonExternalIds }, server.id)).toEqual({ checked: PERSON_EXTERNAL_ID_BATCH, failed: 5 });
    expect(await prisma.personSource.count({ where: { externalIdsCheckedAt: null } })).toBe(5);

    expect(await fillPersonExternalIds({ getPersonExternalIds }, server.id)).toEqual({ checked: 5, failed: 0 });
    expect(await prisma.personSource.count({ where: { tmdbId: null } })).toBe(0);
  });

  it("marks an unanswered first batch as asked once a later batch shows the lookup works", async () => {
    const server = await jellyfin();
    // Sources are read in id order: the first batch is people the server no longer has.
    const gone = await Promise.all(
      Array.from({ length: PERSON_EXTERNAL_ID_BATCH }, (_, n) =>
        createTestPersonSource(`Gone ${n}`, { key: `jf:${server.id}:gone${n}`, mediaServerId: server.id }),
      ),
    );
    const known = await createTestPersonSource("Alex Example", { key: `jf:${server.id}:p1`, mediaServerId: server.id });
    await prisma.$executeRawUnsafe(`UPDATE "PersonSource" SET "id" = 'zzz-last' WHERE "id" = $1`, known.id);
    const getPersonExternalIds = vi.fn(async (ids: string[]) =>
      ids.includes("p1") ? new Map([["p1", { tmdbId: "555" }]]) : new Map<string, { tmdbId?: string; imdbId?: string }>(),
    );

    expect(await fillPersonExternalIds({ getPersonExternalIds }, server.id)).toEqual({ checked: gone.length + 1, failed: 0 });
    expect(await prisma.personSource.count({ where: { externalIdsCheckedAt: null } })).toBe(0);
    expect(await prisma.personSource.findUniqueOrThrow({ where: { id: "zzz-last" } })).toMatchObject({ tmdbId: "555" });
    // Nobody is left to head the list next time.
    expect(await fillPersonExternalIds({ getPersonExternalIds }, server.id)).toEqual({ checked: 0, failed: 0 });
  });

  it("marks nobody as asked when the answer names none of the people asked for", async () => {
    const server = await jellyfin();
    const a = await createTestPersonSource("Alex Example", { key: `jf:${server.id}:p1`, mediaServerId: server.id });
    const b = await createTestPersonSource("Sam Sample", { key: `jf:${server.id}:p2`, mediaServerId: server.id });
    const getPersonExternalIds = vi.fn(async () => new Map<string, { tmdbId?: string; imdbId?: string }>());

    expect(await fillPersonExternalIds({ getPersonExternalIds }, server.id)).toEqual({ checked: 0, failed: 2 });
    expect(getPersonExternalIds).toHaveBeenCalledTimes(1);
    for (const row of [a, b]) {
      expect((await prisma.personSource.findUniqueOrThrow({ where: { id: row.id } })).externalIdsCheckedAt).toBeNull();
    }
  });

  it("drops an id too long to be one", async () => {
    const server = await jellyfin();
    const a = await createTestPersonSource("Alex Example", { key: `jf:${server.id}:p1`, mediaServerId: server.id });
    await fillPersonExternalIds({ getPersonExternalIds: async () => new Map([["p1", { tmdbId: "9".repeat(100), imdbId: "nm1" }]]) }, server.id);
    expect(await prisma.personSource.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ tmdbId: null, imdbId: "nm1" });
  });
});
