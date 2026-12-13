import { describe, it, expect } from "vitest";
import { validateAllRules } from "@/components/builder/tree-utils";
import type { BaseRule, BaseGroup } from "@/components/builder/types";

// getFieldType used by the lifecycle/query builders: Year is a number field.
const getFieldType = (field: string): "number" | "text" | "date" | "boolean" =>
  field === "year" || field === "playCount" ? "number" : field === "addedAt" ? "date" : "text";
const isValueless = (op: string) => op === "isNull" || op === "isNotNull";

function group(rules: Partial<BaseRule>[]): BaseGroup {
  return {
    id: "g",
    condition: "AND",
    rules: rules.map((r, i) => ({
      id: `r${i}`,
      field: "year",
      operator: "between",
      value: "",
      condition: "AND",
      ...r,
    })) as BaseRule[],
    groups: [],
  };
}

describe("validateAllRules — a people criterion", () => {
  const requiresPerson = (field: string) => field === "director";
  const valid = (r: Partial<BaseRule>) =>
    validateAllRules([group([{ field: "director", operator: "equals", value: "Alex Example", ...r }])], getFieldType, isValueless, undefined, requiresPerson);

  it("needs the picked person's keys, not just a name", () => {
    expect(valid({ person: { keys: ["plex:a"] } })).toBe(true);
    expect(valid({})).toBe(false);
    expect(valid({ person: { keys: [] } })).toBe(false);
  });

  it("needs no person for Is Empty / Is Not Empty", () => {
    expect(valid({ operator: "isNull", value: "" })).toBe(true);
    expect(valid({ operator: "isNotNull", value: "" })).toBe(true);
  });

  it("ignores a disabled rule and other fields", () => {
    expect(valid({ enabled: false })).toBe(true);
    expect(validateAllRules([group([{ field: "title", operator: "equals", value: "x" }])], getFieldType, isValueless, undefined, requiresPerson)).toBe(true);
  });
});

describe("validateAllRules — between operator", () => {
  it("accepts a valid numeric between pair", () => {
    expect(validateAllRules([group([{ value: "2000,2010" }])], getFieldType, isValueless)).toBe(true);
  });

  it("rejects a between pair with min > max", () => {
    expect(validateAllRules([group([{ value: "2010,2000" }])], getFieldType, isValueless)).toBe(false);
  });

  it("rejects a between value with only one part", () => {
    expect(validateAllRules([group([{ value: "2000" }])], getFieldType, isValueless)).toBe(false);
  });

  it("rejects a between pair with a non-numeric half", () => {
    expect(validateAllRules([group([{ value: "2000,abc" }])], getFieldType, isValueless)).toBe(false);
  });

  it("accepts a valid date between pair", () => {
    expect(
      validateAllRules(
        [group([{ field: "addedAt", value: "2020-01-01,2021-01-01" }])],
        getFieldType,
        isValueless,
      ),
    ).toBe(true);
  });

  it("rejects a date between pair with the later date first", () => {
    expect(
      validateAllRules(
        [group([{ field: "addedAt", value: "2021-01-01,2020-01-01" }])],
        getFieldType,
        isValueless,
      ),
    ).toBe(false);
  });

  it("does not falsely reject — regression: numeric between previously disabled all actions", () => {
    // The old scalar Number("2000,2010") => NaN path returned false here.
    expect(validateAllRules([group([{ field: "playCount", value: "1,5" }])], getFieldType, isValueless)).toBe(true);
  });
});
