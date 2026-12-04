/**
 * Lifecycle deletes tombstone the preserved date added of what they delete
 * (`src/lib/lifecycle/deleted-added-at.ts`), on every execution path — here
 * the immediate runs (`executeActionsForItems`: Execute, Query page actions).
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { createTestUser, createTestServer, createTestLibrary, createTestMediaItem } from "../../setup/test-helpers";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const executeActionMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/lifecycle/actions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/lifecycle/actions")>();
  return { ...actual, executeAction: executeActionMock };
});

import { executeActionsForItems } from "@/lib/lifecycle/run-actions";
import { captureDeletedAddedAt, forgetDeletedAddedAt } from "@/lib/lifecycle/deleted-added-at";

const prisma = getTestPrisma();

async function seed(preserve = true) {
  const user = await createTestUser();
  await prisma.appSettings.create({ data: { userId: user.id, preserveOriginalAddedAt: preserve } });
  const server = await createTestServer(user.id);
  return { user, server };
}

async function item(libraryId: string, dedupKey: string, over: Record<string, unknown> = {}) {
  const row = await createTestMediaItem(libraryId, { title: "Heat", ...over });
  await prisma.mediaItem.update({ where: { id: row.id }, data: { dedupKey } });
  return prisma.mediaItem.findUniqueOrThrow({ where: { id: row.id }, include: { externalIds: true } });
}

async function tombstones() {
  const rows = await prisma.originalAddedAt.findMany({ where: { forgottenAt: { not: null } }, orderBy: { dedupKey: "asc" } });
  return rows.map((r) => r.dedupKey);
}

const config = (actionType: string) => ({
  actionType,
  arrInstanceId: "arr-1",
  targetQualityProfileId: null,
  addImportExclusion: false,
  searchAfterAction: false,
  addArrTags: [],
  removeArrTags: [],
});
const history = { ruleSetId: null, ruleSetName: "Ad-hoc query action", ruleSetType: "MOVIE" as const, cleanupMatches: false };

beforeEach(async () => {
  await cleanDatabase();
  executeActionMock.mockReset().mockResolvedValue({});
});

afterAll(async () => {
  await cleanDatabase();
  await disconnectTestDb();
});

describe("immediate lifecycle deletes", () => {
  it("tombstone what they delete, even when a sync removes the row while the action runs", async () => {
    const { user, server } = await seed();
    const library = await createTestLibrary(server.id, { type: "MOVIE" });
    const heat = await item(library.id, "movie:tmdb:949");
    executeActionMock.mockImplementation(async () => {
      await prisma.mediaItem.delete({ where: { id: heat.id } });
      return {};
    });

    await executeActionsForItems(user.id, [heat], config("DELETE_RADARR"), new Map(), history);

    expect(await tombstones()).toEqual(["movie:tmdb:949"]);
  });

  it("leave an edition the delete did not touch with its date, and do nothing for other actions", async () => {
    const { user, server } = await seed();
    const library = await createTestLibrary(server.id, { type: "MOVIE" });
    const fourK = await item(library.id, "movie:tmdb:949");
    await item(library.id, "movie:tmdb:949");
    const other = await item(library.id, "movie:tmdb:1");

    await executeActionsForItems(user.id, [fourK], config("DELETE_RADARR"), new Map(), history);
    await executeActionsForItems(user.id, [other], config("UNMONITOR_RADARR"), new Map(), history);

    expect(await tombstones()).toEqual([]);
  });

  it("tombstone nothing when the action fails or preservation is off", async () => {
    const { user, server } = await seed(false);
    const library = await createTestLibrary(server.id, { type: "MOVIE" });
    const heat = await item(library.id, "movie:tmdb:949");
    await executeActionsForItems(user.id, [heat], config("DELETE_RADARR"), new Map(), history);
    expect(await prisma.originalAddedAt.count()).toBe(0);

    await prisma.appSettings.update({ where: { userId: user.id }, data: { preserveOriginalAddedAt: true } });
    executeActionMock.mockRejectedValueOnce(new Error("Radarr down"));
    await executeActionsForItems(user.id, [heat], config("DELETE_RADARR"), new Map(), history);
    expect(await prisma.originalAddedAt.count()).toBe(0);
  });
});

describe("captureDeletedAddedAt / forgetDeletedAddedAt", () => {
  it("covers every episode of a whole-show delete and the members an action reports deleted", async () => {
    const { server } = await seed();
    const library = await createTestLibrary(server.id, { type: "SERIES" });
    const ep = (n: number, show = "Lost", seriesKey = "tvdb:1") =>
      item(library.id, `series:${seriesKey}:s1e${n}`, { type: "SERIES", parentTitle: show, seriesKey, seasonNumber: 1, episodeNumber: n });
    const e1 = await ep(1);
    await ep(2);
    await ep(1, "Other", "tvdb:2");

    const targets = await captureDeletedAddedAt("DELETE_SONARR", e1, []);
    expect(targets?.rows).toHaveLength(2);
    await forgetDeletedAddedAt(targets);
    expect(await tombstones()).toEqual(["series:tvdb:1:s1e1", "series:tvdb:1:s1e2"]);

    const lone = await ep(5, "Other", "tvdb:2");
    const fileTargets = await captureDeletedAddedAt("DELETE_FILES_SONARR", lone, []);
    const reported = await ep(6, "Other", "tvdb:2");
    await forgetDeletedAddedAt(fileTargets, { deletedMemberIds: [reported.id] });
    expect(await tombstones()).toContain("series:tvdb:2:s1e6");
    expect(await tombstones()).toContain("series:tvdb:2:s1e5");
  });

  it("captures nothing for a non-destructive action", async () => {
    const { server } = await seed();
    const library = await createTestLibrary(server.id, { type: "MOVIE" });
    const heat = await item(library.id, "movie:tmdb:949");
    expect(await captureDeletedAddedAt("UNMONITOR_RADARR", heat, [])).toBeNull();
    await forgetDeletedAddedAt(null);
    expect(await prisma.originalAddedAt.count()).toBe(0);
  });
});
