import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { ENCRYPTED_FIELD_NAMES } from "@/lib/secrets/fields";

// The Prisma extension decrypts stored credentials on every Prisma read; a raw
// SQL read bypasses it and gets the ciphertext. Every file that runs raw SQL
// and names an encrypted column must decrypt what it reads
// (`decryptRawRow` / `decryptStoredSecret`) — or be listed in `NOT_A_READ` with
// the reason the quoted name is not a column being read.

const SRC = path.join(process.cwd(), "src");

const NOT_A_READ: Record<string, string> = {
  "src/lib/backup/backup-service.ts": 'the ApiKey model\'s delegate name ("apiKey") in BACKUP_EXCLUDED_TABLES, not a column',
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return full === path.join(SRC, "generated") ? [] : sourceFiles(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

const RAW_SQL = /\$(queryRaw|executeRaw)|\.query\(/;
const QUOTED_SECRET = new RegExp(`"(${[...ENCRYPTED_FIELD_NAMES].join("|")})"`);
const DECRYPTS = /\bdecrypt(RawRow|StoredSecret)\(/;

const candidates = sourceFiles(SRC)
  .map((file) => ({ file: path.relative(process.cwd(), file), source: readFileSync(file, "utf8") }))
  .filter(({ source }) => RAW_SQL.test(source) && QUOTED_SECRET.test(source));

describe("raw SQL reads of encrypted columns", () => {
  it("finds the sync's raw server reads", () => {
    const files = candidates.map((c) => c.file);
    expect(files).toContain("src/lib/sync/sync-server.ts");
    expect(files).toContain("src/lib/sync/sync-incremental.ts");
    expect(files).toContain("src/lib/sync/sync-watch-history.ts");
  });

  it("every one decrypts what it reads", () => {
    const missing = candidates
      .filter(({ file, source }) => !(file in NOT_A_READ) && !DECRYPTS.test(source))
      .map(({ file }) => file);
    expect(missing).toEqual([]);
  });

  it("every exemption still applies", () => {
    const files = new Set(candidates.map((c) => c.file));
    expect(Object.keys(NOT_A_READ).filter((file) => !files.has(file))).toEqual([]);
  });
});
