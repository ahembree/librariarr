import { describe, it, expect } from "vitest";
import {
  cleanPersonName,
  identitySpaceOf,
  isCreditKind,
  jellyfinPersonIdOf,
  normalizePersonName,
  personSourceKey,
} from "@/lib/people/person-key";

describe("normalizePersonName", () => {
  it("folds case, width and whitespace", () => {
    expect(normalizePersonName("  Alex   EXAMPLE ")).toBe("alex example");
    expect(normalizePersonName("Ａlex Example")).toBe("alex example");
    expect(normalizePersonName("Alex\tExample\n")).toBe("alex example");
  });

  it("is empty for nothing", () => {
    expect(normalizePersonName(null)).toBe("");
    expect(normalizePersonName(undefined)).toBe("");
    expect(normalizePersonName("   ")).toBe("");
  });

  it("cuts an over-long name instead of refusing it", () => {
    expect(normalizePersonName("a".repeat(500))).toHaveLength(200);
    expect(cleanPersonName("A".repeat(500))).toHaveLength(200);
  });
});

describe("cleanPersonName", () => {
  it("keeps the case and collapses whitespace", () => {
    expect(cleanPersonName("  Alex   Example ")).toBe("Alex Example");
    expect(cleanPersonName(null)).toBe("");
  });
});

describe("personSourceKey", () => {
  const plex = { id: "srv-plex", type: "PLEX" as const };
  const jellyfin = { id: "srv-jf", type: "JELLYFIN" as const };
  const emby = { id: "srv-emby", type: "EMBY" as const };

  it("uses Plex's global person id when the tag carries one", () => {
    expect(personSourceKey(plex, { tag: "Alex Example", tagKey: "abc123", id: 7 })).toEqual({
      key: "plex:abc123",
      mediaServerId: null,
    });
  });

  it("falls back to the server's own tag id for a Plex tag without one", () => {
    expect(personSourceKey(plex, { tag: "Alex Example", id: 7 })).toEqual({
      key: "plextag:srv-plex:7",
      mediaServerId: "srv-plex",
    });
  });

  it("uses the person item id on Jellyfin and Emby, per server", () => {
    expect(personSourceKey(jellyfin, { tag: "Alex Example", personId: "p-1" })).toEqual({
      key: "jf:srv-jf:p-1",
      mediaServerId: "srv-jf",
    });
    expect(personSourceKey(emby, { tag: "Alex Example", personId: "p-1" })?.key).toBe("jf:srv-emby:p-1");
  });

  it("never reads a Plex id on a Jellyfin tag or the reverse", () => {
    expect(personSourceKey(jellyfin, { tag: "Alex Example", tagKey: "abc123" })?.key).toBe("name:srv-jf:alex example");
    expect(personSourceKey(plex, { tag: "Alex Example", personId: "p-1" })?.key).toBe("name:srv-plex:alex example");
  });

  it("keys a tag with no id by its name within that server only", () => {
    const a = personSourceKey(plex, { tag: "Alex  Example" });
    const b = personSourceKey(jellyfin, { tag: "alex example" });
    expect(a).toEqual({ key: "name:srv-plex:alex example", mediaServerId: "srv-plex" });
    expect(b?.key).toBe("name:srv-jf:alex example");
    expect(a?.key).not.toBe(b?.key);
  });

  it("gives two same-named people with different ids different keys", () => {
    const a = personSourceKey(plex, { tag: "Alex Example", tagKey: "one" });
    const b = personSourceKey(plex, { tag: "Alex Example", tagKey: "two" });
    expect(a?.key).not.toBe(b?.key);
  });

  it("is null for a tag without a name", () => {
    expect(personSourceKey(plex, { tag: "  ", tagKey: "abc" })).toBeNull();
    expect(personSourceKey(jellyfin, { personId: "p-1" })).toBeNull();
  });

  it("ignores an id too long to be one", () => {
    expect(personSourceKey(plex, { tag: "Alex Example", tagKey: "x".repeat(300) })?.key).toBe("name:srv-plex:alex example");
  });
});

describe("identitySpaceOf", () => {
  it("puts every global Plex key in one space and every other key in its server's", () => {
    expect(identitySpaceOf({ key: "plex:abc", mediaServerId: null })).toBe("plex");
    expect(identitySpaceOf({ key: "plextag:s1:7", mediaServerId: "s1" })).toBe("server:s1");
    expect(identitySpaceOf({ key: "jf:s2:p", mediaServerId: "s2" })).toBe("server:s2");
  });
});

describe("jellyfinPersonIdOf", () => {
  it("reads the item id out of that server's key only", () => {
    expect(jellyfinPersonIdOf("jf:s1:p-9", "s1")).toBe("p-9");
    expect(jellyfinPersonIdOf("jf:s2:p-9", "s1")).toBeNull();
    expect(jellyfinPersonIdOf("plex:abc", "s1")).toBeNull();
    expect(jellyfinPersonIdOf("jf:s1:", "s1")).toBeNull();
  });
});

describe("isCreditKind", () => {
  it("accepts the three kinds and nothing else", () => {
    expect(isCreditKind("ACTOR")).toBe(true);
    expect(isCreditKind("DIRECTOR")).toBe(true);
    expect(isCreditKind("WRITER")).toBe(true);
    expect(isCreditKind("actor")).toBe(false);
    expect(isCreditKind(null)).toBe(false);
  });
});
