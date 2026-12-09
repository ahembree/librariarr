import { describe, it, expect } from "vitest";
import { ruleSetRef } from "@/lib/lifecycle/rule-set-ref";

describe("ruleSetRef", () => {
  it("names the rule set with its type, sticky setting and id", () => {
    expect(ruleSetRef({ id: "rs1", name: "Requested and Unwatched", type: "MOVIE", stickyMatches: true })).toBe(
      '"Requested and Unwatched" [MOVIE, sticky on, rs1]',
    );
    expect(ruleSetRef({ id: "rs2", name: "Requested and Unwatched", type: "SERIES", stickyMatches: false })).toBe(
      '"Requested and Unwatched" [SERIES, sticky off, rs2]',
    );
  });

  it("leaves the sticky setting out when the caller does not have it, and quotes the name safely", () => {
    expect(ruleSetRef({ id: "rs3", name: 'Say "hi"', type: "MUSIC" })).toBe('"Say \\"hi\\"" [MUSIC, rs3]');
  });
});
