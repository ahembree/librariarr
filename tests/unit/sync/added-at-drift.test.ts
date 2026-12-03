import { describe, it, expect, beforeEach, vi } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  mediaServer: { findMany: vi.fn() },
  mediaItem: { findMany: vi.fn() },
}));
const mockRestore = vi.hoisted(() => vi.fn());
const mockCreateClient = vi.hoisted(() => vi.fn());

vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/media-server/factory", () => ({ createMediaServerClient: mockCreateClient }));
vi.mock("@/lib/sync/original-added-at", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sync/original-added-at")>();
  return { ...actual, restoreServerAddedAt: mockRestore };
});

import {
  DRIFT_PAGE_SIZE,
  DRIFT_PREVIEW_ITEM_LIMIT,
  applyAddedAtDrift,
  driftPhases,
  findLibraryDrift,
  loadDriftServers,
  previewAddedAtDrift,
  type DriftLibrary,
  type DriftServer,
} from "@/lib/sync/added-at-drift";
import type { MediaServerClient } from "@/lib/media-server/client";

const ORIGINAL = new Date("2021-03-04T05:06:07.000Z");
const RESET = new Date("2026-05-30T10:00:00.000Z");
const secs = (d: Date) => Math.floor(d.getTime() / 1000);

const library: DriftLibrary = { id: "lib1", key: "1", title: "Shows", type: "SERIES", server: { id: "s1", name: "Plex" } };
const server: DriftServer = { id: "s1", name: "Plex", url: "http://plex", accessToken: "t", tlsSkipVerify: false, libraries: [library] };
const signal = () => new AbortController().signal;

function clientListing(items: Array<{ ratingKey: string; addedAt?: number }>, total: number | null = items.length) {
  return {
    getLibraryItemsPage: vi.fn(async (_k: string, _t: string, offset: number, limit: number) => ({
      items: items.slice(offset, offset + limit),
      total,
    })),
  } as unknown as MediaServerClient & { getLibraryItemsPage: ReturnType<typeof vi.fn> };
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("loadDriftServers / driftPhases", () => {
  it("reads enabled Plex servers with their enabled libraries and names a phase per library", async () => {
    mockPrisma.mediaServer.findMany.mockResolvedValue([
      { id: "s1", name: "Plex", url: "u", accessToken: "t", tlsSkipVerify: false, libraries: [{ id: "lib1", key: "1", title: "Shows", type: "SERIES" }] },
    ]);
    const servers = await loadDriftServers("u1");
    expect(mockPrisma.mediaServer.findMany.mock.calls[0][0].where).toEqual({ userId: "u1", enabled: true, type: "PLEX" });
    expect(servers[0].libraries[0].server).toEqual({ id: "s1", name: "Plex" });
    expect(driftPhases(servers)).toEqual([{ key: "lib1", label: "Plex · Shows" }]);
  });
});

describe("findLibraryDrift", () => {
  it("pages through the listing and names episodes by show and code", async () => {
    const listed = Array.from({ length: DRIFT_PAGE_SIZE + 1 }, (_, i) => ({ ratingKey: `k${i}`, addedAt: secs(ORIGINAL) }));
    listed[DRIFT_PAGE_SIZE] = { ratingKey: "late", addedAt: secs(RESET) };
    const client = clientListing(listed);
    mockPrisma.mediaItem.findMany.mockResolvedValue([
      { ratingKey: "late", addedAt: ORIGINAL, type: "SERIES", title: "Pilot", parentTitle: "Lost", seasonNumber: 1, episodeNumber: 1 },
      { ratingKey: "k0", addedAt: ORIGINAL, type: "SERIES", title: "x", parentTitle: "Lost", seasonNumber: 1, episodeNumber: 2 },
    ]);
    const pages: Array<[number, number | null]> = [];

    const drift = await findLibraryDrift(client, library, signal(), (read, total) => pages.push([read, total]));

    expect(client.getLibraryItemsPage).toHaveBeenCalledWith("1", "episode", 0, DRIFT_PAGE_SIZE);
    expect(pages).toEqual([[DRIFT_PAGE_SIZE, DRIFT_PAGE_SIZE + 1], [DRIFT_PAGE_SIZE + 1, DRIFT_PAGE_SIZE + 1]]);
    expect(drift.corrections).toEqual([{ ratingKey: "late", addedAt: ORIGINAL }]);
    expect(drift.items[0]).toMatchObject({ title: "Lost S01E01", libraryTitle: "Shows", serverName: "Plex" });
  });

  it("stops reading when the run is aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const client = clientListing([{ ratingKey: "a", addedAt: secs(RESET) }]);
    mockPrisma.mediaItem.findMany.mockResolvedValue([]);
    await findLibraryDrift(client, library, controller.signal);
    expect(client.getLibraryItemsPage).not.toHaveBeenCalled();
  });
});

describe("previewAddedAtDrift errors", () => {
  it("reports a library it cannot read without internal addresses", async () => {
    mockCreateClient.mockReturnValue({
      getLibraryItemsPage: vi.fn(async () => {
        throw new Error("connect ECONNREFUSED 192.168.1.10:32400");
      }),
    });
    const preview = await previewAddedAtDrift([server], vi.fn(), signal());
    expect(preview.libraries[0].error).toBeTruthy();
    expect(preview.libraries[0].error).not.toContain("192.168.1.10");
  });
});

describe("previewAddedAtDrift", () => {
  it("lists the items furthest out first, capped, with the full count", async () => {
    const count = DRIFT_PREVIEW_ITEM_LIMIT + 5;
    const listed = Array.from({ length: count }, (_, i) => ({ ratingKey: `k${i}`, addedAt: secs(RESET) + i }));
    mockCreateClient.mockReturnValue(clientListing(listed));
    mockPrisma.mediaItem.findMany.mockResolvedValue(
      listed.map((l) => ({ ratingKey: l.ratingKey, addedAt: ORIGINAL, type: "MOVIE", title: l.ratingKey, parentTitle: null, seasonNumber: null, episodeNumber: null })),
    );
    const emit = vi.fn();

    const preview = await previewAddedAtDrift([server], emit, signal());

    expect(preview.total).toBe(count);
    expect(preview.items).toHaveLength(DRIFT_PREVIEW_ITEM_LIMIT);
    expect(preview.items[0].ratingKey).toBe(`k${count - 1}`);
    expect(emit).toHaveBeenCalledWith({ type: "phase", key: "lib1" });
    expect(mockRestore).not.toHaveBeenCalled();
  });
});

describe("applyAddedAtDrift", () => {
  it("writes the corrections and counts what the server refused", async () => {
    mockCreateClient.mockReturnValue(clientListing([{ ratingKey: "a", addedAt: secs(RESET) }, { ratingKey: "b", addedAt: secs(RESET) }]));
    mockPrisma.mediaItem.findMany.mockResolvedValue([
      { ratingKey: "a", addedAt: ORIGINAL, type: "MOVIE", title: "A", parentTitle: null, seasonNumber: null, episodeNumber: null },
      { ratingKey: "b", addedAt: ORIGINAL, type: "MOVIE", title: "B", parentTitle: null, seasonNumber: null, episodeNumber: null },
    ]);
    mockRestore.mockImplementation(async (_c, _s, _l, _corrections, state: { refused: boolean }) => {
      state.refused = true;
      return { restored: 1, failed: 1, skipped: 0 };
    });

    const result = await applyAddedAtDrift([server], vi.fn(), signal());

    expect(mockRestore.mock.calls[0][2]).toEqual({ key: "1", type: "SERIES" });
    expect(mockRestore.mock.calls[0][3]).toHaveLength(2);
    // The run's signal, so a cancel stops the writes in flight.
    expect(mockRestore.mock.calls[0][5]).toBeInstanceOf(AbortSignal);
    expect(result).toMatchObject({ total: 2, restored: 1, failed: 1, skipped: 0, refusedServers: ["Plex"], cancelled: false });
  });

  it("writes nothing when every date agrees", async () => {
    mockCreateClient.mockReturnValue(clientListing([{ ratingKey: "a", addedAt: secs(ORIGINAL) }]));
    mockPrisma.mediaItem.findMany.mockResolvedValue([
      { ratingKey: "a", addedAt: ORIGINAL, type: "MOVIE", title: "A", parentTitle: null, seasonNumber: null, episodeNumber: null },
    ]);
    const result = await applyAddedAtDrift([server], vi.fn(), signal());
    expect(mockRestore).not.toHaveBeenCalled();
    expect(result).toMatchObject({ total: 0, restored: 0, failed: 0 });
  });
});
