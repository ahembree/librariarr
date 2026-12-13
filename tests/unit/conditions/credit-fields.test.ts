import { describe, it, expect } from "vitest";
import {
  ANY_CREDIT,
  CREDIT_FIELD_COLUMNS,
  MAX_PERSON_KEYS,
  creditActualValue,
  creditRuleNeedsPerson,
  isCreditField,
  isDeadCreditRule,
  matchCreditField,
  rulePersonKeysOf,
} from "@/lib/conditions/credit-fields";
import { CONDITION_FIELDS, getConditionField } from "@/lib/conditions/fields";
import { hasCreditRules, hasSeriesCastRules, isOperatorVisible } from "@/lib/conditions/helpers";
import { CONDITION_OPERATORS } from "@/lib/conditions/operators";
import { ruleToWhere, UNSATISFIABLE_WHERE } from "@/lib/conditions/where-builder";
import type { Condition, ConditionGroup } from "@/lib/conditions/types";

const rule = (field: string, operator: string, extra: Partial<Condition> = {}): Condition => ({
  id: "r", field, operator, value: "Alex Example", condition: "AND", ...extra,
});
const alex = { person: { keys: ["plex:alex"] } };

/** An item crediting Alex in its cast, somebody else as director, nobody as writer. */
const ITEM = {
  actorKeys: [ANY_CREDIT, "plex:alex", "jf:s1:p9"],
  directorKeys: [ANY_CREDIT],
  writerKeys: [],
  seriesCastKeys: [ANY_CREDIT, "plex:alex"],
  resolvedPersonKeys: ["plex:alex", "plex:sam"],
};

describe("the people criteria in the registry", () => {
  it("are the four fields that name a person, and nothing else", () => {
    const flagged = CONDITION_FIELDS.filter((f) => f.requiresPerson).map((f) => f.value).sort();
    expect(flagged).toEqual(["actor", "director", "seriesCast", "writer"]);
    expect(Object.keys(CREDIT_FIELD_COLUMNS).sort()).toEqual(flagged);
    for (const field of flagged) expect(isCreditField(field)).toBe(true);
    for (const field of ["title", "genre", "toString", "constructor", "__proto__"]) expect(isCreditField(field)).toBe(false);
  });

  it("are not offered for music, and Series Cast only for series", () => {
    for (const field of ["actor", "director", "writer"]) {
      expect(getConditionField(field)?.invalidForLibraryType).toEqual(["MUSIC"]);
    }
    expect(getConditionField("seriesCast")?.invalidForLibraryType).toEqual(["MOVIE", "MUSIC"]);
  });

  it("offer only Is, Is Not, Is Empty and Is Not Empty", () => {
    for (const field of Object.keys(CREDIT_FIELD_COLUMNS)) {
      const visible = CONDITION_OPERATORS.map((o) => o.value).filter((o) => isOperatorVisible(o, field)).sort();
      expect(visible, field).toEqual(["equals", "isNotNull", "isNull", "notEquals"]);
    }
  });
});

describe("rulePersonKeysOf", () => {
  it("reads the rule's keys, trimmed and distinct", () => {
    expect(rulePersonKeysOf({ person: { keys: [" plex:a ", "plex:a", "jf:s:p"] } })).toEqual(["plex:a", "jf:s:p"]);
  });

  it("is empty for a rule that names nobody, however it says so", () => {
    expect(rulePersonKeysOf({})).toEqual([]);
    expect(rulePersonKeysOf({ person: { keys: [] } })).toEqual([]);
    expect(rulePersonKeysOf({ person: { keys: ["", "   "] } })).toEqual([]);
    expect(rulePersonKeysOf({ person: {} as never })).toEqual([]);
    expect(rulePersonKeysOf({ person: { keys: "plex:a" } as never })).toEqual([]);
    expect(rulePersonKeysOf({ person: { keys: [1, null, {}] } as never })).toEqual([]);
  });

  it("never takes the any-credit marker for a person, and cuts an absurd list", () => {
    expect(rulePersonKeysOf({ person: { keys: [ANY_CREDIT] } })).toEqual([]);
    const many = Array.from({ length: MAX_PERSON_KEYS + 20 }, (_, i) => `plex:${i}`);
    expect(rulePersonKeysOf({ person: { keys: many } })).toHaveLength(MAX_PERSON_KEYS);
    expect(rulePersonKeysOf({ person: { keys: ["x".repeat(600)] } })).toEqual([]);
  });
});

describe("matchCreditField", () => {
  it("is / is not: whether one of the rule's people is credited", () => {
    expect(matchCreditField(ITEM, rule("actor", "equals", alex))).toBe(true);
    expect(matchCreditField(ITEM, rule("actor", "notEquals", alex))).toBe(false);
    expect(matchCreditField(ITEM, rule("director", "equals", alex))).toBe(false);
    expect(matchCreditField(ITEM, rule("director", "notEquals", alex))).toBe(true);
    expect(matchCreditField(ITEM, rule("seriesCast", "equals", alex))).toBe(true);
  });

  it("is not matches an item crediting nobody, as an empty list does everywhere", () => {
    expect(matchCreditField(ITEM, rule("writer", "notEquals", alex))).toBe(true);
    expect(matchCreditField(ITEM, rule("writer", "equals", alex))).toBe(false);
  });

  it("matches through any key the person goes by", () => {
    expect(matchCreditField(ITEM, rule("actor", "equals", { person: { keys: ["plex:sam", "jf:s1:p9"] } }))).toBe(true);
  });

  it("is empty / is not empty read whether anyone is credited, and need no person", () => {
    expect(matchCreditField(ITEM, rule("writer", "isNull"))).toBe(true);
    expect(matchCreditField(ITEM, rule("writer", "isNotNull"))).toBe(false);
    expect(matchCreditField(ITEM, rule("director", "isNull"))).toBe(false);
    expect(matchCreditField(ITEM, rule("director", "isNotNull"))).toBe(true);
  });

  it("is dead (null) for a rule that names nobody", () => {
    expect(matchCreditField(ITEM, rule("actor", "equals"))).toBeNull();
    expect(matchCreditField(ITEM, rule("actor", "notEquals", { person: { keys: [] } }))).toBeNull();
  });

  it("is dead for a person none of whose keys is in the library", () => {
    const gone = { person: { keys: ["plex:gone"] } };
    expect(matchCreditField(ITEM, rule("actor", "equals", gone))).toBeNull();
    expect(matchCreditField(ITEM, rule("actor", "notEquals", gone))).toBeNull();
  });

  it("is dead for an operator these fields do not take", () => {
    for (const operator of ["contains", "notContains", "matchesWildcard", "notMatchesWildcard", "greaterThan", "nope"]) {
      expect(matchCreditField(ITEM, rule("actor", operator, alex)), operator).toBeNull();
    }
  });

  it("is dead for a record the credits were never attached to", () => {
    expect(matchCreditField({}, rule("actor", "equals", alex))).toBeNull();
    expect(matchCreditField({}, rule("actor", "isNull"))).toBeNull();
    expect(matchCreditField({ actorKeys: "plex:alex", resolvedPersonKeys: ["plex:alex"] }, rule("actor", "equals", alex))).toBeNull();
    expect(matchCreditField({ actorKeys: ["plex:alex"] }, rule("actor", "equals", alex))).toBeNull();
    expect(matchCreditField(ITEM, rule("title", "equals", alex))).toBeNull();
  });
});

describe("Phase 1", () => {
  it("leaves a usable people rule to Phase 2 and makes a dead one unsatisfiable", () => {
    expect(ruleToWhere(rule("actor", "equals", alex))).toEqual({});
    expect(ruleToWhere(rule("actor", "isNull"))).toEqual({});
    expect(ruleToWhere(rule("actor", "equals"))).toBe(UNSATISFIABLE_WHERE);
    expect(ruleToWhere(rule("actor", "notEquals", { negate: true }))).toBe(UNSATISFIABLE_WHERE);
    expect(ruleToWhere(rule("actor", "greaterThan", alex))).toBe(UNSATISFIABLE_WHERE);
  });

  it("isDeadCreditRule agrees", () => {
    expect(isDeadCreditRule(rule("actor", "equals", alex))).toBe(false);
    expect(isDeadCreditRule(rule("actor", "isNotNull"))).toBe(false);
    expect(isDeadCreditRule(rule("actor", "equals"))).toBe(true);
    expect(isDeadCreditRule(rule("actor", "contains", alex))).toBe(true);
    expect(creditRuleNeedsPerson("equals")).toBe(true);
    expect(creditRuleNeedsPerson("isNull")).toBe(false);
  });
});

describe("hasCreditRules / hasSeriesCastRules", () => {
  const groups = (rules: Condition[], extra: Partial<ConditionGroup> = {}): ConditionGroup[] => [
    { id: "g", condition: "AND", rules, groups: [], ...extra },
  ];

  it("see an enabled people rule at any depth, and no disabled one", () => {
    expect(hasCreditRules(groups([rule("title", "equals")]))).toBe(false);
    expect(hasCreditRules(groups([rule("director", "equals", alex)]))).toBe(true);
    expect(hasCreditRules(groups([rule("director", "equals", { ...alex, enabled: false })]))).toBe(false);
    expect(hasCreditRules(groups([], { groups: groups([rule("seriesCast", "equals", alex)]) }))).toBe(true);
    expect(hasCreditRules(groups([rule("actor", "equals", alex)], { enabled: false }))).toBe(false);
  });

  it("tell Series Cast from an item's own credits", () => {
    expect(hasSeriesCastRules(groups([rule("actor", "equals", alex)]))).toBe(false);
    expect(hasSeriesCastRules(groups([rule("seriesCast", "isNull")]))).toBe(true);
  });
});

describe("creditActualValue", () => {
  it("says whether the rule's person is credited, by name", () => {
    expect(creditActualValue(ITEM, rule("actor", "equals", alex))).toBe("Alex Example");
    expect(creditActualValue(ITEM, rule("director", "equals", alex))).toBe("not Alex Example");
    expect(creditActualValue(ITEM, rule("writer", "notEquals", alex))).toBe("not Alex Example");
  });

  it("says whether anyone is, for a rule naming nobody", () => {
    expect(creditActualValue(ITEM, rule("director", "isNotNull"))).toBe("credited");
    expect(creditActualValue(ITEM, rule("writer", "isNull"))).toBe("none");
  });

  it("is N/A for a record without attached credits", () => {
    expect(creditActualValue({}, rule("actor", "equals", alex))).toBe("N/A");
  });
});
