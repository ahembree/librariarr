import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import { versionsChanged } from "@/lib/sync/item-versions";

const item = (count?: number) =>
  ({ ratingKey: "1", ...(count == null ? {} : { Media: Array.from({ length: count }, (_, id) => ({ id })) }) }) as never;

describe("versionsChanged", () => {
  it("re-reads an item whose listing names another number of versions than stored", () => {
    expect(versionsChanged(item(2), 1)).toBe(true);
    expect(versionsChanged(item(1), 2)).toBe(true);
    expect(versionsChanged(item(2), 2)).toBe(false);
  });

  it("re-reads an uncounted row only when it has several versions", () => {
    expect(versionsChanged(item(2), null)).toBe(true);
    expect(versionsChanged(item(1), null)).toBe(false);
  });

  it("takes a listing without files as saying nothing", () => {
    expect(versionsChanged(item(), 2)).toBe(false);
    expect(versionsChanged(item(), null)).toBe(false);
  });
});
