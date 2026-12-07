import { describe, it, expect } from "vitest";
import { validateConditionGroups } from "@/components/builder/condition-rules";
import type { Condition, ConditionGroup } from "@/lib/conditions";

function group(rules: Partial<Condition>[]): ConditionGroup {
  return {
    id: "g",
    condition: "AND",
    rules: rules.map((r, i) => ({
      id: `r${i}`,
      field: "year",
      operator: "equals",
      value: "",
      condition: "AND",
      ...r,
    })) as Condition[],
    groups: [],
  };
}

describe("validateConditionGroups", () => {
  it("checks a condition field's type", () => {
    expect(validateConditionGroups([group([{ value: "2000" }])])).toBe(true);
    expect(validateConditionGroups([group([{ value: "abc" }])])).toBe(false);
  });

  it("lets isNull / isNotNull through without a value", () => {
    expect(validateConditionGroups([group([{ operator: "isNull" }])])).toBe(true);
    expect(validateConditionGroups([group([{ operator: "isNotNull" }])])).toBe(true);
  });

  it("requires a user on a field that names one", () => {
    const rule = { field: "userLastPlayedAt", operator: "inLastDays", value: "30" };
    expect(validateConditionGroups([group([rule])])).toBe(false);
    expect(validateConditionGroups([group([{ ...rule, user: "alice" }])])).toBe(true);
  });

  it("treats an unknown field as text", () => {
    expect(validateConditionGroups([group([{ field: "nope", value: "x" }])])).toBe(true);
  });
});
