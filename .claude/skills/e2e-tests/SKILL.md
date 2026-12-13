---
name: e2e-tests
description: The Playwright browser E2E suite in e2e/ — running it (docker or host), global setup, seeding and cache drops, dashboard stubbing, the spec list, and how it is kept out of the production image. Use when adding, changing or running e2e specs.
---

# Browser E2E (Playwright)

Real-browser tests in `e2e/*.spec.ts` (Playwright, separate from Vitest; config `playwright.config.ts`).

- **Run (recommended):** `pnpm e2e:docker` — `docker-compose.e2e.yml`: Postgres + the real production image (built from `Dockerfile`) + the official `mcr.microsoft.com/playwright` image (browsers pre-baked; it sets `E2E_BASE_URL`, so the config skips its own web server). **Host:** `pnpm build && pnpm e2e:install && pnpm e2e` (needs egress to `cdn.playwright.dev`). **CI:** `.github/workflows/e2e.yml` on PRs and `workflow_dispatch`.
- **Setup:** `e2e/global-setup.ts` runs `prisma db push --url … --accept-data-loss` (Prisma 7 has no `--skip-generate` on `db push`) and truncates the dedicated `librariarr_e2e` DB. `e2e/auth.setup.ts` (the `setup` project) runs the real first-run flow and saves `e2e/.auth/admin.json`; the `chromium-anon` project (`e2e/unauthenticated.spec.ts`) uses a cleared state. `e2e/constants.ts` holds the admin creds, `PAGES`, `NAV_LINKS` and `SETTINGS_TABS`.
- **Seeding:** `e2e/seed.ts` writes directly via `pg` (`seedUnreachableServer`, `seedGroupedLibraries`, `storeDashboardLayout`, …), idempotent and cleaned before and after so every other spec keeps an empty DB. Writing past the app leaves its in-memory caches stale, so a spec that reads a cached answer calls `dropAppCaches(page.request)` first (seeded specs do it in `beforeEach`).
- Specs that stub the dashboard's data routes open it with `openDashboardInBrowser` (`e2e/dashboard-nav.ts`) — `page.route` cannot reach the server render. A spec needing a known dashboard grid stores it with `storeDashboardLayout` (restored after each test) instead of stubbing the GET.
- Specs, one per area. Add new user-journey specs here.
  - Shell, pages and realtime: `navigation`, `sidebar`, `search-palette`, `settings`, `tools`, `logs`, `ai-chat`, `realtime-push`.
  - Library: `library`, `library-filters`, `library-refresh`, `seeded-library`, `seeded-detail-pages`, `people` (cast and crew links, the person page, namesakes, the Query builder's person picker; seeded by `seedPeople`), and `library-paging` (a stubbed library far past one page: the count from the index, page-sized requests only, the A–Z jump and the server-sorted tables).
  - Lifecycle and scrolling: `lifecycle`, `lifecycle-refresh`, and `scroll-position` (a short window: Run Query's results mounting, History's event re-read, Back to top, and Matches' table/cards switch keep or move the page as asked).
  - Dashboard: `dashboard`, `dashboard-server-render`, `dashboard-refresh`, `dashboard-custom-cards`, `dashboard-insights`, `dashboard-layout-editor`, `dashboard-seerr-requests` (the Seerr Requests card and user dialog, Seerr routes stubbed).
  - Mobile: `mobile`, and `mobile-layout` (every page at 375px and 320px).
  - Sign-in and security: `onboarding`, `logout`, `login-restore`, `reauth-popup`, `unauthenticated`, `api-keys`, `security-headers`.
  - `realtime-push.spec` is the only check that runs the job worker, the realtime manager and the routes as the separate module copies a production build gives them.
  - `security-headers.spec` is the only one that shows which `next.config.ts` header entry wins for a path.
- **Excluded from the production image:** `@playwright/test` is a devDependency; `.dockerignore` excludes `e2e/`, `playwright.config.ts` and reports; `tsconfig`/`eslint` exclude `e2e/`. The compose Playwright image tag `${PLAYWRIGHT_VERSION}` is derived from the `@playwright/test` version in `pnpm-lock.yaml` by `scripts/playwright-version.mjs` (set by `pnpm e2e:docker`/`e2e:docker:down` and `e2e.yml`); a bare `docker compose -f docker-compose.e2e.yml …` refuses to start without it.
