/**
 * The people criteria (Cast, Director, Writer, Series Cast) end to end: the
 * values attached to candidates, the Query engine in each of its views, the
 * Query table's columns, and the guard that makes rule sets and query actions
 * wait until a sync has read the credits.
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
import type { QueryDefinition, QueryGroup, QueryRule } from "@/lib/query/types";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { attachCreditKeys, countPendingCredits, countShowsWithoutCast, loadCreditNames } from "@/lib/people/credit-values";
import { checkCreditsCompleteness, checkLifecycleRuleEvaluability } from "@/lib/lifecycle/evaluability";
import { executeQuery } from "@/lib/query/query-engine";
import { computeQueryColumnValues } from "@/lib/query/column-values";
import { recomputePersonLinks } from "@/lib/people/person-links";
import { appCache } from "@/lib/cache/memory-cache";
import type { ConditionGroup } from "@/lib/conditions/types";

const prisma = getTestPrisma();

function rule(field: string, operator: string, keys?: string[], extra: Partial<QueryRule> = {}): QueryRule {
  return {
    id: `${field}-${operator}`, field, operator, value: keys ? "A Person" : "", condition: "AND",
    ...(keys ? { person: { keys } } : {}), ...extra,
  };
}
const group = (rules: QueryRule[]): QueryGroup[] => [{ id: "g", condition: "AND", rules, groups: [] }];
const def = (overrides: Partial<QueryDefinition>): QueryDefinition => ({
  mediaTypes: [], serverIds: [], groups: [], sortBy: "title", sortOrder: "asc", ...overrides,
});
const titles = (r: { items: Array<Record<string, unknown>> }) => r.items.map((i) => i.title as string).sort();

/** One Plex server: three movies and two shows of two episodes, every row's credits read. */
async function seed() {
  const user = await createTestUser();
  const server = await createTestServer(user.id, { name: "Main" });
  const movies = await createTestLibrary(server.id, { type: "MOVIE", key: "m" });
  const shows = await createTestLibrary(server.id, { type: "SERIES", key: "s" });
  const alex = await createTestPersonSource("Alex Example", { key: "plex:alex" });
  const sam = await createTestPersonSource("Sam Sample", { key: "plex:sam" });
  const dana = await createTestPersonSource("Dana Director", { key: "plex:dana" });

  const m1 = await createTestMediaItem(movies.id, { title: "Movie 1" });
  const m2 = await createTestMediaItem(movies.id, { title: "Movie 2" });
  const m3 = await createTestMediaItem(movies.id, { title: "Movie 3" });
  await createTestCredit(m1.id, alex, { character: "Lead" });
  await createTestCredit(m1.id, dana, { kind: "DIRECTOR" });
  await createTestCredit(m2.id, sam);
  await createTestCredit(m2.id, alex, { kind: "DIRECTOR" });

  const episodes: Record<string, Array<{ id: string }>> = {};
  for (const [n, show] of [[1, "Show 1"], [2, "Show 2"]] as const) {
    episodes[show] = [];
    for (const e of [1, 2]) {
      const ep = await createTestMediaItem(shows.id, {
        type: "SERIES", title: `${show} Ep ${e}`, parentTitle: show, seriesKey: `tvdb:${n}`, seasonNumber: 1, episodeNumber: e,
      });
      await prisma.mediaItem.update({ where: { id: ep.id }, data: { grandparentRatingKey: `show-${n}` } });
      episodes[show].push(ep);
    }
  }
  // Show 1: Alex in its cast. Show 2: Sam guests in its second episode, which Dana directs.
  await createTestSeriesCredit(shows.id, { showRatingKey: "show-1", seriesKey: "tvdb:1" }, alex, { character: "Regular" });
  await createTestSeriesCredit(shows.id, { showRatingKey: "show-2", seriesKey: "tvdb:2" }, dana);
  await createTestCredit(episodes["Show 2"][1].id, sam, { character: "Visitor" });
  await createTestCredit(episodes["Show 2"][1].id, dana, { kind: "DIRECTOR" });
  // Every row has been read by a sync, credited or not.
  await prisma.mediaItem.updateMany({ data: { creditsSyncedAt: new Date() } });
  return { user, server, movies, shows, alex, sam, dana, m1, m2, m3, episodes };
}

beforeEach(async () => {
  await cleanDatabase();
  appCache.clear();
});
afterAll(async () => {
  await disconnectTestDb();
});

describe("attachCreditKeys", () => {
  it("gives each row the rules' people credited on it, per field, and nothing for anyone else", async () => {
    const s = await seed();
    const rows = [{ id: s.m1.id }, { id: s.m2.id }, { id: s.m3.id }];
    await attachCreditKeys(rows, group([rule("actor", "equals", ["plex:alex"]), rule("director", "equals", ["plex:alex"])]) as ConditionGroup[]);
    const byId = new Map((rows as Array<Record<string, unknown>>).map((row) => [row.id, row]));
    expect(byId.get(s.m1.id)).toMatchObject({ actorKeys: ["plex:alex", "*"], directorKeys: [], writerKeys: [], resolvedPersonKeys: ["plex:alex"] });
    expect(byId.get(s.m2.id)).toMatchObject({ actorKeys: [], directorKeys: ["plex:alex", "*"] });
    // A movie has no show: Series Cast cannot be answered for it at all.
    expect(byId.get(s.m3.id)).toMatchObject({ actorKeys: [], directorKeys: [], seriesCastKeys: null });
  });

  it("marks who has any credit only for an Is Empty / Is Not Empty rule", async () => {
    const s = await seed();
    const rows: Array<Record<string, unknown>> = [{ id: s.m1.id }, { id: s.m2.id }, { id: s.m3.id }];
    await attachCreditKeys(rows, group([rule("director", "isNull")]) as ConditionGroup[]);
    expect(rows.map((row) => row.directorKeys)).toEqual([["*"], ["*"], []]);
    expect(rows[0].resolvedPersonKeys).toEqual([]);
  });

  it("reads a person through every identity they are joined under", async () => {
    const s = await seed();
    const jellyfin = await createTestServer(s.user.id, { type: "JELLYFIN", name: "Jellyfin" });
    const lib = await createTestLibrary(jellyfin.id, { type: "MOVIE" });
    const copy = await createTestMediaItem(lib.id, { title: "Movie 9" });
    // The same person, known to Jellyfin by another id and joined to the first.
    const other = await createTestPersonSource("Alex Example", {
      key: `jf:${jellyfin.id}:p1`, mediaServerId: jellyfin.id, personId: s.alex.personId,
    });
    await createTestCredit(copy.id, other);

    const rows: Array<Record<string, unknown>> = [{ id: copy.id }];
    // The rule was saved with only the Plex key.
    await attachCreditKeys(rows, group([rule("actor", "equals", ["plex:alex"])]) as ConditionGroup[]);
    expect([...(rows[0].actorKeys as string[])].sort()).toEqual(["*", `jf:${jellyfin.id}:p1`, "plex:alex"].sort());
  });

  it("gives every episode of a show the show's own cast, from the row or from the stored row", async () => {
    const s = await seed();
    const [e1, e2] = s.episodes["Show 1"];
    const rows: Array<Record<string, unknown>> = [
      { id: e1.id, libraryId: s.shows.id, seriesKey: "tvdb:1" },
      { id: e2.id },
      { id: s.episodes["Show 2"][0].id },
    ];
    await attachCreditKeys(rows, group([rule("seriesCast", "equals", ["plex:alex"])]) as ConditionGroup[]);
    // Show 2's cast is stored and credits somebody else.
    expect(rows.map((row) => [...(row.seriesCastKeys as string[])].sort())).toEqual([["*", "plex:alex"], ["*", "plex:alex"], ["*"]]);
  });

  it("gives no list at all to a row it cannot answer for", async () => {
    const s = await seed();
    const music = await createTestLibrary(s.server.id, { type: "MUSIC", key: "mu" });
    const track = await createTestMediaItem(music.id, { type: "MUSIC", title: "A Track", parentTitle: "Artist" });
    const unread = await createTestMediaItem(s.movies.id, { title: "Unread" });
    const rows: Array<Record<string, unknown>> = [{ id: track.id }, { id: unread.id }, { id: "no-such-item" }, {}];
    await attachCreditKeys(rows, group([rule("actor", "isNull"), rule("seriesCast", "isNull")]) as ConditionGroup[]);
    for (const row of rows) {
      expect(row).toMatchObject({ actorKeys: null, directorKeys: null, writerKeys: null, seriesCastKeys: null });
    }
  });

  it("leaves rows alone when no rule reads a people criterion", async () => {
    const rows: Array<Record<string, unknown>> = [{ id: "x" }];
    await attachCreditKeys(rows, group([rule("title", "equals")]) as ConditionGroup[]);
    expect(rows).toEqual([{ id: "x" }]);
  });
});

describe("the Query engine", () => {
  it("lists the movies a person is in the cast of, directed, or neither", async () => {
    const s = await seed();
    const run = (rules: QueryRule[]) => executeQuery(def({ mediaTypes: ["MOVIE"], groups: group(rules) }), s.user.id);

    expect(titles(await run([rule("actor", "equals", ["plex:alex"])]))).toEqual(["Movie 1"]);
    expect(titles(await run([rule("director", "equals", ["plex:alex"])]))).toEqual(["Movie 2"]);
    expect(titles(await run([rule("actor", "notEquals", ["plex:alex"])]))).toEqual(["Movie 2", "Movie 3"]);
    expect(titles(await run([rule("actor", "equals", ["plex:alex"], { negate: true })]))).toEqual(["Movie 2", "Movie 3"]);
    expect(titles(await run([rule("director", "isNull")]))).toEqual(["Movie 3"]);
    expect(titles(await run([rule("actor", "isNotNull")]))).toEqual(["Movie 1", "Movie 2"]);
    // Two people criteria together.
    expect(titles(await run([rule("actor", "equals", ["plex:alex"]), rule("director", "equals", ["plex:dana"])]))).toEqual(["Movie 1"]);
  });

  it("matches nothing for a rule naming nobody, or somebody the library does not have", async () => {
    const s = await seed();
    const run = (r: QueryRule) => executeQuery(def({ mediaTypes: ["MOVIE"], groups: group([r]) }), s.user.id);
    for (const negate of [false, true]) {
      expect((await run(rule("actor", "equals", undefined, { negate }))).items).toEqual([]);
      expect((await run(rule("actor", "notEquals", ["plex:nobody"], { negate }))).items).toEqual([]);
      expect((await run(rule("actor", "contains", ["plex:alex"], { negate }))).items).toEqual([]);
    }
  });

  it("finds shows by their own cast in the grouped view, and episodes by their own credits in the episode view", async () => {
    const s = await seed();
    const grouped = (rules: QueryRule[]) => executeQuery(def({ mediaTypes: ["SERIES"], groups: group(rules) }), s.user.id);
    const perEpisode = (rules: QueryRule[]) =>
      executeQuery(def({ mediaTypes: ["SERIES"], includeEpisodes: true, groups: group(rules) }), s.user.id);

    // The show's own cast: the whole show, every episode of it.
    const inCast = await grouped([rule("seriesCast", "equals", ["plex:alex"])]);
    expect(inCast.items.map((i) => [i.title, i.matchedEpisodes])).toEqual([["Show 1", 2]]);
    expect(titles(await perEpisode([rule("seriesCast", "equals", ["plex:alex"])]))).toEqual(["Show 1 Ep 1", "Show 1 Ep 2"]);
    expect((await grouped([rule("seriesCast", "notEquals", ["plex:alex"])])).items.map((i) => i.title)).toEqual(["Show 2"]);

    // One episode's guest and director: that episode, and its show through it.
    expect(titles(await perEpisode([rule("actor", "equals", ["plex:sam"])]))).toEqual(["Show 2 Ep 2"]);
    expect(titles(await perEpisode([rule("director", "equals", ["plex:dana"])]))).toEqual(["Show 2 Ep 2"]);
    const guest = await grouped([rule("actor", "equals", ["plex:sam"])]);
    expect(guest.items.map((i) => [i.title, i.matchedEpisodes])).toEqual([["Show 2", 1]]);
    // A show's own cast is not its episodes' cast: Dana is in Show 2's cast and directed one episode.
    expect(titles(await perEpisode([rule("seriesCast", "equals", ["plex:dana"])]))).toEqual(["Show 2 Ep 1", "Show 2 Ep 2"]);
  });

  it("answers movies and shows together when no media type is chosen", async () => {
    const s = await seed();
    // Dana directed Movie 1 and one episode of Show 2: both, in one listing.
    const all = await executeQuery(def({ groups: group([rule("director", "equals", ["plex:dana"])]) }), s.user.id);
    expect(all.items.map((i) => [i.type, i.title]).sort()).toEqual([["MOVIE", "Movie 1"], ["SERIES", "Show 2"]]);
    // And with a second criterion that forces nothing else into memory.
    const acted = await executeQuery(def({ groups: group([rule("actor", "equals", ["plex:sam"])]) }), s.user.id);
    expect(acted.items.map((i) => [i.type, i.title]).sort()).toEqual([["MOVIE", "Movie 2"], ["SERIES", "Show 2"]]);
  });

  it("answers a people criterion beside a series aggregate, in both views and with movies in scope", async () => {
    const s = await seed();
    const rules = [rule("seriesCast", "equals", ["plex:alex"]), { ...rule("availableEpisodeCount", "greaterThanOrEqual"), value: "2" }];
    const grouped = await executeQuery(def({ mediaTypes: ["SERIES"], groups: group(rules) }), s.user.id);
    expect(grouped.items.map((i) => [i.title, i.matchedEpisodes])).toEqual([["Show 1", 2]]);
    const perEpisode = await executeQuery(def({ mediaTypes: ["SERIES"], includeEpisodes: true, groups: group(rules) }), s.user.id);
    expect(titles(perEpisode)).toEqual(["Show 1 Ep 1", "Show 1 Ep 2"]);
    // A guest part, with the aggregate: only the episode the guest is in.
    const guest = [rule("actor", "equals", ["plex:sam"]), { ...rule("availableEpisodeCount", "greaterThanOrEqual"), value: "2" }];
    const guestEpisodes = await executeQuery(def({ mediaTypes: ["SERIES"], includeEpisodes: true, groups: group(guest) }), s.user.id);
    expect(titles(guestEpisodes)).toEqual(["Show 2 Ep 2"]);
    // Episode view with every type in scope and an aggregate in an OR branch:
    // the movies are judged on their own credits.
    const either: QueryGroup[] = [{
      id: "g", condition: "AND", groups: [],
      rules: [rule("director", "equals", ["plex:dana"]), { ...rule("availableEpisodeCount", "greaterThanOrEqual", undefined, { condition: "OR" }), value: "99" }],
    }];
    const mixed = await executeQuery(def({ includeEpisodes: true, groups: either }), s.user.id);
    expect(mixed.items.map((i) => i.title).sort()).toEqual(["Movie 1", "Show 2 Ep 2"]);
  });

  it("follows a person a later sync joined to another, by the key the rule was saved with", async () => {
    const s = await seed();
    const jellyfin = await createTestServer(s.user.id, { type: "JELLYFIN", name: "Jellyfin" });
    const lib = await createTestLibrary(jellyfin.id, { type: "MOVIE" });
    // Movie 1 again on Jellyfin, and a film only Jellyfin has: both credit the same name.
    const copy = await createTestMediaItem(lib.id, { title: "Movie 1 (copy)" });
    await prisma.mediaItem.update({ where: { id: s.m1.id }, data: { dedupKey: "movie:tmdb:1" } });
    await prisma.mediaItem.update({ where: { id: copy.id }, data: { dedupKey: "movie:tmdb:1" } });
    const only = await createTestMediaItem(lib.id, { title: "Movie 7" });
    const onJellyfin = await createTestPersonSource("Alex Example", { key: `jf:${jellyfin.id}:p1`, mediaServerId: jellyfin.id });
    await createTestCredit(copy.id, onJellyfin);
    await createTestCredit(only.id, onJellyfin);
    await prisma.mediaItem.updateMany({ data: { creditsSyncedAt: new Date() } });

    const run = () => executeQuery(def({ mediaTypes: ["MOVIE"], groups: group([rule("actor", "equals", ["plex:alex"])]) }), s.user.id);
    // Two entries until the shared film joins them.
    expect(titles(await run())).toEqual(["Movie 1"]);
    expect(await recomputePersonLinks()).toEqual({ merged: 1 });
    expect(titles(await run())).toEqual(["Movie 1", "Movie 1 (copy)", "Movie 7"]);
  });
});

describe("rows a people criterion cannot answer for", () => {
  it("never matches a music track, which has no credits, in either direction", async () => {
    const s = await seed();
    const music = await createTestLibrary(s.server.id, { type: "MUSIC", key: "mu" });
    await createTestMediaItem(music.id, { type: "MUSIC", title: "A Track", parentTitle: "Artist" });

    for (const r of [
      rule("actor", "notEquals", ["plex:alex"]),
      rule("director", "isNull"),
      rule("actor", "equals", ["plex:alex"], { negate: true }),
      rule("seriesCast", "notEquals", ["plex:alex"]),
    ]) {
      const all = await executeQuery(def({ groups: group([r]) }), s.user.id);
      expect(all.items.map((i) => i.type), r.id).not.toContain("MUSIC");
    }
  });

  it("never matches a movie on Series Cast, which a movie has none of", async () => {
    const s = await seed();
    for (const r of [rule("seriesCast", "notEquals", ["plex:alex"]), rule("seriesCast", "isNull"), rule("seriesCast", "isNotNull", undefined, { negate: true })]) {
      const all = await executeQuery(def({ groups: group([r]) }), s.user.id);
      expect(all.items.map((i) => i.type), r.id).not.toContain("MOVIE");
    }
  });

  it("never matches an item whose credits no sync has read, in either direction", async () => {
    const s = await seed();
    // Movie 3 credits nobody as far as is known — but it has never been read.
    await prisma.mediaItem.update({ where: { id: s.m3.id }, data: { creditsSyncedAt: null } });
    const run = (r: QueryRule) => executeQuery(def({ mediaTypes: ["MOVIE"], groups: group([r]) }), s.user.id);

    expect(titles(await run(rule("actor", "notEquals", ["plex:alex"])))).toEqual(["Movie 2"]);
    expect(titles(await run(rule("actor", "equals", ["plex:alex"], { negate: true })))).toEqual(["Movie 2"]);
    expect(titles(await run(rule("director", "isNull")))).toEqual([]);
    expect(titles(await run(rule("director", "isNotNull", undefined, { negate: true })))).toEqual([]);
    // What is known still answers.
    expect(titles(await run(rule("actor", "equals", ["plex:alex"])))).toEqual(["Movie 1"]);
  });

  it("never matches a show on Series Cast before its cast has been stored", async () => {
    const s = await seed();
    await prisma.seriesCast.deleteMany({ where: { seriesKey: "tvdb:2" } });
    const grouped = (r: QueryRule) => executeQuery(def({ mediaTypes: ["SERIES"], groups: group([r]) }), s.user.id);

    expect((await grouped(rule("seriesCast", "notEquals", ["plex:alex"]))).items).toEqual([]);
    expect((await grouped(rule("seriesCast", "isNull"))).items).toEqual([]);
    expect((await grouped(rule("seriesCast", "equals", ["plex:alex"]))).items.map((i) => i.title)).toEqual(["Show 1"]);
    // Its episodes' own credits are still answered.
    const perEpisode = await executeQuery(
      def({ mediaTypes: ["SERIES"], includeEpisodes: true, groups: group([rule("actor", "equals", ["plex:sam"])]) }), s.user.id,
    );
    expect(titles(perEpisode)).toEqual(["Show 2 Ep 2"]);
  });
});

describe("the Query table's people columns", () => {
  it("name who is credited on each row, and a show's own cast on its row", async () => {
    const s = await seed();
    const [ep1, ep2] = s.episodes["Show 2"];
    const result = await computeQueryColumnValues(s.user.id, {
      items: [
        { id: s.m1.id, grouped: false },
        { id: s.m3.id, grouped: false },
        { id: ep2.id, grouped: false },
        { id: ep1.id, grouped: true },
      ],
      fields: ["actor", "director", "writer", "seriesCast"],
      serverIds: [],
    });
    // A movie has no show: Series Cast does not apply to it.
    expect(result.values[s.m1.id]).toEqual({ actor: ["Alex Example"], director: ["Dana Director"], writer: [], seriesCast: null });
    expect(result.values[s.m3.id]).toEqual({ actor: [], director: [], writer: [], seriesCast: null });
    expect(result.values[ep2.id]).toEqual({ actor: ["Sam Sample"], director: ["Dana Director"], writer: [], seriesCast: ["Dana Director"] });
    // A show's row: its own cast, and no one episode's credits.
    expect(result.values[ep1.id]).toEqual({ actor: null, director: null, writer: null, seriesCast: ["Dana Director"] });
  });

  it("loadCreditNames keeps the servers' order and lists a name once", async () => {
    const s = await seed();
    await createTestCredit(s.m1.id, s.sam, { character: "Friend" });
    await createTestCredit(s.m1.id, s.alex, { character: "A second part" });
    const names = await loadCreditNames([{ id: s.m1.id }], ["actor", "title"]);
    expect(names.get(s.m1.id)).toEqual({ actor: ["Alex Example", "Sam Sample"] });
    expect((await loadCreditNames([{ id: s.m1.id }], ["title"])).size).toBe(0);
  });
});

describe("waiting for a sync to read the credits", () => {
  const castRule = [{ id: "g", condition: "AND" as const, rules: [rule("actor", "notEquals", ["plex:alex"])], groups: [] }];
  const seriesCastRule = [{ id: "g", condition: "AND" as const, rules: [rule("seriesCast", "isNull")], groups: [] }];

  it("is complete once every row in scope has been read", async () => {
    const s = await seed();
    expect(await countPendingCredits(s.user.id, "MOVIE")).toEqual([]);
    expect(await checkCreditsCompleteness(s.user.id, "MOVIE")).toEqual({ complete: true });
    expect(await checkLifecycleRuleEvaluability(s.user.id, "MOVIE", castRule as never, [], null, false)).toEqual({ evaluable: true });
  });

  it("refuses a people rule while any movie's credits are unread, naming the server", async () => {
    const s = await seed();
    await prisma.mediaItem.update({ where: { id: s.m3.id }, data: { creditsSyncedAt: null } });

    expect(await countPendingCredits(s.user.id, "MOVIE")).toEqual([{ name: "Main", pending: 1 }]);
    expect(await countPendingCredits(s.user.id, "SERIES")).toEqual([]);
    const result = await checkLifecycleRuleEvaluability(s.user.id, "MOVIE", castRule as never, [], null, false);
    expect(result).toMatchObject({ evaluable: false, permanent: false });
    expect((result as { reason: string }).reason).toMatch(/^Rules read cast and crew but 1 server\(s\) have items whose cast and crew a full sync has not read yet — "Main" \(1 movie\(s\)\)/);
    // A rule set asking nothing about people is not held up by it.
    const other = [{ id: "g", condition: "AND" as const, rules: [rule("title", "equals", undefined, { value: "x" })], groups: [] }];
    expect(await checkLifecycleRuleEvaluability(s.user.id, "MOVIE", other as never, [], null, false)).toEqual({ evaluable: true });
  });

  it("counts only enabled servers and libraries, and only the servers asked about", async () => {
    const s = await seed();
    const second = await createTestServer(s.user.id, { name: "Second" });
    const lib = await createTestLibrary(second.id, { type: "MOVIE" });
    await createTestMediaItem(lib.id, { title: "Unread" });

    expect(await countPendingCredits(s.user.id, "MOVIE")).toEqual([{ name: "Second", pending: 1 }]);
    expect(await countPendingCredits(s.user.id, "MOVIE", [s.server.id])).toEqual([]);
    expect(await checkCreditsCompleteness(s.user.id, "MOVIE", { serverIds: [s.server.id] })).toEqual({ complete: true });

    await prisma.library.update({ where: { id: lib.id }, data: { enabled: false } });
    expect(await countPendingCredits(s.user.id, "MOVIE")).toEqual([]);
    await prisma.library.update({ where: { id: lib.id }, data: { enabled: true } });
    await prisma.mediaServer.update({ where: { id: second.id }, data: { enabled: false } });
    expect(await countPendingCredits(s.user.id, "MOVIE")).toEqual([]);
  });

  it("makes Series Cast wait until every show's cast is stored", async () => {
    const s = await seed();
    expect(await countShowsWithoutCast(s.user.id)).toEqual([]);
    expect(await checkLifecycleRuleEvaluability(s.user.id, "SERIES", seriesCastRule as never, [], null, true)).toEqual({ evaluable: true });

    await prisma.seriesCast.deleteMany({ where: { seriesKey: "tvdb:2" } });
    expect(await countShowsWithoutCast(s.user.id)).toEqual([{ name: "Main", pending: 1 }]);
    const result = await checkLifecycleRuleEvaluability(s.user.id, "SERIES", seriesCastRule as never, [], null, true);
    expect(result).toMatchObject({ evaluable: false, permanent: false });
    expect((result as { reason: string }).reason).toContain('shows whose cast a full sync has not stored yet — "Main" (1 show(s))');
    // An episode's own credits do not wait for the shows' casts.
    const episodeRule = [{ id: "g", condition: "AND" as const, rules: [rule("director", "isNull")], groups: [] }];
    expect(await checkLifecycleRuleEvaluability(s.user.id, "SERIES", episodeRule as never, [], null, false)).toEqual({ evaluable: true });
  });

  it("never holds music, which has no credits", async () => {
    const s = await seed();
    expect(await checkCreditsCompleteness(s.user.id, "MUSIC")).toEqual({ complete: true });
  });
});
