import { describe, expect, it } from "vitest";
import { countUpParts } from "@/components/count-up";

describe("countUpParts", () => {
  it("counts within the figure's own unit, keeping its decimals", () => {
    const size = countUpParts("57.74 GB")!;
    expect(size.value).toBe(57.74);
    expect(size.format(0)).toBe("0.00 GB");
    expect(size.format(28.871)).toBe("28.87 GB");
    expect(size.format(57.74)).toBe("57.74 GB");
  });

  it("counts a whole number as whole numbers", () => {
    const plays = countUpParts("3")!;
    expect(plays.value).toBe(3);
    expect(plays.format(1.6)).toBe("2");
  });

  it("leaves text that does not start with a number alone", () => {
    expect(countUpParts("-")).toBeNull();
    expect(countUpParts("Never")).toBeNull();
  });
});
