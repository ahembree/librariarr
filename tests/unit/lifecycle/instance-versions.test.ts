import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { identifyFile } from "@/lib/lifecycle/instance-versions";

const v = (itemId: string, name: string | null, size: number | null) => ({ itemId, name, size });

describe("identifyFile", () => {
  it("prefers name and size, over every copy of the title", () => {
    const own = v("b", "m.mkv", 10);
    expect(identifyFile({ name: "m.mkv", size: 10 }, [v("a", "m.mkv", 20), own])).toEqual([own]);
  });

  it("finds the same file on two servers", () => {
    expect(identifyFile({ name: "m.mkv", size: 10 }, [v("a", "m.mkv", 10), v("b", "m.mkv", 10), v("b", "x.mkv", 5)])).toHaveLength(2);
  });

  it("falls back to the name, then to the size", () => {
    expect(identifyFile({ name: "m.mkv", size: 11 }, [v("a", "m.mkv", 10), v("a", "x.mkv", 5)])).toEqual([v("a", "m.mkv", 10)]);
    expect(identifyFile({ name: "m.mkv", size: 11 }, [v("a", "m.mkv", 10), v("b", "m.mkv", null)])).toHaveLength(2);
    expect(identifyFile({ name: "renamed.mkv", size: 5 }, [v("a", "m.mkv", 10), v("a", "x.mkv", 5)])).toEqual([v("a", "x.mkv", 5)]);
  });

  it("answers null when two files fit, or none does", () => {
    expect(identifyFile({ name: "m.mkv", size: 11 }, [v("a", "m.mkv", 10), v("b", "m.mkv", 20)])).toBeNull();
    expect(identifyFile({ name: "m.mkv", size: 10 }, [v("a", "m.mkv", 10), v("a", "m.mkv", 10)])).toBeNull();
    expect(identifyFile({ name: "r.mkv", size: 5 }, [v("a", "x.mkv", 5), v("a", "y.mkv", 5)])).toBeNull();
    expect(identifyFile({ name: "r.mkv", size: 7 }, [v("a", "x.mkv", 5)])).toBeNull();
    expect(identifyFile({ name: null, size: null }, [v("a", null, null)])).toBeNull();
    expect(identifyFile({ name: null, size: 0 }, [v("a", "x.mkv", 0)])).toBeNull();
  });
});
