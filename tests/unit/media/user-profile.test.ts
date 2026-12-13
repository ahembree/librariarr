import { describe, it, expect, vi, beforeEach } from "vitest";

const queryRawUnsafe = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ prisma: { $queryRawUnsafe: queryRawUnsafe } }));

import { activityMonths, loadUserProfile, USER_PROFILE_ACTIVITY_MONTHS } from "@/lib/media/user-profile";

describe("activityMonths", () => {
  it("lists the last twelve calendar months, oldest first, ending with the current one", () => {
    const months = activityMonths(new Date("2026-06-15T12:00:00Z"));
    expect(months).toHaveLength(USER_PROFILE_ACTIVITY_MONTHS);
    expect(months[0]).toBe("2025-07");
    expect(months.at(-1)).toBe("2026-06");
  });

  it("crosses a year boundary and reads the month in UTC", () => {
    expect(activityMonths(new Date("2026-01-01T00:30:00Z"), 3)).toEqual(["2025-11", "2025-12", "2026-01"]);
    expect(activityMonths(new Date("2025-12-31T23:59:59Z"), 2)).toEqual(["2025-11", "2025-12"]);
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
    expect(params).toEqual(["u1", "alice"]);
  });

  it("answers null when the server asked for holds none of the account's plays", async () => {
    queryRawUnsafe.mockResolvedValueOnce([
      { id: "s1", name: "Server A", type: "PLEX", plays: 3, firstPlayedAt: null, lastPlayedAt: null },
    ]);
    expect(await loadUserProfile({ userId: "u1", username: "alice", serverId: "s2" })).toBeNull();
    expect(queryRawUnsafe).toHaveBeenCalledTimes(1);
  });
});
