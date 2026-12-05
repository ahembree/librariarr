import { describe, it, expect } from "vitest";
import { PREROLL_SCHEDULE_ORDER } from "@/lib/preroll/schedule-order";

describe("PREROLL_SCHEDULE_ORDER", () => {
  // Priority alone is no order: every schedule starts at 0, so a tie went to
  // whichever row Postgres returned first.
  it("ranks by priority, then newest, then id — a total order", () => {
    expect(PREROLL_SCHEDULE_ORDER).toEqual([{ priority: "desc" }, { createdAt: "desc" }, { id: "asc" }]);
  });
});
