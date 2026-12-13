import { describe, it, expect } from "vitest";
import { activityBucketLabel, niceAxisMax } from "@/components/activity-line-chart";

describe("niceAxisMax", () => {
  it("tops the axis at twice a 1-2-5 step, so the midline is a whole number", () => {
    expect(niceAxisMax(0)).toBe(2);
    expect(niceAxisMax(1)).toBe(2);
    expect(niceAxisMax(3)).toBe(4);
    expect(niceAxisMax(7)).toBe(10);
    expect(niceAxisMax(19)).toBe(20);
    expect(niceAxisMax(21)).toBe(40);
    expect(niceAxisMax(180)).toBe(200);
    expect(niceAxisMax(1_234)).toBe(2_000);
  });

  it("never sits below the busiest point", () => {
    for (let max = 0; max <= 5_000; max += 7) expect(niceAxisMax(max)).toBeGreaterThanOrEqual(max);
  });
});

describe("activityBucketLabel", () => {
  it("names a day, a week and a month, with the year when long", () => {
    expect(activityBucketLabel("day", "2026-12-03", false)).toBe("Dec 3");
    expect(activityBucketLabel("week", "2026-11-30", true)).toBe("Week of Nov 30, 2026");
    expect(activityBucketLabel("month", "2026-03-01", false)).toBe("Mar");
    expect(activityBucketLabel("month", "2026-03-01", true)).toBe("Mar 2026");
  });
});
