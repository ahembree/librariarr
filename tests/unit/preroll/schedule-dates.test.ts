import { describe, it, expect } from "vitest";
import { scheduleDateOrderError } from "@/lib/preroll/schedule-dates";

describe("scheduleDateOrderError", () => {
  it("requires a one-time start strictly before its end", () => {
    expect(scheduleDateOrderError("one_time", "2030-01-01T00:00:00Z", "2030-01-02T00:00:00Z")).toBeNull();
    expect(scheduleDateOrderError("one_time", "2030-01-01T00:00:00Z", "2030-01-01T00:00:00Z")).toBe(
      "Start date must be before end date",
    );
  });

  it("allows a seasonal schedule of a single calendar day", () => {
    expect(scheduleDateOrderError("seasonal", "2030-12-31", "2030-12-31")).toBeNull();
    expect(scheduleDateOrderError("seasonal", "2030-12-01", "2031-01-05")).toBeNull();
  });

  it("refuses a seasonal start day after its end day", () => {
    expect(scheduleDateOrderError("seasonal", "2030-12-26", "2030-12-01")).toBe(
      "Start date must not be after end date",
    );
  });
});
