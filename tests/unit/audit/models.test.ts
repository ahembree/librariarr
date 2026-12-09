import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import path from "path";
import { AUDIT_POLICIES, isSecretField } from "@/lib/audit/models";

const schema = readFileSync(path.join(process.cwd(), "prisma/schema.prisma"), "utf8");
const models = [...schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)].map((m) => ({
  name: m[1],
  fields: m[2]
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[0])
    .filter((f) => f && /^[a-z]\w*$/.test(f)),
}));

describe("AUDIT_POLICIES", () => {
  it("classifies every model in the schema, and nothing else", () => {
    expect(Object.keys(AUDIT_POLICIES).sort()).toEqual(models.map((m) => m.name).sort());
  });

  it("gives every model it does not always audit a reason", () => {
    for (const [model, policy] of Object.entries(AUDIT_POLICIES)) {
      if (policy.mode !== "always") expect(policy.reason?.length ?? 0, model).toBeGreaterThan(20);
    }
  });

  it("names only fields the model has", () => {
    for (const { name, fields } of models) {
      const policy = AUDIT_POLICIES[name as keyof typeof AUDIT_POLICIES];
      const named = [...(policy.label ?? []), ...(policy.qualifiers ?? []), ...(policy.ignore ?? []), ...(policy.transitionsOnly ?? [])];
      for (const field of named) expect(fields, `${name}.${field}`).toContain(field);
    }
  });

  it("audits every model a person configures", () => {
    for (const model of ["RuleSet", "Collection", "AppSettings", "MediaServer", "ApiKey", "User", "LifecycleException", "SonarrInstance"]) {
      expect(AUDIT_POLICIES[model as keyof typeof AUDIT_POLICIES].mode).toBe("always");
    }
  });
});

describe("isSecretField", () => {
  it("covers every stored credential column", () => {
    for (const field of [
      "accessToken",
      "apiKey",
      "plexToken",
      "passwordHash",
      "keyHash",
      "backupEncryptionPassword",
      "oidcClientSecret",
      "aiApiKey",
      "discordWebhookUrl",
    ]) {
      expect(isSecretField(field), field).toBe(true);
    }
    for (const field of ["stickyMatches", "name", "url", "discordWebhookAvatarUrl", "plexLoginEnabled"]) {
      expect(isSecretField(field), field).toBe(false);
    }
  });

  it("matches every credential the response sanitiser masks", () => {
    const source = readFileSync(path.join(process.cwd(), "src/lib/api/sanitize.ts"), "utf8");
    const block = /SENSITIVE_FIELDS = new Set\(\[([\s\S]*?)\]\)/.exec(source)?.[1] ?? "";
    const fields = [...block.matchAll(/"(\w+)"/g)].map((m) => m[1]);
    expect(fields.length).toBeGreaterThan(3);
    for (const field of fields) expect(isSecretField(field), field).toBe(true);
  });
});
