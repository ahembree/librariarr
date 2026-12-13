/**
 * The people criteria — Cast (`actor`), Director, Writer and Series Cast:
 * whether a named PERSON is credited on an item, or in its show's own cast.
 * Client-safe (pure; the values are attached by `attachCreditKeys`,
 * src/lib/people/credit-values.ts).
 *
 * A person is never a name: two people share one. The rule names the person
 * by the identity keys the media servers give them (`Condition.person.keys`,
 * `PersonSource.key`), which survive a re-sync and a person being joined to
 * another; `Condition.value` holds their name, for display only.
 *
 * The criteria have no column and no Phase-1 clause (`hasCreditRules` forces
 * the in-memory pass in both engines). Before it, every candidate gets, per
 * field, the keys of the rules' people credited on it:
 *
 *   - `actorKeys` / `directorKeys` / `writerKeys` — the item's own credits;
 *   - `seriesCastKeys` — its show's own cast, one value for the whole show;
 *   - `resolvedPersonKeys` — which of the rules' keys name a person in the
 *     library at all.
 *
 * Each `…Keys` list also holds `ANY_CREDIT` when the item has any credit of
 * that kind, which is what Is Empty / Is Not Empty read.
 *
 * Semantics, the same in every engine:
 *   - Is / Is Not: whether one of the rule's people is credited. `Is Not`
 *     matches an item crediting nobody, as Genre does.
 *   - A rule naming nobody, or whose keys match no person in the library, is
 *     DEAD: it matches nothing, and `negate` does not flip that — "NOT Cast is
 *     <someone no longer in the library>" must not match the whole library.
 *   - Any other operator is no operator of these fields: dead too.
 *   - A record the values were never attached to matches nothing.
 */
import type { Condition } from "./types";

/** In a `…Keys` list: the item has at least one credit of that kind. */
export const ANY_CREDIT = "*";

/** The record key each people criterion reads. */
export const CREDIT_FIELD_COLUMNS: Readonly<Record<string, string>> = {
  actor: "actorKeys",
  director: "directorKeys",
  writer: "writerKeys",
  seriesCast: "seriesCastKeys",
};

/** The people criteria answered by an item's own credits (one episode's own). */
export const ITEM_CREDIT_FIELDS: readonly string[] = ["actor", "director", "writer"];

/** The show's own cast: one value for every episode of a show in a library. */
export const SERIES_CAST_FIELD = "seriesCast";

/** The record key holding which of the rules' person keys resolved. */
export const RESOLVED_PERSON_KEYS = "resolvedPersonKeys";

/** The operators a people criterion takes. */
export const CREDIT_FIELD_OPERATORS: ReadonlySet<string> = new Set(["equals", "notEquals", "isNull", "isNotNull"]);

/** Most identity keys one rule names; more are cut (a person has a few). */
export const MAX_PERSON_KEYS = 50;
/** Longest identity key a rule may carry. */
export const MAX_PERSON_KEY_LENGTH = 500;

export function isCreditField(field: string): boolean {
  return field in CREDIT_FIELD_COLUMNS && Object.prototype.hasOwnProperty.call(CREDIT_FIELD_COLUMNS, field);
}

/** The identity keys of the person a rule names (`Condition.person.keys`), cleaned. */
export function rulePersonKeysOf(rule: Pick<Condition, "person">): string[] {
  const keys = (rule.person as { keys?: unknown } | undefined)?.keys;
  if (!Array.isArray(keys)) return [];
  const out: string[] = [];
  for (const key of keys) {
    if (typeof key !== "string") continue;
    const trimmed = key.trim();
    if (trimmed && trimmed.length <= MAX_PERSON_KEY_LENGTH && trimmed !== ANY_CREDIT && !out.includes(trimmed)) out.push(trimmed);
    if (out.length >= MAX_PERSON_KEYS) break;
  }
  return out;
}

/** Whether a people rule needs a person: every operator but the two valueless ones. */
export function creditRuleNeedsPerson(operator: string): boolean {
  return operator !== "isNull" && operator !== "isNotNull";
}

/**
 * Whether a people rule can never match, whatever the item: an operator these
 * fields do not take, or a comparison that names nobody. Phase 1 compiles such
 * a rule to an unsatisfiable clause; a rule whose keys match nobody IN THE
 * LIBRARY is found dead in Phase 2 (`matchCreditField`).
 */
export function isDeadCreditRule(rule: Pick<Condition, "operator" | "person">): boolean {
  if (!CREDIT_FIELD_OPERATORS.has(rule.operator)) return true;
  return creditRuleNeedsPerson(rule.operator) && rulePersonKeysOf(rule).length === 0;
}

function keyList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? (value as string[]) : null;
}

/**
 * A people rule against one record, BEFORE `negate`. `null` means the rule is
 * dead or unanswerable — the caller matches nothing and must not apply
 * `negate`.
 */
export function matchCreditField(
  item: Record<string, unknown>,
  rule: Pick<Condition, "field" | "operator" | "person">,
): boolean | null {
  const column = CREDIT_FIELD_COLUMNS[rule.field];
  if (!column || !CREDIT_FIELD_OPERATORS.has(rule.operator)) return null;
  const credited = keyList(item[column]);
  // Never attached: nothing is known about this record's credits.
  if (!credited) return null;

  if (rule.operator === "isNull") return !credited.includes(ANY_CREDIT);
  if (rule.operator === "isNotNull") return credited.includes(ANY_CREDIT);

  const keys = rulePersonKeysOf(rule);
  const resolved = keyList(item[RESOLVED_PERSON_KEYS]);
  if (keys.length === 0 || !resolved || !keys.some((key) => resolved.includes(key))) return null;
  const isCredited = keys.some((key) => credited.includes(key));
  return rule.operator === "equals" ? isCredited : !isCredited;
}

/**
 * A record's people-criterion value, as reported: for a rule naming a person,
 * whether they are credited; for Is Empty / Is Not Empty, whether anyone is.
 */
export function creditActualValue(item: Record<string, unknown>, rule: Pick<Condition, "field" | "person" | "value">): string {
  const column = CREDIT_FIELD_COLUMNS[rule.field];
  const credited = column ? keyList(item[column]) : null;
  if (!credited) return "N/A";
  const keys = rulePersonKeysOf(rule);
  if (keys.length === 0) return credited.includes(ANY_CREDIT) ? "credited" : "none";
  const name = typeof rule.value === "string" && rule.value.trim() ? rule.value.trim() : "the person";
  return keys.some((key) => credited.includes(key)) ? name : `not ${name}`;
}
