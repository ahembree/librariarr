---
name: merge-dep-prs
description: Evaluate, fix, validate and merge the open Dependabot PRs one at a time until none are left. Use when asked to work through dependency PRs, merge dependabot PRs, or get the dependencies label to zero.
---

# /merge-dep-prs

Merge every open `dependencies` PR, one at a time. Green CI is not the evaluation (route tests mock sessions and clients) — step 1 is. Re-list open PRs before each one and after the last merge; done = an empty list on a fresh read.

## Per PR

1. **Evaluate — no merge without the written result.**
   - Read the changelog for **every** version between old and new (PR bodies truncate): the release page `/releases/tag/<tag>`; big monorepo CHANGELOGs (astro, starlight) via `raw.githubusercontent.com/<owner>/<repo>/refs/heads/main/<path>`.
   - Find importers: `grep -rn "from \"<pkg>\"\|require(\"<pkg>\")" src e2e tests scripts` (+ `docs/src`). Unused → find what does use it (Radix reaches the UI only via the `radix-ui` umbrella).
   - Each behaviour change (removal, stricter parse, default, limit, deprecation): open every call site and decide (always for majors and auth/session/HTTP clients; see "Package notes").
   - Write one line per change: call site + verdict (`no change needed — …` / `changed …`), and whether the package is used. Goes in the squash `commit_message` and your report.
   - "Don't merge" is a verdict: a major the runtime doesn't run → `ignore` rule in `.github/dependabot.yml` in your own PR.
2. `PUT repos/{owner}/{repo}/pulls/{n}/update-branch` (only up-to-date branches merge). 422 "no new commits" is normal; check `git merge-base --is-ancestor origin/main <head>` before resolving anything.
3. Validate with the `packageManager` pnpm (`npm install -g pnpm@<version>`, not corepack): `pnpm install --frozen-lockfile && pnpm exec prisma generate`, `pnpm lint`, `pnpm exec tsc --noEmit`, `pnpm test:unit`, integration (below), `pnpm build`; `/docs`: `pnpm install --frozen-lockfile && pnpm build` in `docs/`. On a small machine one run with all pending bumps applied (`pnpm add <pkg>@<ver> …` on a worktree of main) may stand in; each PR still needs its evaluation and green CI.
4. Push fixes to the Dependabot branch.
5. After CI on the final head, squash-merge with `sha` = full head SHA (`git ls-remote origin <branch>`). `commit_title` version from that head's lockfile (`git show <sha>:pnpm-lock.yaml | grep -E "^  '?<pkg>@"`, only scoped names quoted) (not the PR title; if it moved, evaluate the new versions). Fix a stale PR title (release-please reads it).
6. Check the `main` CI run the merge starts; fix a failure before the next PR.

## Reading CI

- PR: wait until `Integration Tests` and `Browser E2E (compose)` exist and every check is complete. `main`: wait for `Integration Tests`.
- Not failures: `CodeQL` `neutral`; `main`'s nightly image jobs `cancelled` by a newer push (don't wait on report-only `Scan Image`); `code/snyk` "Code test limit reached" (quota; `security/snyk` is the dependency check).
- A red check is the PR's until proven otherwise. One its diff can't reach (or infrastructure): fix the cause in your own PR, merge, then `update-branch`. Never re-run until green.

## After the list is empty

`pnpm audit` (root and `docs/`); fixes in one PR of their own, validated the same way:
1. Patch within the parent's range: `pnpm update <pkg> …` (`--depth` takes a number); `git diff pnpm-lock.yaml` touches only that package.
2. Else bump the direct dependency within its major.
3. Else a `pnpm-workspace.yaml` `overrides` floor commented with advisory and path, only if the parent works with it.
4. Report the rest and why (no patch; `minimumReleaseAge` and when it clears; a rejected major).

Audit again after that PR merges. New PRs go on a new branch `claude/<topic>-$(date +%s)$RANDOM`.

## Integration tests

Prisma blocks the harness's `db push --accept-data-loss` for agents — don't override it. Build the DB and run with `VITEST_SKIP_DB_SETUP=true` (all workers use `librariarr_test`, `tests/setup/worker-env.ts`):

```bash
service postgresql start
su postgres -c "psql -c \"CREATE ROLE librariarr LOGIN SUPERUSER PASSWORD 'librariarr'\"" # first run only
export PGPASSWORD=librariarr
psql -h localhost -U librariarr -d postgres -c "DROP DATABASE IF EXISTS librariarr_test" -c "CREATE DATABASE librariarr_test"
export DATABASE_URL=postgresql://librariarr:librariarr@localhost:5432/librariarr_test
pnpm exec prisma migrate deploy
pnpm exec prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script | grep -v '^Loaded Prisma config' > /tmp/drift.sql
cat /tmp/drift.sql   # must only add columns/indexes — stop if it drops anything
psql "$DATABASE_URL" -f /tmp/drift.sql
VITEST_SKIP_DB_SETUP=true pnpm exec vitest run tests/integration
```

Only expected failure: `tests/integration/system/info.test.ts` "returns system info with version and stats" (`latestMigration` ≠ `N/A (db push)`).

## Pitfalls

- **Lockfile conflict**: merge main (keep both `package.json` bumps), take main's lockfile, `pnpm add <pkg>@<version> --lockfile-only` (`-D` dev), restore the PR's range (`^<version>`; exact for `react`, `react-dom`, `next`, `eslint-config-next`), `pnpm install --lockfile-only`.
- **`docs/` is its own pnpm project** (`docs/pnpm-lock.yaml`, `docs/pnpm-workspace.yaml`): resolve and validate inside it.
- Dependabot force-rebases (re-fetch before pushing; it stops managing a branch you push to). Fetch a PR branch alone: `git fetch origin "+<ref>:refs/remotes/origin/<ref>"`.
- `ERR_PNPM_NO_MATURE_MATCHING_VERSION` (`minimumReleaseAge`): skip for now, no exclusion.

## Package notes

- **`@types/node`** stays on the runtime's Node major (24: Dockerfile, CI, `engines`); dependabot ignores its majors — move the rule with the runtime.
- **Starlight/Astro styling**: Starlight is in `@layer starlight.*`, unlayered `docs/src/styles/custom.css` wins. Check no `.astro` component passes `class` to a child, and `astro.config.mjs`'s dark-pin script still matches `ThemeProvider` (`localStorage` `starlight-theme`).
- **tailwind-merge** only via `cn()` (`src/lib/utils.ts`): grep class strings for a changed merge rule, incl. overridden shadcn bases `CardTitle`/`DialogTitle` (`leading-none` vs `text-*`) and `Label`.
- **cron-parser** behind `isCronSyntax` (`src/lib/jobs/schedule.ts`; pre-refuses `H`, `?` outside day fields, partial names, wrap-around ranges); `isScheduleDue` uses `prev()` in the configured zone.
- **sharp**: `src/lib/image-cache/image-cache.ts`, `scripts/generate-favicons.mjs`, `docs/src/pages/og/[...slug].png.ts` — check only options these pass.
- **ws**: client only (`src/lib/media-server/realtime/socket.ts`, no `followRedirects`, default permessage-deflate).
- **@playwright/test**: e2e image tag follows the lockfile (`scripts/playwright-version.mjs`); Browser E2E proves it.
