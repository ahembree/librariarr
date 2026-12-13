import { describe, it, expect, vi, beforeEach } from "vitest";

const queryRawUnsafe = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ prisma: { $queryRawUnsafe: queryRawUnsafe } }));

import {
  activityBuckets,
  activityUnitFor,
  loadUserProfile,
  rangeStart,
  truncateTo,
} from "@/lib/media/user-profile";

describe("activityBuckets", () => {
  const now = new Date("2026-06-17T12:00:00Z"); // a Wednesday

  it("draws all time from the first play, however long ago, in months past a year", () => {
    const { unit, starts } = activityBuckets("all", now, new Date("2021-03-09T20:00:00Z"));
    expect(unit).toBe("month");
    expect(starts[0]).toBe("2021-03-01");
    expect(starts.at(-1)).toBe("2026-06-01");
    expect(starts).toHaveLength(64);
  });

  it("scales all time to its span: weeks within a year, days within a month", () => {
    const year = activityBuckets("all", now, new Date("2026-01-10T00:00:00Z"));
    expect(year.unit).toBe("week");
    expect(year.starts[0]).toBe("2026-01-05");
    const fortnight = activityBuckets("all", now, new Date("2026-06-04T09:00:00Z"));
    expect(fortnight.unit).toBe("day");
    expect(fortnight.starts[0]).toBe("2026-06-04");
    expect(fortnight.starts).toHaveLength(14);
  });

  it("draws all time with no dated play as today alone", () => {
    expect(activityBuckets("all", now, null)).toEqual({ unit: "day", starts: ["2026-06-17"] });
  });

  it("draws 7 and 30 days as that many days, today last", () => {
    const week = activityBuckets("7d", now);
    expect(week.unit).toBe("day");
    expect(week.starts).toEqual(["2026-06-11", "2026-06-12", "2026-06-13", "2026-06-14", "2026-06-15", "2026-06-16", "2026-06-17"]);
    const month = activityBuckets("30d", now);
    expect(month.starts).toHaveLength(30);
    expect(month.starts[0]).toBe("2026-05-19");
  });

  it("draws 90 days as weeks from Monday, the first holding the range's first day", () => {
    const { unit, starts } = activityBuckets("90d", now);
    expect(unit).toBe("week");
    // The range starts Thu 2026-03-20; its week starts Mon 2026-03-16.
    expect(starts[0]).toBe("2026-03-16");
    expect(starts.at(-1)).toBe("2026-06-15");
    expect(starts).toHaveLength(14);
  });

  it("draws a year as weeks, the first holding the range's first day", () => {
    const { unit, starts } = activityBuckets("1y", now);
    expect(unit).toBe("week");
    // The range starts Thu 2025-06-18; its week starts Mon 2025-06-16.
    expect(starts[0]).toBe("2025-06-16");
    expect(starts.at(-1)).toBe("2026-06-15");
    expect(starts).toHaveLength(53);
  });

  it("crosses a year boundary in UTC", () => {
    expect(activityBuckets("7d", new Date("2026-01-02T23:59:59Z")).starts[0]).toBe("2025-12-27");
  });
});

describe("rangeStart", () => {
  const now = new Date("2026-06-17T12:00:00Z"); // a Wednesday

  it("keeps a daily range's first day and moves a weekly or monthly one to its bucket's start", () => {
    expect(rangeStart("7d", now)?.toISOString()).toBe("2026-06-11T00:00:00.000Z");
    expect(rangeStart("30d", now)?.toISOString()).toBe("2026-05-19T00:00:00.000Z");
    // 90 days back is Fri 2026-03-20: its week starts Mon 2026-03-16.
    expect(rangeStart("90d", now)?.toISOString()).toBe("2026-03-16T00:00:00.000Z");
    // A year back is Thu 2025-06-18: its week starts Mon 2025-06-16.
    expect(rangeStart("1y", now)?.toISOString()).toBe("2025-06-16T00:00:00.000Z");
    expect(rangeStart("all", now)).toBeNull();
  });
});

describe("activityUnitFor / truncateTo", () => {
  it("picks days up to a month, weeks up to a year, months beyond", () => {
    expect(activityUnitFor(7)).toBe("day");
    expect(activityUnitFor(31)).toBe("day");
    expect(activityUnitFor(32)).toBe("week");
    expect(activityUnitFor(366)).toBe("week");
    expect(activityUnitFor(367)).toBe("month");
  });

  it("starts a week on Monday, as Postgres' date_trunc does", () => {
    expect(truncateTo("week", new Date("2026-06-14T10:00:00Z")).toISOString()).toBe("2026-06-08T00:00:00.000Z"); // Sunday
    expect(truncateTo("week", new Date("2026-06-15T00:00:00Z")).toISOString()).toBe("2026-06-15T00:00:00.000Z"); // Monday
  });
});

describe("loadUserProfile", () => {
  beforeEach(() => {
    queryRawUnsafe.mockReset();
  });

  it("answers null, reading nothing more, when the account has no play", async () => {
    queryRawUnsafe.mockResolvedValueOnce([]);
    expect(await loadUserProfile({ userId: "u1", username: "alice" })).toBeNull();
    expect(queryRawUnsafe).toHaveBeenCalledTimes(1);
    // The name and the admin travel as parameters, never in the SQL text.
    const [sql, ...params] = queryRawUnsafe.mock.calls[0];
    expect(sql).not.toContain("alice");
    // The range's first instant follows them (none for all time), then the plausible-date floor.
    expect(params).toEqual(["u1", "alice", null, new Date("2000-01-01T00:00:00.000Z")]);
  });

  it("answers null when the server asked for holds none of the account's plays", async () => {
    queryRawUnsafe.mockResolvedValueOnce([
      { id: "s1", name: "Server A", type: "PLEX", plays: 3, firstPlayedAt: null, lastPlayedAt: null },
    ]);
    expect(await loadUserProfile({ userId: "u1", username: "alice", serverId: "s2" })).toBeNull();
    expect(queryRawUnsafe).toHaveBeenCalledTimes(1);
  });
});
