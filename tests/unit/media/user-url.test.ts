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
