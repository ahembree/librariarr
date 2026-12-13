/**
 * Which person identities are one person (`recomputePersonLinks`): never a
 * name alone — an external id in common, or a name and a title in common.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import {
  createTestUser,
  createTestServer,
  createTestLibrary,
  createTestMediaItem,
  createTestPersonSource,
  createTestCredit,
  createTestSeriesCredit,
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

import { recomputePersonLinks } from "@/lib/people/person-links";

const prisma = getTestPrisma();

interface World {
  plexId: string;
  jellyfinId: string;
  plexMovies: string;
  jellyfinMovies: string;
}

async function world(): Promise<World> {
  const user = await createTestUser();
  const plex = await createTestServer(user.id, { type: "PLEX", name: "Plex" });
  const jellyfin = await createTestServer(user.id, { type: "JELLYFIN", name: "Jellyfin" });
  return {
    plexId: plex.id,
    jellyfinId: jellyfin.id,
    plexMovies: (await createTestLibrary(plex.id, { type: "MOVIE" })).id,
    jellyfinMovies: (await createTestLibrary(jellyfin.id, { type: "MOVIE" })).id,
  };
}

/** A movie with a dedup key, so two copies of it are one title. */
async function movie(libraryId: string, dedupKey: string) {
  const item = await createTestMediaItem(libraryId, { title: dedupKey });
  await prisma.mediaItem.update({ where: { id: item.id }, data: { dedupKey } });
  return item;
}

const plexSource = (name: string, id: string) => createTestPersonSource(name, { key: `plex:${id}` });
const jfSource = (w: World, name: string, id: string, extra?: { tmdbId?: string; imdbId?: string; serverId?: string }) =>
  createTestPersonSource(name, {
    key: `jf:${extra?.serverId ?? w.jellyfinId}:${id}`,
    mediaServerId: extra?.serverId ?? w.jellyfinId,
    tmdbId: extra?.tmdbId ?? null,
    imdbId: extra?.imdbId ?? null,
  });

async function personOf(sourceId: string) {
  return (await prisma.personSource.findUniqueOrThrow({ where: { id: sourceId } })).personId;
}

beforeEach(async () => {
  await cleanDatabase();
});
afterAll(async () => {
  await disconnectTestDb();
});

describe("recomputePersonLinks", () => {
  it("never joins two people on their name alone", async () => {
    const w = await world();
    const a = await plexSource("Alex Example", "a");
    const b = await jfSource(w, "Alex Example", "p1");
    await createTestCredit((await movie(w.plexMovies, "movie:tmdb:1")).id, a);
    await createTestCredit((await movie(w.jellyfinMovies, "movie:tmdb:2")).id, b);

    expect(await recomputePersonLinks()).toEqual({ merged: 0 });
    expect(await personOf(a.id)).not.toBe(await personOf(b.id));
    expect(await prisma.person.count()).toBe(2);
  });

  it("joins a Plex and a Jellyfin identity that share a name and a movie", async () => {
    const w = await world();
    const a = await plexSource("Alex Example", "a");
    const b = await jfSource(w, "alex  EXAMPLE", "p1");
    await createTestCredit((await movie(w.plexMovies, "movie:tmdb:1")).id, a);
    await createTestCredit((await movie(w.jellyfinMovies, "movie:tmdb:1")).id, b, { kind: "DIRECTOR" });

    expect(await recomputePersonLinks()).toEqual({ merged: 1 });
    expect(await personOf(a.id)).toBe(await personOf(b.id));
    expect(await prisma.person.count()).toBe(1);
    // Nothing left to join: a second pass changes nothing.
    expect(await recomputePersonLinks()).toEqual({ merged: 0 });
  });

  it("keeps the older person, so a link to it still resolves", async () => {
    const w = await world();
    const a = await plexSource("Alex Example", "a");
    const b = await jfSource(w, "Alex Example", "p1");
    await prisma.person.update({ where: { id: a.personId }, data: { createdAt: new Date("2024-01-01T00:00:00Z") } });
    await prisma.person.update({ where: { id: b.personId }, data: { createdAt: new Date("2025-01-01T00:00:00Z") } });
    await createTestCredit((await movie(w.plexMovies, "movie:tmdb:1")).id, a);
    await createTestCredit((await movie(w.jellyfinMovies, "movie:tmdb:1")).id, b);

    await recomputePersonLinks();
    expect(await personOf(b.id)).toBe(a.personId);
    expect(await prisma.person.findUnique({ where: { id: b.personId } })).toBeNull();
  });

  it("joins on a show in common, through an episode on one side and the show's cast on the other", async () => {
    const w = await world();
    const plexShows = (await createTestLibrary(w.plexId, { type: "SERIES" })).id;
    const jellyfinShows = (await createTestLibrary(w.jellyfinId, { type: "SERIES" })).id;
    const a = await plexSource("Alex Example", "a");
    const b = await jfSource(w, "Alex Example", "p1");
    const episode = await createTestMediaItem(plexShows, { type: "SERIES", parentTitle: "Show 1", seriesKey: "tvdb:10" });
    await createTestCredit(episode.id, a);
    await createTestSeriesCredit(jellyfinShows, { showRatingKey: "500", seriesKey: "tvdb:10" }, b);

    expect(await recomputePersonLinks()).toEqual({ merged: 1 });
    expect(await personOf(a.id)).toBe(await personOf(b.id));
  });

  it("does not treat a title-only show key or a key unrelated items share as a title in common", async () => {
    const w = await world();
    const plexShows = (await createTestLibrary(w.plexId, { type: "SERIES" })).id;
    const jellyfinShows = (await createTestLibrary(w.jellyfinId, { type: "SERIES" })).id;
    const a = await plexSource("Alex Example", "a");
    const b = await jfSource(w, "Alex Example", "p1");
    await createTestCredit((await createTestMediaItem(plexShows, { type: "SERIES", parentTitle: "Show 1", seriesKey: "title:show 1" })).id, a);
    await createTestCredit((await createTestMediaItem(jellyfinShows, { type: "SERIES", parentTitle: "Show 1", seriesKey: "title:show 1" })).id, b);
    // A movie with neither an id nor a year: a key any untitled file shares.
    await createTestCredit((await movie(w.plexMovies, "movie:title:untitled:")).id, a);
    await createTestCredit((await movie(w.jellyfinMovies, "movie:title:untitled:")).id, b);

    expect(await recomputePersonLinks()).toEqual({ merged: 0 });
  });

  it("does not treat a show key made from a rating key as a title in common", async () => {
    const w = await world();
    const plexShows = (await createTestLibrary(w.plexId, { type: "SERIES" })).id;
    const jellyfinShows = (await createTestLibrary(w.jellyfinId, { type: "SERIES" })).id;
    const a = await createTestPersonSource("Alex Example", { key: `plextag:${w.plexId}:7`, mediaServerId: w.plexId });
    const b = await jfSource(w, "Alex Example", "p1");
    // Two unrelated shows with neither an id nor a title, that happen to share a rating key.
    await createTestSeriesCredit(plexShows, { showRatingKey: "123", seriesKey: "show:123" }, a);
    await createTestSeriesCredit(jellyfinShows, { showRatingKey: "123", seriesKey: "show:123" }, b);
    await createTestCredit((await createTestMediaItem(plexShows, { type: "SERIES", parentTitle: "", seriesKey: "show:123" })).id, a);
    await createTestCredit((await createTestMediaItem(jellyfinShows, { type: "SERIES", parentTitle: "", seriesKey: "show:123" })).id, b);

    expect(await recomputePersonLinks()).toEqual({ merged: 0 });
    expect(await personOf(a.id)).not.toBe(await personOf(b.id));
  });

  it("never joins two Plex people by name, even in the same movie", async () => {
    const w = await world();
    const a = await plexSource("Alex Example", "one");
    const b = await plexSource("Alex Example", "two");
    const item = await movie(w.plexMovies, "movie:tmdb:1");
    await createTestCredit(item.id, a);
    await createTestCredit(item.id, b);

    expect(await recomputePersonLinks()).toEqual({ merged: 0 });
    expect(await personOf(a.id)).not.toBe(await personOf(b.id));
  });

  it("never joins two people of one Jellyfin server by name", async () => {
    const w = await world();
    const a = await jfSource(w, "Alex Example", "p1");
    const b = await jfSource(w, "Alex Example", "p2");
    const item = await movie(w.jellyfinMovies, "movie:tmdb:1");
    await createTestCredit(item.id, a);
    await createTestCredit(item.id, b);
    expect(await recomputePersonLinks()).toEqual({ merged: 0 });
  });

  it("does not let one Jellyfin entry pull two different Plex people together", async () => {
    const w = await world();
    // Two different people on Plex who share a name; Jellyfin keeps one entry
    // for the name, credited on both people's films.
    const first = await plexSource("Alex Example", "one");
    const second = await plexSource("Alex Example", "two");
    const merged = await jfSource(w, "Alex Example", "p1");
    for (const key of ["movie:tmdb:1", "movie:tmdb:2"]) {
      await createTestCredit((await movie(w.plexMovies, key)).id, first);
      await createTestCredit((await movie(w.jellyfinMovies, key)).id, merged);
    }
    await createTestCredit((await movie(w.plexMovies, "movie:tmdb:3")).id, second);
    await createTestCredit((await movie(w.jellyfinMovies, "movie:tmdb:3")).id, merged);

    expect(await recomputePersonLinks()).toEqual({ merged: 1 });
    // It joins the one it shares the most titles with, and only that one.
    expect(await personOf(merged.id)).toBe(await personOf(first.id));
    expect(await personOf(second.id)).not.toBe(await personOf(first.id));
    expect(await recomputePersonLinks()).toEqual({ merged: 0 });
    expect(await personOf(second.id)).not.toBe(await personOf(first.id));
  });

  it("joins two servers' identities that share a TMDB or an IMDb id, whatever their names", async () => {
    const w = await world();
    const user = await prisma.user.findFirstOrThrow();
    const emby = await createTestServer(user.id, { type: "EMBY", name: "Emby" });
    const a = await jfSource(w, "Alex Example", "p1", { tmdbId: "555" });
    const b = await jfSource(w, "A. Example", "e1", { tmdbId: "555", serverId: emby.id });
    const c = await jfSource(w, "Sam Sample", "p2", { imdbId: "nm0000001" });
    const d = await jfSource(w, "Sam Sample", "e2", { imdbId: "nm0000001", serverId: emby.id });
    const other = await jfSource(w, "Alex Example", "e3", { tmdbId: "556", serverId: emby.id });

    expect(await recomputePersonLinks()).toEqual({ merged: 2 });
    expect(await personOf(a.id)).toBe(await personOf(b.id));
    expect(await personOf(c.id)).toBe(await personOf(d.id));
    expect(await personOf(other.id)).not.toBe(await personOf(a.id));
  });

  it("joins a chain of identities into one person", async () => {
    const w = await world();
    const user = await prisma.user.findFirstOrThrow();
    const emby = await createTestServer(user.id, { type: "EMBY", name: "Emby" });
    const embyMovies = (await createTestLibrary(emby.id, { type: "MOVIE" })).id;
    const plex = await plexSource("Alex Example", "a");
    const jf = await jfSource(w, "Alex Example", "p1", { tmdbId: "555" });
    const em = await jfSource(w, "Alex Example", "e1", { tmdbId: "555", serverId: emby.id });
    await createTestCredit((await movie(w.plexMovies, "movie:tmdb:1")).id, plex);
    await createTestCredit((await movie(embyMovies, "movie:tmdb:1")).id, em);

    expect(await recomputePersonLinks()).toEqual({ merged: 2 });
    const person = await personOf(plex.id);
    expect(await personOf(jf.id)).toBe(person);
    expect(await personOf(em.id)).toBe(person);
    expect(await prisma.person.count()).toBe(1);
  });

  it("joins later, when a title in common first appears", async () => {
    const w = await world();
    const a = await plexSource("Alex Example", "a");
    const b = await jfSource(w, "Alex Example", "p1");
    await createTestCredit((await movie(w.plexMovies, "movie:tmdb:1")).id, a);
    await createTestCredit((await movie(w.jellyfinMovies, "movie:tmdb:2")).id, b);
    expect(await recomputePersonLinks()).toEqual({ merged: 0 });

    await createTestCredit((await movie(w.jellyfinMovies, "movie:tmdb:1")).id, b);
    expect(await recomputePersonLinks()).toEqual({ merged: 1 });
    expect(await personOf(a.id)).toBe(await personOf(b.id));
  });

  it("limits a scoped pass to pairs naming one of the given identities", async () => {
    const w = await world();
    const a = await plexSource("Alex Example", "a");
    const b = await jfSource(w, "Alex Example", "p1");
    const c = await plexSource("Sam Sample", "c");
    const d = await jfSource(w, "Sam Sample", "p2");
    await createTestCredit((await movie(w.plexMovies, "movie:tmdb:1")).id, a);
    await createTestCredit((await movie(w.jellyfinMovies, "movie:tmdb:1")).id, b);
    await createTestCredit((await movie(w.plexMovies, "movie:tmdb:2")).id, c);
    await createTestCredit((await movie(w.jellyfinMovies, "movie:tmdb:2")).id, d);

    expect(await recomputePersonLinks({ sourceIds: [] })).toEqual({ merged: 0 });
    expect(await recomputePersonLinks({ sourceIds: [b.id] })).toEqual({ merged: 1 });
    expect(await personOf(a.id)).toBe(await personOf(b.id));
    expect(await personOf(c.id)).not.toBe(await personOf(d.id));
    expect(await recomputePersonLinks()).toEqual({ merged: 1 });
    expect(await personOf(c.id)).toBe(await personOf(d.id));
  });
});
