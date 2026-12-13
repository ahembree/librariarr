import { describe, it, expect, vi, beforeEach } from "vitest";

const queryRawUnsafe = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ prisma: { $queryRawUnsafe: queryRawUnsafe } }));

import {
  activityBuckets,
  activityUnitFor,
  loadUserProfile,
  truncateTo,
  USER_PROFILE_ACTIVITY_MONTHS,
} from "@/lib/media/user-profile";

describe("activityBuckets", () => {
  const now = new Date("2026-06-17T12:00:00Z"); // a Wednesday

  it("draws all time as the last twelve calendar months, ending with the current one", () => {
    const { unit, starts } = activityBuckets("all", now);
    expect(unit).toBe("month");
    expect(starts).toHaveLength(USER_PROFILE_ACTIVITY_MONTHS);
    expect(starts[0]).toBe("2025-07-01");
    expect(starts.at(-1)).toBe("2026-06-01");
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

  it("draws a year as months, the first holding the range's first day", () => {
    const { unit, starts } = activityBuckets("1y", now);
    expect(unit).toBe("month");
    expect(starts[0]).toBe("2025-06-01");
    expect(starts.at(-1)).toBe("2026-06-01");
  });

  it("crosses a year boundary in UTC", () => {
    expect(activityBuckets("7d", new Date("2026-01-02T23:59:59Z")).starts[0]).toBe("2025-12-27");
  });
});

describe("activityUnitFor / truncateTo", () => {
  it("picks days up to a month, weeks up to a quarter, months beyond", () => {
    expect(activityUnitFor("7d")).toBe("day");
    expect(activityUnitFor("30d")).toBe("day");
    expect(activityUnitFor("90d")).toBe("week");
    expect(activityUnitFor("1y")).toBe("month");
    expect(activityUnitFor("all")).toBe("month");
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
    // The range's first instant follows them: none for all time.
    expect(params).toEqual(["u1", "alice", null]);
  });

  it("answers null when the server asked for holds none of the account's plays", async () => {
    queryRawUnsafe.mockResolvedValueOnce([
      { id: "s1", name: "Server A", type: "PLEX", plays: 3, firstPlayedAt: null, lastPlayedAt: null },
    ]);
    expect(await loadUserProfile({ userId: "u1", username: "alice", serverId: "s2" })).toBeNull();
    expect(queryRawUnsafe).toHaveBeenCalledTimes(1);
  });
});
