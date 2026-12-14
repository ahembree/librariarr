import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import { parsePlayedBy, playedByCacheKey } from "@/lib/media/user-played-items";
import { itemRestrictionSql } from "@/lib/media/breakdown";

describe("parsePlayedBy", () => {
  it("is null without a user", () => {
    expect(parsePlayedBy(new URLSearchParams({ since: "2025-01-01" }))).toBeNull();
  });

  it("reads the account name, an empty one included", () => {
    expect(parsePlayedBy(new URLSearchParams({ user: "alice" }))).toEqual({ username: "alice", since: null });
    expect(parsePlayedBy(new URLSearchParams({ user: "" }))).toEqual({ username: "", since: null });
  });

  it("reads `since` as an instant, and refuses one that is not a date", () => {
    expect(parsePlayedBy(new URLSearchParams({ user: "alice", since: "2025-01-01T00:00:00.000Z" }))).toEqual({
      username: "alice",
      since: new Date("2025-01-01T00:00:00.000Z"),
    });
    expect(parsePlayedBy(new URLSearchParams({ user: "alice", since: "soon" }))).toBe("invalid");
    // ISO 8601 only, as the history route takes it.
    expect(parsePlayedBy(new URLSearchParams({ user: "alice", since: "0" }))).toBe("invalid");
    expect(parsePlayedBy(new URLSearchParams({ user: "alice", since: "June 1" }))).toBe("invalid");
    expect(parsePlayedBy(new URLSearchParams({ user: "alice", since: "2025-01-01" }))).toEqual({
      username: "alice",
      since: new Date("2025-01-01T00:00:00.000Z"),
    });
  });
});

describe("playedByCacheKey", () => {
  it("is empty for the library's figures and tells users and ranges apart", () => {
    expect(playedByCacheKey(null)).toBe("");
    const all = playedByCacheKey({ username: "alice", since: null });
    const recent = playedByCacheKey({ username: "alice", since: new Date("2025-01-01T00:00:00.000Z") });
    const other = playedByCacheKey({ username: "bob", since: null });
    expect(new Set([all, recent, other]).size).toBe(3);
    // A name holding the key's separators cannot pass for another user's.
    expect(playedByCacheKey({ username: 'a","b', since: null })).not.toBe(playedByCacheKey({ username: "a", since: null }));
  });
});

describe("itemRestrictionSql", () => {
  it("adds nothing when every item counts", () => {
    const params: unknown[] = [["s1"]];
    expect(itemRestrictionSql(null, params)).toBe("");
    expect(params).toHaveLength(1);
  });

  it("appends the ids as one array parameter", () => {
    const params: unknown[] = [["s1"], 2];
    expect(itemRestrictionSql(["a", "b"], params)).toBe("AND mi.id = ANY($3::text[])");
    expect(params).toEqual([["s1"], 2, ["a", "b"]]);
  });
});
