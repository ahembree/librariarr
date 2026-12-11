import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { isSecretField } from "@/lib/audit/models";
import {
  ENCRYPTED_FIELDS,
  ENCRYPTED_FIELD_NAMES,
  ENCRYPTED_JSON_KEYS,
  NULLABLE_ENCRYPTED_FIELDS,
  UNENCRYPTED_FIELDS,
  clearedSecretValue,
} from "@/lib/secrets/fields";

// Every column that holds a credential is stored encrypted (`ENCRYPTED_FIELDS`)
// or listed with the reason it is not (`UNENCRYPTED_FIELDS`: a one-way hash, or no credential at all). A new column whose name says it is a
// credential fails here until someone decides which.

interface Column {
  model: string;
  field: string;
  type: string;
  optional: boolean;
}

function schemaColumns(): Column[] {
  const schema = readFileSync(path.join(process.cwd(), "prisma", "schema.prisma"), "utf8");
  const columns: Column[] = [];
  for (const block of schema.matchAll(/^model (\w+) \{\n([\s\S]*?)^\}/gm)) {
    for (const line of block[2].split("\n")) {
      const match = /^\s+(\w+)\s+(\w+)(\?|\[\])?(\s|$)/.exec(line);
      if (match) columns.push({ model: block[1], field: match[1], type: match[2], optional: match[3] === "?" });
    }
  }
  return columns;
}

const columns = schemaColumns();
const encrypted = new Set(
  Object.entries(ENCRYPTED_FIELDS).flatMap(([model, fields]) => fields.map((field) => `${model}.${field}`)),
);

describe("stored credential classification", () => {
  it("reads the schema", () => {
    expect(columns.length).toBeGreaterThan(200);
    expect(columns).toContainEqual({ model: "MediaServer", field: "accessToken", type: "String", optional: false });
    expect(columns).toContainEqual({ model: "User", field: "plexToken", type: "String", optional: true });
  });

  it("classifies every credential-named String column", () => {
    const unclassified = columns
      .filter((column) => column.type === "String" && isSecretField(column.field))
      .map((column) => `${column.model}.${column.field}`)
      .filter((name) => !encrypted.has(name) && !(name in UNENCRYPTED_FIELDS));
    expect(unclassified).toEqual([]);
  });

  it("lists only String columns that exist", () => {
    const known = new Set(columns.filter((column) => column.type === "String").map((c) => `${c.model}.${c.field}`));
    expect([...encrypted, ...Object.keys(UNENCRYPTED_FIELDS)].filter((name) => !known.has(name))).toEqual([]);
  });

  it("lists only Json columns for the encrypted JSON keys", () => {
    const json = new Set(columns.filter((column) => column.type === "Json").map((c) => `${c.model}.${c.field}`));
    const listed = Object.entries(ENCRYPTED_JSON_KEYS).flatMap(([model, cols]) => Object.keys(cols).map((c) => `${model}.${c}`));
    expect(listed.filter((name) => !json.has(name))).toEqual([]);
  });

  it("knows which encrypted columns may be NULL", () => {
    const nullable = columns
      .filter((column) => column.optional && encrypted.has(`${column.model}.${column.field}`))
      .map((column) => `${column.model}.${column.field}`);
    expect([...NULLABLE_ENCRYPTED_FIELDS].sort()).toEqual(nullable.sort());
    expect(clearedSecretValue("User", "plexToken")).toBeNull();
    expect(clearedSecretValue("MediaServer", "accessToken")).toBe("");
  });

  it("gives every unencrypted column a reason and never both treatments", () => {
    for (const [name, reason] of Object.entries(UNENCRYPTED_FIELDS)) {
      expect(reason.length, name).toBeGreaterThan(10);
      expect(encrypted.has(name), name).toBe(false);
    }
  });

  it("names every encrypted column and JSON key", () => {
    expect([...ENCRYPTED_FIELD_NAMES].sort()).toEqual([
      "accessToken",
      "aiApiKey",
      "apiKey",
      "backupEncryptionPassword",
      "discordWebhookUrl",
      "oidcClientSecret",
      "plexToken",
    ]);
  });
});
