import { describe, it, expect } from "vitest";
import { tracearrWalkProgress } from "@/lib/system-fixes/progress";

describe("tracearrWalkProgress", () => {
  it("is idle with no mapped server", () => {
    expect(tracearrWalkProgress([])).toEqual({ active: false, fraction: null });
  });

  it("is idle once every walk has finished", () => {
    expect(
      tracearrWalkProgress([
        { backfillComplete: true, backfillFraction: 1 },
        { backfillComplete: true, backfillFraction: 1 },
      ]),
    ).toEqual({ active: false, fraction: null });
  });

  it("averages every mapped server, a finished walk counting as whole", () => {
    expect(
      tracearrWalkProgress([
        { backfillComplete: true, backfillFraction: 1 },
        { backfillComplete: false, backfillFraction: 0.5 },
      ]),
    ).toEqual({ active: true, fraction: 0.75 });
  });

  it("keeps a measured zero as zero", () => {
    expect(tracearrWalkProgress([{ backfillComplete: false, backfillFraction: 0 }])).toEqual({
      active: true,
      fraction: 0,
    });
  });

  it("is indeterminate while any running walk is unmeasured", () => {
    expect(
      tracearrWalkProgress([
        { backfillComplete: false, backfillFraction: 0.9 },
        { backfillComplete: false, backfillFraction: null },
      ]),
    ).toEqual({ active: true, fraction: null });
  });

  it("clamps an out-of-range fraction", () => {
    expect(tracearrWalkProgress([{ backfillComplete: false, backfillFraction: 1.4 }])).toEqual({
      active: true,
      fraction: 1,
    });
  });
});
