import { describe, it, expect } from "vitest";
import { mediaUserHistoryUrl, mediaUserUrl } from "@/lib/media/user-url";

describe("mediaUserUrl", () => {
  it("names the user in the query string", () => {
    expect(mediaUserUrl("alice")).toBe("/library/user?username=alice");
  });

  it("adds the server when given", () => {
    expect(mediaUserUrl("alice", "srv-1")).toBe("/library/user?username=alice&serverId=srv-1");
  });

  it("encodes a name a path segment could not carry", () => {
    const url = mediaUserUrl("a/b %c&d")!;
    expect(new URL(url, "http://example.com").searchParams.get("username")).toBe("a/b %c&d");
  });

  it("links nowhere for an empty account name", () => {
    expect(mediaUserUrl("")).toBeNull();
    expect(mediaUserUrl("", "srv-1")).toBeNull();
  });
});

describe("mediaUserHistoryUrl", () => {
  it("opens History filtered to the user, on one server when given", () => {
    expect(mediaUserHistoryUrl("alice")).toBe("/library/history?username=alice");
    expect(mediaUserHistoryUrl("alice", "srv-1")).toBe("/library/history?username=alice&serverId=srv-1");
  });

  it("links nowhere for an empty account name", () => {
    expect(mediaUserHistoryUrl("")).toBeNull();
  });
});

describe("user time ranges", () => {
  it("reads an absent or empty range as all time and refuses an unknown one", async () => {
    const { parseUserRange } = await import("@/lib/media/user-url");
    expect(parseUserRange(null)).toBe("all");
    expect(parseUserRange("")).toBe("all");
    expect(parseUserRange("30d")).toBe("30d");
    expect(parseUserRange("2w")).toBeNull();
  });

  it("starts a range at UTC midnight, today counted as its last day", async () => {
    const { userRangeSince } = await import("@/lib/media/user-url");
    const now = new Date("2026-06-15T18:30:00Z");
    expect(userRangeSince("7d", now)?.toISOString()).toBe("2026-06-09T00:00:00.000Z");
    expect(userRangeSince("1y", now)?.toISOString()).toBe("2025-06-16T00:00:00.000Z");
    expect(userRangeSince("all", now)).toBeNull();
  });

  it("keeps a range other than all time in the page link", async () => {
    const { mediaUserUrl } = await import("@/lib/media/user-url");
    expect(mediaUserUrl("alice", "srv-1", "30d")).toBe("/library/user?username=alice&serverId=srv-1&range=30d");
    expect(mediaUserUrl("alice", null, "all")).toBe("/library/user?username=alice");
  });
});

describe("formatDayKey", () => {
  it("names a YYYY-MM-DD day in UTC", async () => {
    const { formatDayKey } = await import("@/lib/format");
    expect(formatDayKey("2026-12-03")).toBe("Dec 3");
    expect(formatDayKey("2026-12-03", { withYear: true })).toBe("Dec 3, 2026");
  });
});
