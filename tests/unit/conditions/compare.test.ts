import { afterEach, describe, expect, it, vi } from "vitest";
import { compareDate, compareNumber } from "@/lib/conditions/compare";

describe("compareNumber", () => {
  it.each([
    ["equals", 5, "5", true],
    ["equals", 5, "6", false],
    ["notEquals", 5, "6", true],
    ["notEquals", 5, "5", false],
    ["greaterThan", 5, "4", true],
    ["greaterThan", 5, "5", false],
    ["greaterThanOrEqual", 5, "5", true],
    ["greaterThanOrEqual", 5, "6", false],
    ["lessThan", 5, "6", true],
    ["lessThan", 5, "5", false],
    ["lessThanOrEqual", 5, "5", true],
    ["lessThanOrEqual", 5, "4", false],
  ])("%s: %d against %s is %s", (operator, item, rule, expected) => {
    expect(compareNumber(item, operator, rule)).toBe(expected);
  });

  it("reads a numeric rule value as well as a string", () => {
    expect(compareNumber(5, "equals", 5)).toBe(true);
  });

  it("includes both ends of a between range", () => {
    expect(compareNumber(5, "between", "5,10")).toBe(true);
    expect(compareNumber(10, "between", "5,10")).toBe(true);
    expect(compareNumber(4.9, "between", "5,10")).toBe(false);
    expect(compareNumber(10.1, "between", "5,10")).toBe(false);
  });

  it("converts the rule value's unit with the scale", () => {
    // 90 minutes against a duration stored in milliseconds
    expect(compareNumber(5_400_000, "equals", "90", 60_000)).toBe(true);
    expect(compareNumber(5_400_001, "greaterThan", "90", 60_000)).toBe(true);
    expect(compareNumber(5_400_000, "between", "60,90", 60_000)).toBe(true);
    expect(compareNumber(5_400_001, "between", "60,90", 60_000)).toBe(false);
  });

  it("never matches a value that is not a number", () => {
    expect(compareNumber(5, "equals", "abc")).toBe(false);
    expect(compareNumber(5, "lessThan", "abc")).toBe(false);
    expect(compareNumber(5, "between", "abc,10")).toBe(false);
  });

  it.each(["contains", "isNull", "before", "", "thisOperatorDoesNotExist"])(
    "returns null for %j, which is not a number comparison",
    (operator) => {
      expect(compareNumber(5, operator, "5")).toBeNull();
    },
  );
});

describe("compareDate", () => {
  const date = new Date("2024-06-15T18:30:00Z");

  afterEach(() => {
    vi.useRealTimers();
  });

  it("compares instants for before and after", () => {
    expect(compareDate(date, "before", "2024-06-16")).toBe(true);
    expect(compareDate(date, "before", "2024-06-15")).toBe(false);
    expect(compareDate(date, "after", "2024-06-15")).toBe(true);
    expect(compareDate(date, "after", "2024-06-16")).toBe(false);
  });

  it("compares calendar days for equals and notEquals", () => {
    expect(compareDate(date, "equals", "2024-06-15")).toBe(true);
    expect(compareDate(date, "equals", "2024-06-14")).toBe(false);
    expect(compareDate(date, "notEquals", "2024-06-14")).toBe(true);
    expect(compareDate(date, "notEquals", "2024-06-15")).toBe(false);
  });

  it("includes both days of a between range", () => {
    expect(compareDate(date, "between", "2024-06-15,2024-06-20")).toBe(true);
    expect(compareDate(date, "between", "2024-06-01,2024-06-15")).toBe(true);
    expect(compareDate(date, "between", "2024-06-16,2024-06-20")).toBe(false);
    expect(compareDate(date, "between", "2024-06-01,2024-06-14")).toBe(false);
  });

  it("reads an unpadded bound as a day, not as text", () => {
    // As text "2024-6-1" sorts after "2024-06-15"; as a day it is before it.
    expect(compareDate(date, "between", "2024-6-1,2024-6-30")).toBe(true);
  });

  it("counts inLastDays and notInLastDays back from now", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2024-06-20T12:00:00Z"));
    expect(compareDate(date, "inLastDays", "7")).toBe(true);
    expect(compareDate(date, "notInLastDays", "7")).toBe(false);
    expect(compareDate(date, "inLastDays", "2")).toBe(false);
    expect(compareDate(date, "notInLastDays", "2")).toBe(true);
  });

  it.each(["greaterThan", "contains", "isNull", "", "thisOperatorDoesNotExist"])(
    "returns null for %j, which is not a date comparison",
    (operator) => {
      expect(compareDate(date, operator, "2024-06-15")).toBeNull();
    },
  );
});
