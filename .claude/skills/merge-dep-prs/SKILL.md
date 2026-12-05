---
name: merge-dep-prs
description: Evaluate, fix, validate and merge the open Dependabot PRs one at a time until none are left. Use when asked to work through dependency PRs, merge dependabot PRs, or get the dependencies label to zero.
---

# /merge-dep-prs

Merge every open PR labelled `dependencies`, one at a time. Don't treat green CI as approval:
route tests mock the session and external clients, so a breaking runtime change can pass
(iron-session v9 broke every login with only Browser E2E failing).

**Passing lint, types, tests, build and CI is not the evaluation.** Step 1 is. A run that
validated and merged ten PRs without it is a skipped step, not a fast one.

**The list is not fixed.** Dependabot stops at 10 open PRs (5 for `docs/` and for Actions), so
every merge frees a slot and a new batch can open mid-run; it also closes a PR and opens a
replacement when a newer release lands (astro 571 → 595, the old branch deleted). List the
open PRs again before each one and after the last merge; "done" is an empty list on a fresh
read.

## For each PR

1. **Evaluate before validating. This is a gate: no merge without its written result.**
   - Read the changelog for **every** version between the old and the new one. The PR body is
     often cut off (`... (truncated)`) or names an older version than the lockfile now holds;
     open the linked release notes/CHANGELOG for whatever is missing. Where to find it:
     - The GitHub release page (`/releases/tag/<tag>`) has the full list the PR body truncates.
     - Most packages do not ship a CHANGELOG in `node_modules`.
     - A large monorepo CHANGELOG (astro, starlight) comes back cut off or empty from its
       `github.com/…/blob/…` page; read `raw.githubusercontent.com/<owner>/<repo>/refs/heads/main/<path>`.
   - Find what actually imports the package: `grep -rn "from \"<pkg>\"\|require(\"<pkg>\")" src e2e tests scripts`
     (and `docs/src` for a `/docs` PR). If nothing does, find what does. An unused direct
     dependency means the bump changes nothing the app runs (the UI imports Radix through the
     `radix-ui` umbrella package, so a bump of an individual `@radix-ui/react-*` package does
     not reach a single component), and the update that matters is the umbrella one.
   - For every entry that changes behaviour (a removal, a stricter parse, a changed default,
     a new limit, a deprecation), open each call site and decide whether it needs a change.
     Majors and anything touching auth/sessions/HTTP clients get this for every call site.
     Known checks are under "Package notes" below.
   - Write the result: one line per behaviour change naming the call site checked and the
     verdict (`no change needed — …` / `changed …`), plus whether the package is used at all.
     It goes into the squash commit body (`commit_message`) in step 5 and into your report
     to the user. A PR with no written evaluation is not ready to merge.
   - The verdict can be "don't merge". A bump to a major the runtime does not run (below) is
     answered with an `ignore` rule in `.github/dependabot.yml`, in your own PR; Dependabot
     then closes its PR itself.
2. Update the branch to main (`PUT repos/{owner}/{repo}/pulls/{n}/update-branch`) — the
   ruleset only merges up-to-date branches, so every merge makes the rest stale. Usually
   Dependabot has already rebased it (each push to main starts its runs) and the call answers
   422 "There are no new commits on the base branch": check `git merge-base --is-ancestor
   origin/main <head>` before resolving anything. On a merge conflict, see Gotchas.
3. Check it out and run (with the pnpm version in `packageManager`, installed via
   `npm install -g pnpm@<version>` like the Dockerfile — not corepack):
   `pnpm install --frozen-lockfile && pnpm exec prisma generate`,
   `pnpm lint`, `pnpm exec tsc --noEmit`, `pnpm test:unit`, integration tests (below),
   `pnpm build`; for a `/docs` PR, `pnpm install --frozen-lockfile && pnpm build` in `docs/`.
   On a small machine (integration alone is ~15 min on 4 CPUs), one local run with every
   pending bump applied together (`pnpm add <pkg>@<ver> …` on a worktree of main) may stand
   in for a run per PR — each PR still needs its own evaluation and its own green CI.
4. If code changes are needed, push them to the Dependabot branch.
5. Wait for CI on the final head (see "Reading CI"), then squash-merge with `sha` set to the
   full 40-character head SHA (`git ls-remote origin <branch>`).
   Take the version for `commit_title` from the lockfile on that head
   (`git show <sha>:pnpm-lock.yaml | grep -E "^  '?<pkg>@"` — only scoped names are quoted:
   `'@playwright/test@1.64.1':` but `next@16.4.3:`), never from the PR title, the branch name
   or your earlier notes: Dependabot moves the version while you work (lucide-react 1.84 →
   1.85, astro 7.4.13 → 7.4.14 in one run) without renaming the branch. When it moved,
   extend the evaluation with the new versions' entries before merging. Put the step-1
   evaluation in `commit_message`.
6. Check the CI run the merge starts on `main`. If it fails, fix that before the next PR —
   every later PR is built on top of it.

## Reading CI

- Wait for the named checks, not a count: early checks (title lint, Docker, Build Docs)
  finish before `Integration Tests` and `Browser E2E (compose)` are even created, so "every
  check so far is complete" can be true too soon. On a PR, wait until both exist and every
  check is complete. GitHub refuses a merge that comes too early ("6 of 6 required status
  checks are expected").
- On `main` there is no Browser E2E (`e2e.yml` runs on PRs only); wait for
  `Integration Tests` there.
- Not failures:
  - `CodeQL` concluding `neutral` on a PR.
  - On `main`, the nightly image jobs (`build / Build (amd64|arm64)`, `Publish Multi-Arch
    Image`, `Scan Image`) concluding `cancelled`: `docker-nightly.yml` has
    `concurrency: docker-nightly, cancel-in-progress: true`, so any newer push to main
    (yours or anyone's) cancels them. `Scan Image` is report-only and can sit queued for a
    long time; don't wait on it.
  - The commit status `code/snyk` erroring with "Code test limit reached": the Snyk
    account's Code quota, not a finding (`security/snyk` is the dependency check). On your
    own PR, say so once in a comment.
- **A red check on a PR whose diff cannot reach it** (an integration failure on a `/docs`-only
  bump) is main's. Read the log, find the cause in main's code or tests, fix it in your own
  PR, merge that, then `update-branch` the dependency PR. Don't re-run until it passes.

## After the list is empty

Run `pnpm audit` (root and `docs/`). Dependabot stops at 10 open PRs, so a security fix can be
missing from the list entirely. Fix what can be fixed in one PR of its own, validated like any
other:

- A patched version inside the range the parent already declares: `pnpm update <pkg> …`
  (pnpm 12 updates transitive dependencies by name; `--depth` takes a number, not `Infinity`).
  This reached the fix for both advisories so far (cross-spawn, minimatch); check
  `git diff pnpm-lock.yaml` touches only that package.
- A patched version that needs a newer direct dependency: bump that dependency within its major.
- Only when neither reaches it: a floor in `pnpm-workspace.yaml` `overrides`, with a comment
  naming the advisory and the path, and only if the parent's code works with that version.
- Report what is left and why: no patched release, blocked by `minimumReleaseAge` (say when it
  clears), or a major the parent does not accept.

Run the audit again once that PR has merged and the queue is empty: advisories are published
during the run (minimatch's appeared after the first audit PR merged).

**Branch for your own PRs.** Once your session branch's PR has merged, it cannot be restarted
from main (a force-push to it is refused): put the next PR on a new
`claude/<topic>-$(date +%s)$RANDOM` branch.

## Integration tests

The test harness (`tests/setup/global-setup.ts`) runs `prisma db push --accept-data-loss` into
a template database and copies it for each worker; Prisma blocks that push for AI agents.
Don't override that. Build the test DB yourself and run with `VITEST_SKIP_DB_SETUP=true`,
which makes every worker use `librariarr_test` (`tests/setup/worker-env.ts`):

```bash
service postgresql start
su postgres -c "psql -c \"CREATE ROLE librariarr LOGIN SUPERUSER PASSWORD 'librariarr'\"" # first run only
export PGPASSWORD=librariarr
psql -h localhost -U librariarr -d postgres -c "DROP DATABASE IF EXISTS librariarr_test" -c "CREATE DATABASE librariarr_test"
export DATABASE_URL=postgresql://librariarr:librariarr@localhost:5432/librariarr_test
pnpm exec prisma migrate deploy
# prisma prints "Loaded Prisma config from prisma.config.ts." on stdout: strip it from the script
pnpm exec prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script | grep -v '^Loaded Prisma config' > /tmp/drift.sql
cat /tmp/drift.sql   # should only add columns/indexes — stop if it drops anything
psql "$DATABASE_URL" -f /tmp/drift.sql
VITEST_SKIP_DB_SETUP=true pnpm exec vitest run tests/integration
```

Expected failure with this setup only: `tests/integration/system/info.test.ts` "returns system
info with version and stats" expects `latestMigration` to be `N/A (db push)`, and a database
built by `migrate deploy` has migration rows. It passes in CI; any other failure is real.

## Package notes

Checks worked out in earlier runs; repeat them when the changelog touches the same area.

- **`@types/node`** stays on the runtime's Node major (24: Dockerfile `node:24-alpine`, CI
  `node-version: 24`, `engines`): a newer major types APIs the runtime lacks, so code using
  them type-checks and fails in the container. `.github/dependabot.yml` ignores its
  semver-major updates; move the rule with the runtime.
- **Starlight / Astro styling changes** (`scopedStyleStrategy`, selector specificity):
  Starlight's component styles sit in `@layer starlight.*`, and `docs/src/styles/custom.css`
  is unlayered, so its overrides win whatever the specificity. Check that no `.astro`
  component passes `class` to a child component, and that `astro.config.mjs`'s dark-pin head
  script still matches what `ThemeProvider` reads (`localStorage` `starlight-theme`).
- **tailwind-merge** is reached only through `cn()` (`src/lib/utils.ts`). For a merge-rule
  change, grep the class strings for the combination it names, including the shadcn bases
  callers override: `CardTitle` and `DialogTitle` (`leading-none`, overridden with `text-*`
  sizes by ~40 callers) and `Label`.
- **cron-parser** sits behind `isCronSyntax` in `src/lib/jobs/schedule.ts`, which already
  refuses `H`, `?` outside the day fields, partial names and wrap-around ranges before
  cron-parser parses; `isScheduleDue` relies on `prev()` in the configured time zone.
- **sharp** (app: `src/lib/image-cache/image-cache.ts` resize + webp; `scripts/generate-favicons.mjs`
  density 384; docs: the OG card route `docs/src/pages/og/[...slug].png.ts`, svg → png). New
  validation on options these don't pass changes nothing.
- **ws** is used as a client only (`src/lib/media-server/realtime/socket.ts`, no
  `followRedirects`, default permessage-deflate); server-side fixes don't reach it.
- **@playwright/test**: the e2e image tag follows the lockfile (`scripts/playwright-version.mjs`),
  so no tag edit is needed; Browser E2E proves it.

## Gotchas

- **Lockfile conflicts:** merge main (keep both sides' bumps if `package.json` conflicts),
  take main's lockfile, then pin the PR's exact version —
  `pnpm add <pkg>@<version> --lockfile-only` (`-D` for dev deps). pnpm 12 writes that as an
  exact range, so put package.json back to the range the PR used (`^<version>`, or exact for
  the packages pinned exactly: `react`, `react-dom`, `next`, `eslint-config-next`) and run
  `pnpm install --lockfile-only`; it keeps the pinned version. Skipping the pin (plain
  `pnpm install --lockfile-only` on the merged range) resolves to the newest matching release
  instead of the PR's.
- **`docs/` is a separate pnpm project** with its own `docs/pnpm-lock.yaml` and
  `docs/pnpm-workspace.yaml`. Resolve its conflicts the same way from inside `docs/`, and
  validate with `pnpm install --frozen-lockfile && pnpm build` there.
- **Dependabot force-rebases** its branches when main moves; re-fetch before pushing. Once
  you push to a branch, it stops managing it. Fetch a PR branch by name into its own ref
  (`git fetch origin "+<ref>:refs/remotes/origin/<ref>"`): fetching `main` and the branch in
  one command leaves `FETCH_HEAD` pointing at main.
- **Titles go stale** when Dependabot rebases onto a newer version. Check the real version
  before squashing and fix the title — release-please builds the changelog from it.
- `ERR_PNPM_NO_MATURE_MATCHING_VERSION` means the release is under a day old
  (`minimumReleaseAge`). Skip it for now; don't add an exclusion.
- A red check is the PR's until proven otherwise. If it really is infrastructure (a download,
  a runner) or main's own code, fix the cause in its own PR rather than re-running until it
  passes.
