import { describe, it, expect } from "vitest";
import {
  MASKED,
  MAX_INLINE_VALUE,
  MAX_META_VALUE,
  changesMeta,
  diffFields,
  formatChanges,
  formatInline,
  formatMeta,
  isRelationWrite,
  maskNestedSecrets,
  redactUrl,
  rowLabel,
  snapshotFields,
} from "@/lib/audit/diff";
import type { AuditPolicy } from "@/lib/audit/models";

const RULE_SET: AuditPolicy = { mode: "always", label: ["name"], qualifiers: ["type"], transitionsOnly: ["actionsHeldSince"] };

describe("diffFields", () => {
  it("lists only the fields whose value changes", () => {
    const before = { id: "rs1", name: "Requested", stickyMatches: true, enabled: true, rules: [{ field: "playCount" }] };
    const data = { name: "Requested", stickyMatches: false, enabled: true, rules: [{ field: "playCount" }] };
    expect(diffFields(before, data, RULE_SET)).toEqual([{ field: "stickyMatches", from: true, to: false }]);
  });

  it("compares Json and arrays by value, keys in any order", () => {
    const before = { rules: { a: 1, b: [1, 2] }, serverIds: ["s1", "s2"] };
    expect(diffFields(before, { rules: { b: [1, 2], a: 1 }, serverIds: ["s1", "s2"] }, RULE_SET)).toEqual([]);
    expect(diffFields(before, { serverIds: ["s1"] }, RULE_SET)).toEqual([
      { field: "serverIds", from: ["s1", "s2"], to: ["s1"] },
    ]);
  });

  it("never lists updatedAt, createdAt or a policy's ignored fields", () => {
    const policy: AuditPolicy = { mode: "always", ignore: ["lastUsedAt"] };
    expect(diffFields({ a: 1 }, { updatedAt: new Date(), createdAt: new Date(), lastUsedAt: new Date(), a: 1 }, policy)).toEqual([]);
  });

  it("logs a transitions-only field only between null and a value", () => {
    const t1 = new Date("2026-12-09T04:00:00Z");
    const t2 = new Date("2026-12-09T05:00:00Z");
    expect(diffFields({ actionsHeldSince: t1 }, { actionsHeldSince: t2 }, RULE_SET)).toEqual([]);
    expect(diffFields({ actionsHeldSince: null }, { actionsHeldSince: t1 }, RULE_SET)).toEqual([
      { field: "actionsHeldSince", from: null, to: t1 },
    ]);
    expect(diffFields({ actionsHeldSince: t1 }, { actionsHeldSince: null }, RULE_SET)).toEqual([
      { field: "actionsHeldSince", from: t1, to: null },
    ]);
  });

  it("compares dates by instant", () => {
    const at = "2026-01-01T00:00:00.000Z";
    expect(diffFields({ startDate: new Date(at) }, { startDate: new Date(at) }, { mode: "always" })).toEqual([]);
  });

  it("prefers the returned row's value, which applies atomic operators", () => {
    expect(diffFields({ sessionVersion: 3 }, { sessionVersion: { increment: 1 } }, { mode: "always" }, { sessionVersion: 4 })).toEqual([
      { field: "sessionVersion", from: 3, to: 4 },
    ]);
    expect(diffFields({ sessionVersion: 3 }, { sessionVersion: { increment: 1 } }, { mode: "always" })).toEqual([
      { field: "sessionVersion", from: 3, to: "(increment 1)" },
    ]);
    expect(diffFields({ a: 1 }, { a: { set: 2 } }, { mode: "always" })).toEqual([{ field: "a", from: 1, to: 2 }]);
  });

  it("names a nested relation write rather than treating it as a value", () => {
    const [change] = diffFields({}, { collection: { connect: { id: "c1" } } }, { mode: "always" });
    expect(change.field).toBe("collection");
    expect(change.to).toBe('(nested connect: {"connect":{"id":"c1"}})');
  });

  it("lists every field set when there is no previous row", () => {
    expect(diffFields(null, { name: "New", enabled: true }, RULE_SET)).toEqual([
      { field: "name", from: undefined, to: "New" },
      { field: "enabled", from: undefined, to: true },
    ]);
  });

  it("skips fields the data leaves undefined", () => {
    expect(diffFields({ a: 1 }, { a: undefined }, { mode: "always" })).toEqual([]);
  });
});

describe("isRelationWrite", () => {
  it("tells relation operators from Json values and scalar operators", () => {
    expect(isRelationWrite({ connect: { id: "x" } })).toBe(true);
    expect(isRelationWrite({ create: {}, connect: {} })).toBe(true);
    expect(isRelationWrite({ set: 1 })).toBe(false);
    expect(isRelationWrite({ field: "playCount" })).toBe(false);
    expect(isRelationWrite([{ connect: 1 }])).toBe(false);
    expect(isRelationWrite(null)).toBe(false);
  });
});

describe("formatting", () => {
  it("masks credentials everywhere and only says they changed", () => {
    expect(formatInline("apiKey", "abc")).toBe(MASKED);
    expect(formatMeta("plexToken", "abc")).toBe(MASKED);
    expect(formatMeta("discordWebhookUrl", "https://discord/x")).toBe(MASKED);
    expect(formatChanges([{ field: "apiKey", from: "a", to: "b" }], "diff")).toBe("apiKey: changed");
    expect(formatChanges([{ field: "passwordHash", from: null, to: "h" }], "diff")).toBe("passwordHash: set");
    expect(formatChanges([{ field: "aiApiKey", from: "k", to: null }], "diff")).toBe("aiApiKey: cleared");
    expect(formatInline("apiKey", null)).toBe("null");
  });

  it("masks credentials held inside a JSON value, at any depth", () => {
    const snapshot = { oidcIssuer: "https://idp", oidcClientSecret: "OIDC-SECRET", nested: [{ apiKey: "K", keep: 1 }], cleared: { aiApiKey: null } };
    expect(maskNestedSecrets(snapshot)).toEqual({
      oidcIssuer: "https://idp",
      oidcClientSecret: MASKED,
      nested: [{ apiKey: MASKED, keep: 1 }],
      cleared: { aiApiKey: null },
    });
    expect(JSON.stringify(formatMeta("previousSsoConfig", snapshot))).not.toContain("OIDC-SECRET");
    expect(formatInline("previousSsoConfig", { oidcClientSecret: "OIDC-SECRET" })).not.toContain("OIDC-SECRET");
    const nestedWrite = diffFields({ name: "u" }, { user: { update: { plexToken: "TOKEN" } } }, { mode: "always" });
    expect(formatChanges(nestedWrite, "diff")).not.toContain("TOKEN");
  });

  it("prints a setting about credentials, which is not one", () => {
    expect(formatChanges([{ field: "discordNotifyApiKeys", from: true, to: false }], "diff")).toBe("discordNotifyApiKeys: true → false");
    expect(formatMeta("discordNotifyApiKeys", false)).toBe(false);
  });

  it("keeps an address readable but masks what can carry a credential in it", () => {
    expect(redactUrl("http://radarr:7878")).toBe("http://radarr:7878");
    expect(redactUrl("http://radarr:7878/")).toBe("http://radarr:7878/");
    expect(redactUrl("https://llm.lan/v1")).toBe("https://llm.lan/v1");
    expect(redactUrl("https://user:pass@llm.lan/v1")).toBe(`https://${MASKED}@llm.lan/v1`);
    expect(redactUrl("https://llm.lan/v1?key=SECRET#frag")).toBe(`https://llm.lan/v1?${MASKED}#${MASKED}`);
    expect(redactUrl("not a url")).toBe("not a url");
    expect(redactUrl("host?token=SECRET")).toBe(MASKED);
    expect(formatChanges([{ field: "aiBaseUrl", from: null, to: "https://u:p@llm.lan/v1" }], "diff")).toBe(`aiBaseUrl: null → "https://${MASKED}@llm.lan/v1"`);
    expect(formatMeta("url", "http://plex:32400?X-Plex-Token=T")).toBe(`http://plex:32400?${MASKED}`);
    expect(JSON.stringify(maskNestedSecrets({ externalUrl: "https://a:b@x.y/" }))).not.toContain("a:b");
  });

  it("prints values inline and bounds long ones", () => {
    expect(formatChanges([{ field: "stickyMatches", from: true, to: false }], "diff")).toBe("stickyMatches: true → false");
    expect(formatChanges([{ field: "name", from: undefined, to: "X" }], "values")).toBe('name: "X"');
    expect(formatInline("when", new Date("2026-01-01T00:00:00Z"))).toBe("2026-01-01T00:00:00.000Z");
    expect(formatInline("a", undefined)).toBe("unset");
    const long = "x".repeat(MAX_INLINE_VALUE + 10);
    expect(formatInline("name", long)).toContain(`(${long.length} chars)`);
    const rules = Array.from({ length: 20 }, (_, i) => ({ field: `f${i}` }));
    expect(formatInline("rules", rules)).toMatch(/^\(\d+ chars\)$/);
  });

  it("keeps whole values in meta, truncating only runaway ones", () => {
    expect(formatMeta("rules", [{ a: 1 }])).toEqual([{ a: 1 }]);
    expect(formatMeta("size", BigInt(5))).toBe("5");
    expect(formatMeta("x", undefined)).toBeNull();
    const huge = "y".repeat(MAX_META_VALUE + 1);
    expect(formatMeta("message", huge)).toEqual({ truncated: true, length: huge.length, preview: huge.slice(0, MAX_META_VALUE) });
    expect(changesMeta([{ field: "apiKey", from: "a", to: "b" }, { field: "enabled", from: true, to: false }])).toEqual({
      apiKey: { from: MASKED, to: MASKED },
      enabled: { from: true, to: false },
    });
  });
});

describe("rowLabel", () => {
  it("names a row with its label, qualifiers and id", () => {
    expect(rowLabel({ id: "rs1", name: "Requested", type: "MOVIE" }, RULE_SET)).toBe(' "Requested" [MOVIE, rs1]');
    expect(rowLabel({ id: "s1" }, { mode: "always", label: [] })).toBe(" [s1]");
    expect(rowLabel({ id: "u1", username: "", localUsername: "admin" }, { mode: "always", label: ["username", "localUsername"] })).toBe(' "admin" [u1]');
    expect(rowLabel(null, RULE_SET)).toBe("");
  });
});

describe("snapshotFields", () => {
  it("lists a row's values without bookkeeping or relation writes", () => {
    expect(
      snapshotFields({ id: "a", name: "N", updatedAt: new Date(), lastUsedAt: new Date(), user: { connect: { id: "u" } } }, {
        mode: "always",
        ignore: ["lastUsedAt"],
      }),
    ).toEqual([
      { field: "id", from: undefined, to: "a" },
      { field: "name", from: undefined, to: "N" },
    ]);
    expect(snapshotFields(null, RULE_SET)).toEqual([]);
  });
});
