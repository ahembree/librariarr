#!/usr/bin/env node
// Refuses text that contains a term from the private list of sensitive terms:
// names, account names, hostnames or anything else taken from a real install
// that must never be committed.
//
// The list is never stored in the repository. It comes from
//   - the SENSITIVE_TERMS environment variable (one term per line), which CI
//     fills from the repository secret of the same name, and
//   - the git-ignored file `.sensitive-terms` at the repository root (one term
//     per line; blank lines and lines starting with `#` are skipped).
// With no list configured the check passes, unless `--require-terms` is given.
//
// What is scanned (any combination):
//   --staged            lines the staged changes add
//   --message <file>    a commit message file
//   --tree              every tracked file
//   --commits <range>   the messages of the commits in a `git log` range
//   --stdin             text on standard input; a unified diff is scanned by
//                       its added lines, anything else whole
//
// A match prints where it is and which entry of the list it is, never the term
// or the line that holds it: the output of this script lands in public CI logs.
// Matching ignores case and treats any run of whitespace as one space.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const LIST_FILE = ".sensitive-terms";
/** Shorter entries would match inside ordinary words. */
const MIN_TERM_LENGTH = 3;

function normalize(text) {
  return text.toLowerCase().replace(/\s+/g, " ");
}

/** The configured terms, normalized, in list order (environment first). */
export function loadTerms(env = process.env, root = process.cwd()) {
  const lines = [];
  if (env.SENSITIVE_TERMS) lines.push(...env.SENSITIVE_TERMS.split(/\r?\n/));
  const file = path.join(root, LIST_FILE);
  if (existsSync(file)) lines.push(...readFileSync(file, "utf8").split(/\r?\n/));
  const terms = [];
  for (const line of lines) {
    const term = normalize(line).trim();
    if (term.length < MIN_TERM_LENGTH || term.startsWith("#")) continue;
    if (!terms.includes(term)) terms.push(term);
  }
  return terms;
}

/** The 1-based numbers of the list entries `line` contains. */
export function termsIn(line, terms) {
  const text = normalize(line);
  const found = [];
  terms.forEach((term, index) => {
    if (text.includes(term)) found.push(index + 1);
  });
  return found;
}

/**
 * Scan plain text line by line.
 * @returns {{ where: string, entries: number[] }[]}
 */
export function scanText(text, label, terms) {
  const hits = [];
  text.split("\n").forEach((line, index) => {
    const entries = termsIn(line, terms);
    if (entries.length > 0) hits.push({ where: `${label}:${index + 1}`, entries });
  });
  return hits;
}

/**
 * Scan the lines a unified diff adds, reporting each by its file and its line
 * number in the new version of that file.
 */
export function scanDiff(diff, terms) {
  const hits = [];
  let file = "(diff)";
  let lineNumber = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line.slice(4).replace(/^b\//, "");
      // A file's name can hold a term too.
      const entries = termsIn(file, terms);
      if (entries.length > 0) hits.push({ where: `${file} (file name)`, entries });
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk) {
      lineNumber = Number(hunk[1]);
      continue;
    }
    if (line.startsWith("+")) {
      const entries = termsIn(line.slice(1), terms);
      if (entries.length > 0) hits.push({ where: `${file}:${lineNumber}`, entries });
      lineNumber++;
    } else if (line.startsWith(" ")) {
      lineNumber++;
    }
  }
  return hits;
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 30 });
}

/** Every tracked text file that holds a term, by file and line. */
function scanTree(terms) {
  const hits = [];
  for (const file of git(["ls-files", "-z"]).split("\0")) {
    if (!file) continue;
    const nameEntries = termsIn(file, terms);
    if (nameEntries.length > 0) hits.push({ where: `${file} (file name)`, entries: nameEntries });
    let content;
    try {
      content = readFileSync(file);
    } catch {
      continue; // deleted in the working tree, or a submodule
    }
    if (content.includes(0)) continue; // binary
    hits.push(...scanText(content.toString("utf8"), file, terms));
  }
  return hits;
}

function isDiff(text) {
  return /^diff --git /m.test(text) || /^@@ -\d+/m.test(text);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(argv) {
  const terms = loadTerms();
  if (terms.length === 0) {
    if (argv.includes("--require-terms")) {
      console.error(
        "check-sensitive-terms: no list of sensitive terms is configured " +
          "(the SENSITIVE_TERMS secret, or a .sensitive-terms file).",
      );
      return 2;
    }
    return 0;
  }

  const hits = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--staged") {
      hits.push(...scanDiff(git(["diff", "--cached", "--unified=0", "--no-color", "--no-ext-diff"]), terms));
    } else if (arg === "--message") {
      hits.push(...scanText(readFileSync(argv[++i], "utf8"), "commit message", terms));
    } else if (arg === "--tree") {
      hits.push(...scanTree(terms));
    } else if (arg === "--commits") {
      const range = argv[++i];
      for (const sha of git(["log", "--format=%H", range]).split("\n").filter(Boolean)) {
        const message = git(["log", "-1", "--format=%an%n%ae%n%cn%n%ce%n%B", sha]);
        hits.push(...scanText(message, `commit ${sha.slice(0, 12)} (author or message)`, terms));
      }
    } else if (arg === "--stdin") {
      const text = await readStdin();
      hits.push(...(isDiff(text) ? scanDiff(text, terms) : scanText(text, "input", terms)));
    } else if (arg !== "--require-terms") {
      console.error(`check-sensitive-terms: unknown argument ${arg}`);
      return 2;
    }
  }

  if (hits.length === 0) return 0;
  console.error(
    `Found ${hits.length} occurrence(s) of a term from the private list of sensitive terms.\n` +
      "These are names or identifiers from a real install and must not be committed.\n" +
      "Replace each with an invented value (see CLAUDE.md, \"No real data in the repository\").\n",
  );
  for (const hit of hits) {
    console.error(`  ${hit.where}  (list entry ${hit.entries.join(", ")})`);
  }
  return 1;
}

// Run only as a script, so the tests can import the functions above.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  process.exitCode = await main(process.argv.slice(2));
}
