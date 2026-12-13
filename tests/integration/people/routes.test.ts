/**
 * People through the routes: `GET /api/people/[id]`, `GET /api/people`, the
 * `personId` filter of the Movies and Series listings, and the credits on an
 * item's record.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import {
  callRoute,
  callRouteWithParams,
  expectJson,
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

import { GET as getPerson } from "@/app/api/people/[id]/route";
import { GET as searchPeopleRoute } from "@/app/api/people/route";
import { GET as listMovies } from "@/app/api/media/movies/route";
import { GET as listSeries } from "@/app/api/media/series/grouped/route";
import { GET as getMedia } from "@/app/api/media/[id]/route";
import { appCache } from "@/lib/cache/memory-cache";

const prisma = getTestPrisma();

interface Credit { kind: string; character: string | null; episodeCount: number | null }
interface PersonBody {
  person: {
    id: string;
    name: string;
    imageUrl: string | null;
    keys: string[];
    counts: { movies: number; series: number };
    kinds: Record<string, { movies: number; series: number }>;
    sameName: Array<{ id: string; name: string; creditCount: number }>;
  };
}

async function signIn() {
  const user = await createTestUser();
  setMockSession({ userId: user.id, isLoggedIn: true });
  return user;
}

async function library(userId: string, type: "MOVIE" | "SERIES", serverType: "PLEX" | "JELLYFIN" = "PLEX", name?: string) {
  const server = await createTestServer(userId, { type: serverType, name: name ?? `${serverType} ${type}` });
  const lib = await createTestLibrary(server.id, { type });
  return { serverId: server.id, libraryId: lib.id };
}

/** An episode of a show, with the show's rating key on it as the sync stores it. */
async function episode(libraryId: string, show: { title: string; seriesKey: string; ratingKey: string }, n: number) {
  const item = await createTestMediaItem(libraryId, {
    type: "SERIES", title: `Episode ${n}`, parentTitle: show.title, seriesKey: show.seriesKey, seasonNumber: 1, episodeNumber: n,
  });
  await prisma.mediaItem.update({ where: { id: item.id }, data: { grandparentRatingKey: show.ratingKey } });
  return item;
}

const person = (id: string, query = "") =>
  callRouteWithParams(getPerson, { id }, { url: `/api/people/${id}${query}` });

beforeEach(async () => {
  await cleanDatabase();
  clearMockSession();
  appCache.clear();
});
afterAll(async () => {
  await disconnectTestDb();
});

describe("GET /api/people/[id]", () => {
  it("returns 401 without auth", async () => {
    const body = await expectJson<{ error: string }>(await person("x"), 401);
    expect(body.error).toBe("Unauthorized");
  });

  it("is a 404 for an unknown person, and for a person with no credit on the caller's servers", async () => {
    const user = await signIn();
    await library(user.id, "MOVIE");
    await expectJson(await person("nobody"), 404);

    const stranger = await createTestPersonSource("Alex Example");
    await expectJson(await person(stranger.personId), 404);

    // Credited only on another account's server.
    const other = await createTestUser();
    const theirs = await library(other.id, "MOVIE");
    await createTestCredit((await createTestMediaItem(theirs.libraryId)).id, stranger);
    await expectJson(await person(stranger.personId), 404);
  });

  it("counts a person's movies and shows, per kind of credit", async () => {
    const user = await signIn();
    const movies = await library(user.id, "MOVIE");
    const shows = await library(user.id, "SERIES");
    const alex = await createTestPersonSource("Alex Example", { key: "plex:a" });
    const m1 = await createTestMediaItem(movies.libraryId, { title: "Movie 1" });
    const m2 = await createTestMediaItem(movies.libraryId, { title: "Movie 2" });
    await createTestCredit(m1.id, alex, { character: "Lead" });
    await createTestCredit(m1.id, alex, { kind: "DIRECTOR" });
    await createTestCredit(m2.id, alex, { kind: "DIRECTOR" });
    const show = { title: "Show 1", seriesKey: "tvdb:1", ratingKey: "100" };
    await episode(shows.libraryId, show, 1);
    await createTestSeriesCredit(shows.libraryId, { showRatingKey: "100", seriesKey: "tvdb:1" }, alex, { character: "Regular" });

    const { person: body } = await expectJson<PersonBody>(await person(alex.personId), 200);
    expect(body).toMatchObject({
      id: alex.personId,
      name: "Alex Example",
      keys: ["plex:a"],
      counts: { movies: 2, series: 1 },
      kinds: {
        ACTOR: { movies: 1, series: 1 },
        DIRECTOR: { movies: 2, series: 0 },
        WRITER: { movies: 0, series: 0 },
      },
      sameName: [],
    });
    expect(body.imageUrl).toBeNull();
  });

  it("points at a credit that has a photo, on an item first and else on a show", async () => {
    const user = await signIn();
    const movies = await library(user.id, "MOVIE");
    const shows = await library(user.id, "SERIES");
    const alex = await createTestPersonSource("Alex Example", { thumb: "https://img.example.com/a.jpg" });
    const sam = await createTestPersonSource("Sam Sample", { thumb: "https://img.example.com/s.jpg" });
    const film = await createTestMediaItem(movies.libraryId);
    await createTestCredit(film.id, "Casey Cast");
    await createTestCredit(film.id, alex);
    const ep = await episode(shows.libraryId, { title: "Show 1", seriesKey: "tvdb:1", ratingKey: "100" }, 1);
    await createTestSeriesCredit(shows.libraryId, { showRatingKey: "100", seriesKey: "tvdb:1" }, "Dana Director", { kind: "DIRECTOR" });
    await createTestSeriesCredit(shows.libraryId, { showRatingKey: "100", seriesKey: "tvdb:1" }, sam);

    const a = await expectJson<PersonBody>(await person(alex.personId), 200);
    expect(a.person.imageUrl).toBe(`/api/media/${film.id}/image?type=credit&kind=ACTOR&index=1`);
    const s = await expectJson<PersonBody>(await person(sam.personId), 200);
    expect(s.person.imageUrl).toBe(`/api/media/${ep.id}/image?type=seriesCredit&kind=ACTOR&index=0`);
  });

  it("lists the other people who share the name, and never merges them", async () => {
    const user = await signIn();
    const movies = await library(user.id, "MOVIE");
    const first = await createTestPersonSource("Alex Example", { key: "plex:one" });
    const second = await createTestPersonSource("alex  example", { key: "plex:two" });
    const uncredited = await createTestPersonSource("Alex Example", { key: "plex:three" });
    await createTestCredit((await createTestMediaItem(movies.libraryId, { title: "Movie 1" })).id, first);
    const m2 = await createTestMediaItem(movies.libraryId, { title: "Movie 2" });
    const m3 = await createTestMediaItem(movies.libraryId, { title: "Movie 3" });
    await createTestCredit(m2.id, second);
    await createTestCredit(m3.id, second);

    const body = await expectJson<PersonBody>(await person(first.personId), 200);
    expect(body.person.counts).toEqual({ movies: 1, series: 0 });
    expect(body.person.sameName).toEqual([{ id: second.personId, name: "alex  example", creditCount: 2 }]);
    expect(body.person.sameName.map((p) => p.id)).not.toContain(uncredited.personId);
  });

  it("counts one movie once when two servers hold it, through every identity of the person", async () => {
    const user = await signIn();
    const plex = await library(user.id, "MOVIE", "PLEX", "Plex");
    const jellyfin = await library(user.id, "MOVIE", "JELLYFIN", "Jellyfin");
    const onPlex = await createTestPersonSource("Alex Example", { key: "plex:a" });
    const onJellyfin = await createTestPersonSource("Alex Example", {
      key: `jf:${jellyfin.serverId}:p1`, mediaServerId: jellyfin.serverId, personId: onPlex.personId,
    });
    const a = await createTestMediaItem(plex.libraryId, { title: "Movie 1" });
    const b = await createTestMediaItem(jellyfin.libraryId, { title: "Movie 1" });
    await prisma.mediaItem.updateMany({ where: { id: { in: [a.id, b.id] } }, data: { dedupKey: "movie:tmdb:1" } });
    await prisma.mediaItem.update({ where: { id: b.id }, data: { dedupCanonical: false } });
    await createTestCredit(a.id, onPlex);
    await createTestCredit(b.id, onJellyfin);
    const onlyJellyfin = await createTestMediaItem(jellyfin.libraryId, { title: "Movie 2" });
    await createTestCredit(onlyJellyfin.id, onJellyfin);

    const body = await expectJson<PersonBody>(await person(onPlex.personId), 200);
    expect(body.person.counts.movies).toBe(2);
    expect(body.person.keys).toEqual([`jf:${jellyfin.serverId}:p1`, "plex:a"].sort());

    // Scoped to one server, only what that server credits.
    const scoped = await expectJson<PersonBody>(await person(onPlex.personId, `?serverId=${plex.serverId}`), 200);
    expect(scoped.person.counts.movies).toBe(1);
  });
});

describe("GET /api/people", () => {
  const search = (q: string, extra = "") => callRoute(searchPeopleRoute, { url: `/api/people?search=${encodeURIComponent(q)}${extra}` });
  type Results = { items: Array<{ id: string; name: string; keys: string[]; creditCount: number; knownFor: string[] }> };

  it("returns 401 without auth", async () => {
    await expectJson(await search("alex"), 401);
  });

  it("finds people by part of their name, most credited first, with their keys and titles", async () => {
    const user = await signIn();
    const movies = await library(user.id, "MOVIE");
    const shows = await library(user.id, "SERIES");
    const busy = await createTestPersonSource("Alex Example", { key: "plex:busy" });
    const quiet = await createTestPersonSource("Alex Example", { key: "plex:quiet" });
    const other = await createTestPersonSource("Sam Sample");
    for (const title of ["Movie 1", "Movie 2"]) {
      await createTestCredit((await createTestMediaItem(movies.libraryId, { title })).id, busy);
    }
    const lone = await createTestMediaItem(movies.libraryId, { title: "Movie 3" });
    await createTestCredit(lone.id, quiet);
    await createTestCredit(lone.id, other);
    await episode(shows.libraryId, { title: "Show 1", seriesKey: "tvdb:1", ratingKey: "100" }, 1);
    await createTestSeriesCredit(shows.libraryId, { showRatingKey: "100", seriesKey: "tvdb:1" }, busy);

    const body = await expectJson<Results>(await search("EXAMP"), 200);
    expect(body.items.map((p) => [p.id, p.keys, p.creditCount])).toEqual([
      [busy.personId, ["plex:busy"], 3],
      [quiet.personId, ["plex:quiet"], 1],
    ]);
    expect([...body.items[0].knownFor].sort()).toEqual(["Movie 1", "Movie 2", "Show 1"]);
    expect(body.items[1].knownFor).toEqual(["Movie 3"]);
  });

  it("ranks every match before cutting the list, so a much-credited person is not lost among many short names", async () => {
    const user = await signIn();
    const movies = await library(user.id, "MOVIE");
    const shared = await createTestMediaItem(movies.libraryId, { title: "Movie 1" });
    // More one-credit people with a short matching name than any cut of the candidates would keep.
    const crowd = 320;
    const people = await getTestPrisma().person.createManyAndReturn({
      data: Array.from({ length: crowd }, (_, n) => ({ name: `Sam ${n}` })),
    });
    const sources = await getTestPrisma().personSource.createManyAndReturn({
      data: people.map((person, n) => ({ key: `plex:crowd${n}`, personId: person.id, name: person.name, nameKey: person.name.toLowerCase() })),
    });
    await getTestPrisma().mediaItemCredit.createMany({
      data: sources.map((source, n) => ({ mediaItemId: shared.id, kind: "WRITER" as const, position: n, personSourceId: source.id })),
    });
    const busy = await createTestPersonSource("Alexandria Samantha Example-Sample", { key: "plex:busy" });
    for (const title of ["Movie 2", "Movie 3", "Movie 4"]) {
      await createTestCredit((await createTestMediaItem(movies.libraryId, { title })).id, busy);
    }

    const body = await expectJson<Results>(await search("sam"), 200);
    expect(body.items[0]).toMatchObject({ id: busy.personId, creditCount: 3 });
  });

  it("treats % and _ as text, answers nothing for a blank search, and leaves out people with no credit here", async () => {
    const user = await signIn();
    const movies = await library(user.id, "MOVIE");
    const alex = await createTestPersonSource("Alex Example");
    await createTestCredit((await createTestMediaItem(movies.libraryId)).id, alex);
    await createTestPersonSource("Alex Elsewhere");

    expect((await expectJson<Results>(await search("%"), 200)).items).toEqual([]);
    expect((await expectJson<Results>(await search("a_ex"), 200)).items).toEqual([]);
    expect((await expectJson<Results>(await search("   "), 200)).items).toEqual([]);
    expect((await expectJson<Results>(await search("alex"), 200)).items.map((p) => p.name)).toEqual(["Alex Example"]);
  });

  it("puts an exact name ahead of longer names that contain it, and honours limit", async () => {
    const user = await signIn();
    const movies = await library(user.id, "MOVIE");
    const exact = await createTestPersonSource("Sam Lee");
    const longer = await createTestPersonSource("Sam Leeson");
    const film = await createTestMediaItem(movies.libraryId, { title: "Movie 1" });
    await createTestCredit(film.id, exact);
    await createTestCredit(film.id, longer);
    await createTestCredit((await createTestMediaItem(movies.libraryId, { title: "Movie 2" })).id, longer);

    const body = await expectJson<Results>(await search("sam lee"), 200);
    expect(body.items.map((p) => p.name)).toEqual(["Sam Lee", "Sam Leeson"]);
    const one = await expectJson<Results>(await search("sam lee", "&limit=1"), 200);
    expect(one.items.map((p) => p.name)).toEqual(["Sam Lee"]);
  });
});

describe("GET /api/media/movies?personId=", () => {
  type Movies = { items: Array<{ id: string; title: string; credit?: Credit[] }>; index?: { total: number } };
  const list = (query: string) => callRoute(listMovies, { url: `/api/media/movies?${query}` });

  it("lists only the person's movies, each with how they are credited", async () => {
    const user = await signIn();
    const movies = await library(user.id, "MOVIE");
    const alex = await createTestPersonSource("Alex Example");
    const m1 = await createTestMediaItem(movies.libraryId, { title: "Movie 1" });
    const m2 = await createTestMediaItem(movies.libraryId, { title: "Movie 2" });
    await createTestMediaItem(movies.libraryId, { title: "Movie 3" });
    await createTestCredit(m1.id, alex, { character: "Lead" });
    await createTestCredit(m1.id, alex, { kind: "WRITER" });
    await createTestCredit(m2.id, alex, { kind: "DIRECTOR" });
    await createTestCredit(m2.id, "Sam Sample");

    const all = await expectJson<Movies>(await list(`personId=${alex.personId}&index=1`), 200);
    expect(all.items.map((m) => [m.title, m.credit])).toEqual([
      ["Movie 1", [{ kind: "ACTOR", character: "Lead", episodeCount: null }, { kind: "WRITER", character: null, episodeCount: null }]],
      ["Movie 2", [{ kind: "DIRECTOR", character: null, episodeCount: null }]],
    ]);
    expect(all.index?.total).toBe(2);

    const directed = await expectJson<Movies>(await list(`personId=${alex.personId}&creditKind=DIRECTOR`), 200);
    expect(directed.items.map((m) => m.title)).toEqual(["Movie 2"]);
    // An unknown kind is no kind.
    const loose = await expectJson<Movies>(await list(`personId=${alex.personId}&creditKind=PRODUCER`), 200);
    expect(loose.items).toHaveLength(2);
    // Combined with the listing's own filters.
    const searched = await expectJson<Movies>(await list(`personId=${alex.personId}&search=${encodeURIComponent("Movie 1")}`), 200);
    expect(searched.items.map((m) => m.title)).toEqual(["Movie 1"]);
  });

  it("lists nothing for an unknown person, and rows carry no credit without the filter", async () => {
    const user = await signIn();
    const movies = await library(user.id, "MOVIE");
    await createTestCredit((await createTestMediaItem(movies.libraryId)).id, "Alex Example");

    expect((await expectJson<Movies>(await list("personId=nobody"), 200)).items).toEqual([]);
    const plain = await expectJson<Movies>(await list("limit=10"), 200);
    expect(plain.items).toHaveLength(1);
    expect(plain.items[0]).not.toHaveProperty("credit");
  });

  it("lists the canonical copy of a movie credited only on another server's copy", async () => {
    const user = await signIn();
    const plex = await library(user.id, "MOVIE", "PLEX", "Plex");
    const jellyfin = await library(user.id, "MOVIE", "JELLYFIN", "Jellyfin");
    const canonical = await createTestMediaItem(plex.libraryId, { title: "Movie 1" });
    const copy = await createTestMediaItem(jellyfin.libraryId, { title: "Movie 1" });
    await prisma.mediaItem.updateMany({ where: { id: { in: [canonical.id, copy.id] } }, data: { dedupKey: "movie:tmdb:1" } });
    await prisma.mediaItem.update({ where: { id: copy.id }, data: { dedupCanonical: false } });
    const alex = await createTestPersonSource("Alex Example", { key: `jf:${jellyfin.serverId}:p1`, mediaServerId: jellyfin.serverId });
    await createTestCredit(copy.id, alex, { character: "Lead" });

    const body = await expectJson<Movies>(await list(`personId=${alex.personId}`), 200);
    expect(body.items.map((m) => [m.id, m.credit])).toEqual([
      [canonical.id, [{ kind: "ACTOR", character: "Lead", episodeCount: null }]],
    ]);
  });

  it("never lists another account's movie", async () => {
    const user = await signIn();
    await library(user.id, "MOVIE");
    const other = await createTestUser();
    const theirs = await library(other.id, "MOVIE");
    const alex = await createTestPersonSource("Alex Example");
    await createTestCredit((await createTestMediaItem(theirs.libraryId)).id, alex);
    expect((await expectJson<Movies>(await list(`personId=${alex.personId}`), 200)).items).toEqual([]);
  });
});

describe("GET /api/media/series/grouped?personId=", () => {
  type Series = { series: Array<{ parentTitle: string; episodeCount: number; credit?: Credit[] }>; index?: { total: number } };
  const list = (query: string) => callRoute(listSeries, { url: `/api/media/series/grouped?${query}` });

  it("lists a show for its own cast or for credits on its episodes, whole either way", async () => {
    const user = await signIn();
    const shows = await library(user.id, "SERIES");
    const alex = await createTestPersonSource("Alex Example");
    const regular = { title: "Show 1", seriesKey: "tvdb:1", ratingKey: "100" };
    const guest = { title: "Show 2", seriesKey: "tvdb:2", ratingKey: "200" };
    const none = { title: "Show 3", seriesKey: "tvdb:3", ratingKey: "300" };
    for (const n of [1, 2, 3]) await episode(shows.libraryId, regular, n);
    await createTestSeriesCredit(shows.libraryId, { showRatingKey: "100", seriesKey: "tvdb:1" }, alex, { character: "Regular" });
    const g1 = await episode(shows.libraryId, guest, 1);
    const g2 = await episode(shows.libraryId, guest, 2);
    await episode(shows.libraryId, guest, 3);
    await createTestCredit(g1.id, alex, { character: "Visitor" });
    await createTestCredit(g2.id, alex, { character: "Visitor" });
    await createTestCredit(g2.id, alex, { kind: "DIRECTOR" });
    await episode(shows.libraryId, none, 1);

    const body = await expectJson<Series>(await list(`personId=${alex.personId}&limit=50&index=1`), 200);
    expect(body.series.map((s) => [s.parentTitle, s.episodeCount, s.credit])).toEqual([
      ["Show 1", 3, [{ kind: "ACTOR", character: "Regular", episodeCount: null }]],
      ["Show 2", 3, [
        { kind: "ACTOR", character: "Visitor", episodeCount: 2 },
        { kind: "DIRECTOR", character: null, episodeCount: 1 },
      ]],
    ]);
    expect(body.index?.total).toBe(2);

    const directed = await expectJson<Series>(await list(`personId=${alex.personId}&creditKind=DIRECTOR&limit=50`), 200);
    expect(directed.series.map((s) => [s.parentTitle, s.credit])).toEqual([
      ["Show 2", [{ kind: "DIRECTOR", character: null, episodeCount: 1 }]],
    ]);

    // The unpaged form answers the same shows.
    const everything = await expectJson<Series>(await list(`personId=${alex.personId}&limit=0`), 200);
    expect(everything.series.map((s) => s.parentTitle)).toEqual(["Show 1", "Show 2"]);
  });

  it("does not list a regular as a guest of the episodes that repeat the cast, and names no single part for several", async () => {
    const user = await signIn();
    const shows = await library(user.id, "SERIES");
    const alex = await createTestPersonSource("Alex Example");
    const show = { title: "Show 1", seriesKey: "tvdb:1", ratingKey: "100" };
    const e1 = await episode(shows.libraryId, show, 1);
    await createTestSeriesCredit(shows.libraryId, { showRatingKey: "100", seriesKey: "tvdb:1" }, alex, { character: "Regular" });
    await createTestCredit(e1.id, alex, { character: "Regular" });
    const other = { title: "Show 2", seriesKey: "tvdb:2", ratingKey: "200" };
    await createTestCredit((await episode(shows.libraryId, other, 1)).id, alex, { character: "One" });
    await createTestCredit((await episode(shows.libraryId, other, 2)).id, alex, { character: "Two" });

    const body = await expectJson<Series>(await list(`personId=${alex.personId}&limit=50`), 200);
    expect(body.series.map((s) => [s.parentTitle, s.credit])).toEqual([
      ["Show 1", [{ kind: "ACTOR", character: "Regular", episodeCount: null }]],
      ["Show 2", [{ kind: "ACTOR", character: null, episodeCount: 2 }]],
    ]);
  });

  it("lists nothing for an unknown person, combines with the title search, and adds no credit without the filter", async () => {
    const user = await signIn();
    const shows = await library(user.id, "SERIES");
    const alex = await createTestPersonSource("Alex Example");
    await createTestCredit((await episode(shows.libraryId, { title: "Show 1", seriesKey: "tvdb:1", ratingKey: "100" }, 1)).id, alex);
    await createTestCredit((await episode(shows.libraryId, { title: "Other 2", seriesKey: "tvdb:2", ratingKey: "200" }, 1)).id, alex);

    expect((await expectJson<Series>(await list("personId=nobody&limit=50"), 200)).series).toEqual([]);
    const searched = await expectJson<Series>(await list(`personId=${alex.personId}&search=Other&limit=50`), 200);
    expect(searched.series.map((s) => s.parentTitle)).toEqual(["Other 2"]);
    const plain = await expectJson<Series>(await list("limit=50"), 200);
    expect(plain.series).toHaveLength(2);
    expect(plain.series[0]).not.toHaveProperty("credit");
  });

  it("leaves out a stored show none of whose episodes are stored any more", async () => {
    const user = await signIn();
    const shows = await library(user.id, "SERIES");
    const alex = await createTestPersonSource("Alex Example");
    await createTestSeriesCredit(shows.libraryId, { showRatingKey: "900", seriesKey: "tvdb:9" }, alex);
    await createTestCredit((await episode(shows.libraryId, { title: "Show 1", seriesKey: "tvdb:1", ratingKey: "100" }, 1)).id, alex);

    const body = await expectJson<PersonBody>(await person(alex.personId), 200);
    expect(body.person.counts.series).toBe(1);
  });
});

describe("GET /api/media/[id] — credits", () => {
  type Record = {
    item: {
      credits: Array<{ kind: string; position: number; personId: string; name: string; character: string | null; hasThumb: boolean }>;
      seriesCast: Array<{ kind: string; position: number; personId: string; name: string }> | null;
    };
  };
  const media = (id: string) => callRouteWithParams(getMedia, { id }, { url: `/api/media/${id}` });

  it("names the person behind each credit of a movie, in list order per kind", async () => {
    const user = await signIn();
    const movies = await library(user.id, "MOVIE");
    const film = await createTestMediaItem(movies.libraryId);
    const alex = await createTestPersonSource("Alex Example", { thumb: "https://img.example.com/a.jpg" });
    const sam = await createTestPersonSource("Sam Sample");
    await createTestCredit(film.id, alex, { character: "Lead" });
    await createTestCredit(film.id, sam);
    await createTestCredit(film.id, sam, { kind: "DIRECTOR" });

    const body = await expectJson<Record>(await media(film.id), 200);
    expect(body.item.credits).toEqual([
      { kind: "ACTOR", position: 0, personId: alex.personId, name: "Alex Example", character: "Lead", hasThumb: true },
      { kind: "ACTOR", position: 1, personId: sam.personId, name: "Sam Sample", character: null, hasThumb: false },
      { kind: "DIRECTOR", position: 0, personId: sam.personId, name: "Sam Sample", character: null, hasThumb: false },
    ]);
    expect(body.item.seriesCast).toBeNull();
  });

  it("gives an episode its show's cast, null until the show has been stored", async () => {
    const user = await signIn();
    const shows = await library(user.id, "SERIES");
    const show = { title: "Show 1", seriesKey: "tvdb:1", ratingKey: "100" };
    const ep = await episode(shows.libraryId, show, 1);
    await createTestCredit(ep.id, "Casey Cast", { character: "Guest" });

    const before = await expectJson<Record>(await media(ep.id), 200);
    expect(before.item.seriesCast).toBeNull();
    expect(before.item.credits.map((c) => c.name)).toEqual(["Casey Cast"]);

    const alex = await createTestPersonSource("Alex Example");
    await createTestSeriesCredit(shows.libraryId, { showRatingKey: "100", seriesKey: "tvdb:1" }, alex, { character: "Regular" });
    const after = await expectJson<Record>(await media(ep.id), 200);
    expect(after.item.seriesCast).toEqual([
      { kind: "ACTOR", position: 0, personId: alex.personId, name: "Alex Example", character: "Regular", hasThumb: false },
    ]);

    // A show read and found to credit nobody is an empty list, not null.
    await prisma.seriesCredit.deleteMany();
    const empty = await expectJson<Record>(await media(ep.id), 200);
    expect(empty.item.seriesCast).toEqual([]);
  });
});
