/**
 * `<lastmod>` for every sitemap URL: the date of the newest commit that
 * touched any file the page is built from, read from git once per build.
 *
 * - A docs URL `/docs/<path>/` is built from `src/content/docs/docs/<path>.mdx`
 *   (or `<path>/index.mdx`; `/docs/` from `docs/index.mdx`), the date
 *   Starlight shows as "Last updated"; any other URL from its file under
 *   `src/pages/`.
 * - Pages that render content from elsewhere list those sources in
 *   `EXTRA_SOURCES` (a path ending in `/` covers every file under it), so a
 *   change there dates the page too.
 * - A URL with no source file in the history, or a build without git, gets
 *   no `<lastmod>`, which crawlers treat as unknown, never as a wrong date.
 *
 * Reads the log as Starlight does for "Last updated" (`utils/git.js`): NUL-
 * separated names (`-z`, so a path git would quote still matches) and the
 * newest date seen per file, not the first (log order is not date order once
 * history is rebased or merged).
 *
 * Needs the full history: `docs-deploy.yml` checks out with `fetch-depth: 0`.
 * A shallow clone dates every older file to its oldest fetched commit.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const DOCS_ROOT = path.dirname(fileURLToPath(import.meta.url));

/** Repo-relative paths of what each URL renders beyond its own page file. */
export const EXTRA_SOURCES = {
  // The landing page: its logo, screenshots and backdrop, the version badge
  // (package.json) and the figures and criteria counted from the rule engine.
  "/": [
    "docs/src/components/LogoMark.astro",
    "docs/public/screenshots/",
    "package.json",
    "src/lib/conditions/fields.ts",
    "src/lib/conditions/operators.ts",
    "src/lib/conditions/sections.ts",
    "src/lib/lifecycle/action-types.ts",
  ],
  // The API reference renders the OpenAPI document the build generates.
  "/docs/advanced/api-reference/": [
    "docs/src/components/ApiReference.astro",
    "scripts/generate-openapi.ts",
    "src/lib/api-keys/openapi.ts",
    "src/lib/api-keys/scopes.ts",
    "src/lib/api-keys/limits.ts",
    "package.json",
  ],
};

/** Parses `git log --format=t:%ct --name-only -z` into path → newest ms. */
export function parseGitLog(stdout) {
  const dates = new Map();
  let running = null;
  for (const raw of stdout.split("\0")) {
    const entry = raw.replace(/^\n+/, "");
    if (entry === "") continue;
    if (/^t:\d+$/.test(entry)) {
      running = Number.parseInt(entry.slice(2), 10) * 1000;
      continue;
    }
    if (running === null) continue;
    dates.set(entry, Math.max(dates.get(entry) ?? 0, running));
  }
  return dates;
}

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

/** { repoRoot, docsPrefix, dates } or null without git history. */
function readHistory() {
  try {
    const repoRoot = git(["rev-parse", "--show-toplevel"], DOCS_ROOT).trim();
    const docsPrefix = path.relative(repoRoot, DOCS_ROOT).split(path.sep).join("/");
    const pathspecs = [
      `${docsPrefix}/src/content/docs`,
      `${docsPrefix}/src/pages`,
      ...new Set(Object.values(EXTRA_SOURCES).flat()),
    ];
    const stdout = git(["log", "--format=t:%ct", "--name-only", "-z", "--", ...pathspecs], repoRoot);
    return { repoRoot, docsPrefix, dates: parseGitLog(stdout) };
  } catch {
    return null;
  }
}

/** The page file a URL path may come from (repo-relative), most specific first. */
export function pageCandidates(urlPath, docsPrefix) {
  const clean = urlPath.replace(/^\/+|\/+$/g, "");
  if (clean === "") return [`${docsPrefix}/src/pages/index.astro`];
  if (clean === "docs" || clean.startsWith("docs/")) {
    const base = `${docsPrefix}/src/content/docs/${clean}`;
    return [`${base}.mdx`, `${base}.md`, `${base}/index.mdx`, `${base}/index.md`];
  }
  const base = `${docsPrefix}/src/pages/${clean}`;
  return [`${base}.astro`, `${base}/index.astro`, `${base}.md`, `${base}.mdx`];
}

/** The newest date among `sources` (a trailing `/` matches everything under it). */
export function newestOf(sources, dates) {
  let newest = 0;
  for (const source of sources) {
    if (source.endsWith("/")) {
      for (const [file, date] of dates) if (file.startsWith(source)) newest = Math.max(newest, date);
    } else {
      newest = Math.max(newest, dates.get(source) ?? 0);
    }
  }
  return newest;
}

/**
 * Returns the `serialize` hook for `@astrojs/sitemap`. The history is read
 * once, when the first URL is serialized.
 */
export function lastmodFromGit() {
  let history;
  return (item) => {
    history ??= readHistory();
    if (!history) return item;
    const { repoRoot, docsPrefix, dates } = history;
    const urlPath = new URL(item.url).pathname;
    // The page's own file decides whether it has a date at all: one that has
    // gone (renamed away) or was never committed gets none.
    const page = pageCandidates(urlPath, docsPrefix).find(
      (f) => dates.has(f) && existsSync(path.join(repoRoot, f)),
    );
    if (!page) return item;
    const extra = EXTRA_SOURCES[urlPath.endsWith("/") ? urlPath : `${urlPath}/`] ?? [];
    item.lastmod = new Date(newestOf([page, ...extra], dates)).toISOString();
    return item;
  };
}
