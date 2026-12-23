/**
 * The requester criteria (`src/lib/conditions/requester-watch.ts`): a title's
 * plays read against its own Seerr requesters, and matching nothing wherever
 * the answer is not known.
 */
import { describe, it, expect } from "vitest";
import {
  othersLastPlayedOf,
  requesterEpisodePercentagesOf,
  requesterWatchedOf,
  type SeerrRequester,
} from "@/lib/conditions/requester-watch";
import { hasPlayActivityRules, hasSeerrRules, hasSeriesAggregateRules, hasWatchedByUserRules, readsEpisodeValues, watchedEpisodesByUser } from "@/lib/conditions";
import {
  evaluateAllRulesInMemory,
  getActualValuesForAllRules,
  getMatchedCriteriaForItems,
  type SeerrMetadata,
} from "@/lib/rules/lifecycle-engine";
import { columnValueOf } from "@/lib/query/column-values";

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);

const ALICE: SeerrRequester = { name: "alice", account: "Alice" };
const BOB: SeerrRequester = { name: "bob", account: "bob" };
const LOCAL: SeerrRequester = { name: "local@example.com", account: null };

const item = (...plays: Array<[string, Date | null]>) => ({
  id: "i1",
  type: "MOVIE",
  title: "Movie 1",
  externalIds: [{ source: "TMDB", externalId: "1" }],
  watchHistory: plays.map(([serverUsername, watchedAt]) => ({ serverUsername, watchedAt })),
});
const meta = (...requesters: SeerrRequester[]): SeerrMetadata => ({
  requested: true, requestCount: requesters.length, requestDate: null,
  requestedBy: requesters.map((r) => r.name), requesters, approvalDate: null, declineDate: null,
});
const rule = (field: string, operator: string, value: string | number = "", negate = false) =>
  ({ id: `${field}-${operator}`, field, operator, value, condition: "AND" as const, negate });
const groupOf = (...rules: ReturnType<typeof rule>[]) => [{ id: "g", condition: "AND" as const, rules, groups: [] }];
const matches = (record: Record<string, unknown>, m: SeerrMetadata | undefined, ...rules: ReturnType<typeof rule>[]) =>
  evaluateAllRulesInMemory(groupOf(...rules), record, undefined, m);

const known = <T,>(value: T) => ({ known: true, value });
const unknown = { known: false };

describe("requesterWatchedOf", () => {
  it("matches the requester's account without regard to case", () => {
    expect(requesterWatchedOf(item(["ALICE", daysAgo(400)]), [ALICE])).toEqual(known(true));
    expect(requesterWatchedOf(item(["bob", daysAgo(400)]), [ALICE])).toEqual(known(false));
    expect(requesterWatchedOf(item(["alice", null]), [ALICE])).toEqual(known(true));
  });

  it("is true when every requester has watched, false when none has, and neither in between", () => {
    expect(requesterWatchedOf(item(["alice", daysAgo(1)]), [ALICE, BOB])).toEqual(unknown);
    expect(requesterWatchedOf(item(["carol", daysAgo(1)]), [ALICE, BOB])).toEqual(known(false));
    expect(requesterWatchedOf(item(["alice", daysAgo(1)], ["bob", daysAgo(1)]), [ALICE, BOB])).toEqual(known(true));
  });

  it("is unknown with nobody to ask about, or no plays loaded", () => {
    expect(requesterWatchedOf(item(), [])).toEqual(unknown);
    expect(requesterWatchedOf(item(), undefined)).toEqual(unknown);
    expect(requesterWatchedOf({ id: "i1" }, [ALICE])).toEqual(unknown);
  });

  it("is unknown with a requester whose account is not known", () => {
    expect(requesterWatchedOf(item(), [LOCAL])).toEqual(unknown);
    expect(requesterWatchedOf(item(["alice", daysAgo(1)]), [ALICE, LOCAL])).toEqual(unknown);
    expect(requesterWatchedOf(item(), [ALICE, LOCAL])).toEqual(unknown);
  });
});

describe("othersLastPlayedOf", () => {
  it("reads the latest play of anyone but the requesters", () => {
    const [recent, old] = [daysAgo(10), daysAgo(500)];
    expect(othersLastPlayedOf(item(["alice", daysAgo(1)], ["bob", old], ["carol", recent]), [ALICE])).toEqual(known(recent.toISOString()));
    expect(othersLastPlayedOf(item(["alice", daysAgo(1)], ["bob", old]), [ALICE, BOB])).toEqual(known(null));
    expect(othersLastPlayedOf(item(), [ALICE])).toEqual(known(null));
  });

  it("is unknown when the only plays by others have no date", () => {
    expect(othersLastPlayedOf(item(["bob", null]), [ALICE])).toEqual(unknown);
  });

  it("is unknown when a player could be the requester with no known account", () => {
    expect(othersLastPlayedOf(item(["bob", daysAgo(1)]), [LOCAL])).toEqual(unknown);
    expect(othersLastPlayedOf(item(["alice", daysAgo(1)]), [ALICE, LOCAL])).toEqual(known(null));
  });

  it("reads a group record's plays of any member", () => {
    const at = daysAgo(3).toISOString();
    const show = { watchedByUsers: ["Alice", "Bob"], userLastPlayedByUser: { alice: at, bob: at } };
    expect(requesterWatchedOf(show, [ALICE])).toEqual(known(true));
    expect(othersLastPlayedOf(show, [ALICE])).toEqual(known(at));
  });
});

describe("evaluating the criteria", () => {
  const watched = (negate = false) => rule("seerrRequesterWatched", "equals", "true", negate);
  const notByOthers = rule("seerrOthersLastPlayedAt", "inLastDays", 365, true);

  it("finds titles their requester watched and nobody else has in a year", () => {
    const select = (record: Record<string, unknown>, m = meta(ALICE)) => matches(record, m, watched(), notByOthers);
    expect(select(item(["alice", daysAgo(20)]))).toBe(true);
    expect(select(item(["alice", daysAgo(20)], ["bob", daysAgo(400)]))).toBe(true);
    expect(select(item(["alice", daysAgo(20)], ["bob", daysAgo(30)]))).toBe(false);
    expect(select(item(["bob", daysAgo(400)]))).toBe(false);
    // Resolved per title: the same plays, requested by bob.
    expect(select(item(["alice", daysAgo(20)], ["bob", daysAgo(400)]), meta(BOB))).toBe(false);
  });

  it("finds requested titles their requester never watched, whoever else did", () => {
    const unwatched = rule("seerrRequesterWatched", "equals", "false");
    expect(matches(item(), meta(ALICE), unwatched)).toBe(true);
    expect(matches(item(["bob", daysAgo(5)]), meta(ALICE), unwatched)).toBe(true);
    expect(matches(item(["alice", daysAgo(500)]), meta(ALICE), unwatched)).toBe(false);
    // Never requested: there is no requester who did not watch it.
    expect(matches(item(), undefined, unwatched)).toBe(false);
  });

  it("compares booleans and dates like the other criteria", () => {
    const record = item(["bob", daysAgo(400)]);
    expect(matches(record, meta(ALICE), rule("seerrRequesterWatched", "equals", "false"))).toBe(true);
    expect(matches(record, meta(ALICE), rule("seerrRequesterWatched", "notEquals", "true"))).toBe(true);
    expect(matches(record, meta(ALICE), watched(true))).toBe(true);
    expect(matches(record, meta(ALICE), rule("seerrOthersLastPlayedAt", "notInLastDays", 365))).toBe(true);
    expect(matches(record, meta(ALICE), rule("seerrOthersLastPlayedAt", "isNotNull"))).toBe(true);
    expect(matches(item(), meta(ALICE), rule("seerrOthersLastPlayedAt", "isNull"))).toBe(true);
    // Never played by anyone else: no date to be more than a year old.
    expect(matches(item(), meta(ALICE), rule("seerrOthersLastPlayedAt", "notInLastDays", 365))).toBe(false);
  });

  it.each([
    ["never requested", item(["bob", daysAgo(1)]), undefined],
    ["a record built without accounts", item(["bob", daysAgo(1)]), { ...meta(ALICE), requesters: undefined }],
    ["a requester with no known account", item(["bob", daysAgo(1)]), meta(LOCAL)],
    ["plays not loaded", { id: "i1", type: "MOVIE" }, meta(ALICE)],
  ])("matches nothing, negated or not: %s", (_why, record, m) => {
    for (const negate of [false, true]) {
      for (const r of [
        rule("seerrRequesterWatched", "equals", "true", negate),
        rule("seerrRequesterWatched", "equals", "false", negate),
        rule("seerrRequesterWatched", "notEquals", "true", negate),
        rule("seerrRequesterWatched", "isNull", "", negate),
        rule("seerrRequesterWatched", "isNotNull", "", negate),
        rule("seerrOthersLastPlayedAt", "inLastDays", 365, negate),
        rule("seerrOthersLastPlayedAt", "notInLastDays", 365, negate),
        rule("seerrOthersLastPlayedAt", "isNull", "", negate),
        rule("seerrOthersLastPlayedAt", "isNotNull", "", negate),
      ]) expect(matches(record, m, r), `${r.field} ${r.operator} ${negate}`).toBe(false);
    }
  });

  it("selects neither way on a title only some of its requesters watched", () => {
    for (const negate of [false, true]) {
      for (const value of ["true", "false"]) {
        expect(matches(item(["alice", daysAgo(5)]), meta(ALICE, BOB), rule("seerrRequesterWatched", "equals", value, negate))).toBe(false);
      }
    }
  });

  it("reports the values a match was selected on", () => {
    const record = item(["alice", daysAgo(20)]);
    const rules = groupOf(watched(), notByOthers);
    const criteria = getMatchedCriteriaForItems([record], rules, "MOVIE", undefined, { "TMDB:1": meta(ALICE) }).get("i1")!;
    expect(criteria.map((c) => [c.field, c.actualValue])).toEqual([["Watched by Requester", "true"], ["Last Played by Others", "never"]]);
    const missing = getActualValuesForAllRules([record], rules, "MOVIE", undefined, {}).get("i1")!;
    expect([...missing.values()]).toEqual(["N/A", "N/A"]);
  });

  it("answers the Query page's columns", () => {
    const at = daysAgo(5);
    const ctx = { arrLoaded: false, seerrLoaded: true, seerrMeta: meta(ALICE) };
    expect(columnValueOf("seerrRequesterWatched", item(["bob", at]), ctx)).toBe(false);
    expect(columnValueOf("seerrOthersLastPlayedAt", item(["bob", at]), ctx)).toBe(at.toISOString());
    expect(columnValueOf("seerrRequesterWatched", item(["bob", at]), { ...ctx, seerrMeta: undefined })).toBeNull();
  });
});

describe("Requester Watched Episode %", () => {
  const FIELD = "seerrRequesterEpisodePercentage";
  /** A show of `total` episodes, with how many each user has watched. */
  const show = (watchedEpisodesByUser: Record<string, number>, total = 4) => ({
    id: "i1", type: "SERIES", title: "Show A", parentTitle: null, memberIds: ["i1"],
    externalIds: [{ source: "TVDB", externalId: "1" }],
    availableEpisodeCount: total, watchedEpisodesByUser,
  });
  const percent = (operator: string, value: string | number, negate = false) => rule(FIELD, operator, value, negate);

  it("counts each episode once per user, without regard to case or date", () => {
    expect(watchedEpisodesByUser([
      { watchHistory: [{ serverUsername: "Alice", watchedAt: daysAgo(1) }, { serverUsername: "alice", watchedAt: null }] },
      { watchHistory: [{ serverUsername: "alice", watchedAt: null }, { serverUsername: "bob" }, { serverUsername: null }] },
      { watchHistory: [] },
      {},
    ])).toEqual({ alice: 2, bob: 1 });
  });

  it("reads each requester's share of the show, whoever else watched it", () => {
    expect(requesterEpisodePercentagesOf(show({ alice: 3, carol: 4 }), [ALICE])).toEqual(known([75]));
    expect(requesterEpisodePercentagesOf(show({ carol: 4 }), [ALICE])).toEqual(known([0]));
    expect(requesterEpisodePercentagesOf(show({ alice: 4, bob: 1 }), [ALICE, BOB])).toEqual(known([100, 25]));
  });

  it("compares like Watched Episode %", () => {
    const half = show({ alice: 2 });
    expect(matches(half, meta(ALICE), percent("equals", 50))).toBe(true);
    expect(matches(half, meta(ALICE), percent("greaterThan", 0), percent("lessThan", 100))).toBe(true);
    expect(matches(half, meta(ALICE), percent("between", "60,100"))).toBe(false);
    expect(matches(half, meta(ALICE), percent("greaterThanOrEqual", 100, true))).toBe(true);
  });

  it("answers for several requesters only when it answers alike for all", () => {
    const record = show({ alice: 4, bob: 1 });
    for (const negate of [false, true]) {
      expect(matches(record, meta(ALICE, BOB), percent("greaterThanOrEqual", 80, negate))).toBe(false);
    }
    expect(matches(record, meta(ALICE, BOB), percent("greaterThan", 0))).toBe(true);
    expect(matches(record, meta(ALICE, BOB), percent("lessThan", 20, true))).toBe(true);
  });

  it.each([
    ["never requested", show({ bob: 1 }), undefined],
    ["a requester with no known account", show({ bob: 1 }), meta(LOCAL)],
    ["one of two requesters with no known account", show({ alice: 4 }), meta(ALICE, LOCAL)],
    ["an episode or movie without a show's aggregates", item(["alice", daysAgo(1)]), meta(ALICE)],
    ["a show of no episodes", show({}, 0), meta(ALICE)],
  ])("matches nothing, negated or not: %s", (_why, record, m) => {
    for (const negate of [false, true]) {
      for (const r of [percent("equals", 0, negate), percent("lessThan", 50, negate), percent("isNull", "", negate), percent("isNotNull", "", negate)]) {
        expect(matches(record, m, r), `${r.operator} ${negate}`).toBe(false);
      }
    }
  });

  it("matches nothing on an operator or value it cannot compare with", () => {
    for (const negate of [false, true]) {
      expect(matches(show({ alice: 2 }), meta(ALICE), percent("contains", "5", negate))).toBe(false);
      expect(matches(show({ alice: 2 }), meta(ALICE), percent("equals", "abc", negate))).toBe(false);
    }
  });

  it("reports one percentage, or each requester's", () => {
    const actual = (m: SeerrMetadata) => [...getActualValuesForAllRules(
      [show({ alice: 3, bob: 1 })], groupOf(percent("greaterThan", 0)), "SERIES", undefined, { "TVDB:1": m },
    ).get("i1")!.values()];
    expect(actual(meta(ALICE))).toEqual(["75.0%"]);
    expect(actual(meta(ALICE, BOB))).toEqual(["alice: 75.0%, bob: 25.0%"]);
  });

  it("shows the lowest requester's percentage as a Query column", () => {
    const ctx = { arrLoaded: false, seerrLoaded: true, seerrMeta: meta(ALICE, BOB) };
    expect(columnValueOf(FIELD, show({ alice: 3, bob: 1 }), ctx)).toBe(25);
    expect(columnValueOf(FIELD, show({ alice: 3 }), { ...ctx, seerrMeta: meta(LOCAL) })).toBeNull();
  });

  it("waits for Seerr and for play history, and is the show's own value", () => {
    const rules = groupOf(percent("equals", 100));
    expect(hasSeerrRules(rules)).toBe(true);
    expect(hasPlayActivityRules(rules)).toBe(true);
    expect(hasWatchedByUserRules(rules)).toBe(true);
    expect(hasSeriesAggregateRules(rules)).toBe(true);
    expect(readsEpisodeValues(rules)).toBe(false);
  });
});

describe("what the criteria need", () => {
  it.each(["seerrRequesterWatched", "seerrOthersLastPlayedAt"])("%s waits for Seerr and for play history, and is one episode's own", (field) => {
    const rules = groupOf(rule(field, "isNotNull"));
    expect(hasSeerrRules(rules)).toBe(true);
    expect(hasPlayActivityRules(rules)).toBe(true);
    expect(hasWatchedByUserRules(rules)).toBe(true);
    expect(readsEpisodeValues(rules)).toBe(true);
  });
});
