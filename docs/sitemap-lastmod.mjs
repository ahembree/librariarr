/**
 * `<lastmod>` for every sitemap URL: the date of the last commit that touched
 * the page's source file, read from git once per build.
 *
 * A docs URL `/docs/<path>/` maps to `src/content/docs/docs/<path>.mdx` (or
 * `<path>/index.mdx`, `/docs/` to `docs/index.mdx`), the same date Starlight
 * shows as "Last updated"; any other URL maps to its file under `src/pages/`.
 * A URL with no matching file, or a build without git history, gets no
 * `<lastmod>`, which crawlers treat as unknown, never as a wrong date.
 *
 * Needs the full history: `docs-deploy.yml` checks out with `fetch-depth: 0`
 * (also for Starlight's "Last updated"). A shallow clone dates every file to
 * its one fetched commit.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const DOCS_ROOT = path.dirname(fileURLToPath(import.meta.url));

/** path (relative to docs/) → ISO date of its newest commit. */
function readCommitDates() {
  const dates = new Map();
  let log;
  try {
    // Newest first: the first date seen for a file is its last change.
    log = execFileSync(
      "git",
      ["log", "--format=@%cI", "--name-only", "--relative", "--", "src/content/docs", "src/pages"],
      { cwd: DOCS_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch {
    return dates;
  }
  let current = null;
  for (const line of log.split("\n")) {
    if (line.startsWith("@")) current = line.slice(1);
    else if (line && current && !dates.has(line)) dates.set(line, current);
  }
  return dates;
}

/** The source files a URL path may come from, most specific first. */
function candidates(urlPath) {
  const clean = urlPath.replace(/^\/+|\/+$/g, "");
  if (clean === "") return ["src/pages/index.astro"];
  if (clean === "docs" || clean.startsWith("docs/")) {
    const base = `src/content/docs/${clean}`;
    return [`${base}.mdx`, `${base}.md`, `${base}/index.mdx`, `${base}/index.md`];
  }
  const base = `src/pages/${clean}`;
  return [`${base}.astro`, `${base}/index.astro`, `${base}.md`, `${base}.mdx`];
}

/**
 * Returns the `serialize` hook for `@astrojs/sitemap`. Dates are read once,
 * when the first URL is serialized.
 */
export function lastmodFromGit() {
  let dates;
  return (item) => {
    dates ??= readCommitDates();
    const urlPath = new URL(item.url).pathname;
    const file = candidates(urlPath).find(
      (f) => dates.has(f) && existsSync(path.join(DOCS_ROOT, f)),
    );
    if (file) item.lastmod = dates.get(file);
    return item;
  };
}
