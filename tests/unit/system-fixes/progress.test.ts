import { describe, it, expect } from "vitest";
import { tracearrWalkProgress, type TracearrWalkStatus } from "@/lib/system-fixes/progress";

const done: TracearrWalkStatus = { backfillComplete: true, backfillFraction: 1, walkCanProgress: true };
const walking = (backfillFraction: number | null): TracearrWalkStatus => ({
  backfillComplete: false,
  backfillFraction,
  walkCanProgress: true,
});
const stalled = (backfillFraction: number | null): TracearrWalkStatus => ({
  backfillComplete: false,
  backfillFraction,
  walkCanProgress: false,
});

describe("tracearrWalkProgress", () => {
  it("is idle with no mapped server", () => {
    expect(tracearrWalkProgress([])).toEqual({ active: false, fraction: null });
  });

  it("is idle once every walk has finished", () => {
    expect(tracearrWalkProgress([done, done])).toEqual({ active: false, fraction: null });
  });

  it("averages the mapped servers, a finished walk counting as whole", () => {
    expect(tracearrWalkProgress([done, walking(0.5)])).toEqual({ active: true, fraction: 0.75 });
  });

  it("keeps a measured zero as zero", () => {
    expect(tracearrWalkProgress([walking(0)])).toEqual({ active: true, fraction: 0 });
  });

  it("is indeterminate while any running walk is unmeasured", () => {
    expect(tracearrWalkProgress([walking(0.9), walking(null)])).toEqual({ active: true, fraction: null });
  });

  it("clamps an out-of-range fraction", () => {
    expect(tracearrWalkProgress([walking(1.4)])).toEqual({ active: true, fraction: 1 });
  });

  describe("a walk nothing will move (disabled server, no enabled instance, parked job)", () => {
    it("is not waited on: the fix is idle when it is the only unfinished walk", () => {
      expect(tracearrWalkProgress([done, stalled(0.2)])).toEqual({ active: false, fraction: null });
    });

    it("is left out of the average and cannot make it indeterminate", () => {
      expect(tracearrWalkProgress([done, walking(0.5), stalled(null)])).toEqual({
        active: true,
        fraction: 0.75,
      });
    });
  });
});
