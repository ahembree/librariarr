import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "child_process";
import { readFileSync } from "fs";
import path from "path";

// The scanner that keeps names and identifiers from a real install out of the
// repository (scripts/check-sensitive-terms.mjs), and the places that run it.
// Every term here is invented.

const ROOT = path.resolve(__dirname, "../../..");
const SCRIPT = path.join(ROOT, "scripts/check-sensitive-terms.mjs");
const TERMS = "Zed Quux\nzquux-account\n# a comment\n\nab";

/** `terms` null runs the scanner with no list configured. */
function scan(input: string, terms: string | null = TERMS, args: string[] = ["--stdin"]) {
  const env = { ...process.env };
  if (terms === null) delete env.SENSITIVE_TERMS;
  else env.SENSITIVE_TERMS = terms;
  // Run from a directory with no `.sensitive-terms` file of its own.
  const result = spawnSync("node", [SCRIPT, ...args], { input, env, cwd: path.join(ROOT, "tests"), encoding: "utf8" });
  return { status: result.status, output: result.stdout + result.stderr };
}

describe("check-sensitive-terms", () => {
  it("passes text that holds none of the terms", () => {
    expect(scan("a comment about nothing in particular\n")).toEqual({ status: 0, output: "" });
  });

  it("refuses a term, whatever its case or spacing", () => {
    for (const text of ["seen as Zed Quux on a server", "ZED QUUX", "zed   quux", "zed\tquux", "user zquux-account"]) {
      expect(scan(`first line\n${text}\n`).status, text).toBe(1);
    }
  });

  it("says where a term is without printing it or the line that holds it", () => {
    const { status, output } = scan("first line\nplayed by Zed Quux yesterday\n");
    expect(status).toBe(1);
    expect(output).toContain("input:2");
    expect(output).toContain("list entry 1");
    expect(output.toLowerCase()).not.toContain("zed");
    expect(output.toLowerCase()).not.toContain("quux");
    expect(output).not.toContain("yesterday");
  });

  it("scans only the lines a diff adds, and reports them by file and line", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10,2 +10,3 @@",
      " const unchanged = 1;",
      "-// removed: Zed Quux",
      "+// added: zquux-account",
      " const alsoUnchanged = 2;",
    ].join("\n");
    const { status, output } = scan(diff);
    expect(status).toBe(1);
    expect(output).toContain("src/a.ts:11");
    expect(output).toContain("list entry 2");
    expect(output).toContain("Found 1 occurrence");
  });

  it("refuses a term in the name of a file a diff adds", () => {
    const diff = ["diff --git a/x b/notes-zquux-account.md", "--- /dev/null", "+++ b/notes-zquux-account.md", "@@ -0,0 +1 @@", "+hello"].join("\n");
    const { status, output } = scan(diff);
    expect(status).toBe(1);
    expect(output).toContain("(file name)");
  });

  it("ignores comments, blank lines and entries too short to be a name", () => {
    // "ab" and "# a comment" are in the list above and must not count.
    expect(scan("abacus # a comment\n").status).toBe(0);
  });

  it("passes with no list configured, unless one is required", () => {
    expect(scan("Zed Quux\n", null).status).toBe(0);
    const required = scan("Zed Quux\n", null, ["--require-terms", "--stdin"]);
    expect(required.status).toBe(2);
    expect(required.output).toContain("SENSITIVE_TERMS");
  });

  it("rejects an argument it does not know rather than scanning nothing", () => {
    expect(scan("text\n", TERMS, ["--stagd"]).status).toBe(2);
  });
});

describe("where the scanner runs", () => {
  const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

  it("runs on the staged changes and on the commit message of every commit", () => {
    expect(read(".husky/pre-commit")).toContain("node scripts/check-sensitive-terms.mjs --staged");
    expect(read(".husky/commit-msg")).toContain('node scripts/check-sensitive-terms.mjs --message "$1"');
  });

  it("runs in CI on every push and pull request, and fails without its list", () => {
    const workflow = read(".github/workflows/sensitive-terms.yml");
    expect(workflow).toContain("SENSITIVE_TERMS: ${{ secrets.SENSITIVE_TERMS }}");
    expect(workflow).toMatch(/push:\s*\n\s*branches: \["\*\*"\]/);
    expect(workflow).toContain("pull_request_target:");
    expect(workflow).toContain("--require-terms --tree");
    expect(workflow).toContain("--require-terms --stdin");
    // A pull request's own code must never be checked out or run by this
    // workflow: it holds the secret list.
    expect(workflow).not.toMatch(/ref:\s*\$\{\{\s*github\.event\.pull_request\.head/);
  });

  it("keeps the list out of the repository", () => {
    expect(read(".gitignore")).toMatch(/^\/\.sensitive-terms$/m);
    const tracked = execFileSync("git", ["ls-files", ".sensitive-terms"], { cwd: ROOT, encoding: "utf8" });
    expect(tracked).toBe("");
  });
});
