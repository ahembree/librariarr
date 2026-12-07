# CLAUDE.md

Rules and where things live. Subsystem detail is in the project skills (`.claude/skills/`); reasoning and incident history are in code comments and git history (`git log -S '<symbol>'`).

## Project Overview

Librariarr is a media library management webapp for Plex, Jellyfin and Emby: Plex OAuth (or local password / SSO) sign-in, media metadata sync, filterable library browsing, and a lifecycle rule engine for automated media management (including deletion through Sonarr/Radarr/Lidarr). **It is a single-user (single-admin) application** — see "Single-user model".

## Commands

```bash
# Development (Docker-based, preferred)
pnpm docker:dev          # Start dev environment (foreground)
pnpm docker:dev:detach   # Start dev environment (background)
pnpm docker:dev:down     # Stop dev environment
pnpm docker:dev:rebuild  # Rebuild containers from scratch
pnpm docker:dev:clean    # Stop containers and delete DB volume
pnpm docker:dev:logs     # Tail dev container logs

# Database
pnpm docker:dev:db:push    # Push schema changes (no migration files)
pnpm docker:dev:db:migrate # Run Prisma migrations
pnpm docker:dev:db:studio  # Open Prisma Studio
pnpm docker:dev:db:reset   # Reset DB completely

# Build and lint
pnpm build                 # Next.js production build (also type-checks tests/)
pnpm lint                  # ESLint
pnpm exec prisma generate  # Regenerate Prisma client without a DB

# Tests (integration tests need the Docker DB: pnpm docker:dev:detach)
pnpm test                  # Full suite
pnpm test:watch            # Watch mode
pnpm test:unit             # Unit tests only (no DB)
pnpm test:integration      # Integration tests only
pnpm test:coverage         # With coverage report
pnpm exec vitest run tests/path/to/file.test.ts
```

### Testing

Vitest 5 against real PostgreSQL: one database per worker (`librariarr_test_<VITEST_POOL_ID>`, copied from `librariarr_test`; `tests/setup/worker-env.ts`). Integration-test boilerplate: `api-test` skill.

- `tests/setup/` (test DB, session mock, factories in `test-helpers.ts`; `createTestApiKey` returns `{ key, row }`), `tests/unit/`, `tests/unit/hooks/` (`// @vitest-environment happy-dom` + `renderHook`/`act`; everything else runs in `node`), `tests/integration/` (route handlers on the real DB).
- Integration tests mock `@/lib/db` and `@/lib/logger`, and external services with `vi.mock()`; route imports come after every `vi.mock()`. Constructor mocks use `function()`, not arrows; `vi.hoisted()` for variables used in `vi.mock()` factories. `vi.mock`/`vi.unmock`/`vi.hoisted` only at module top level (`vi.doMock` inside a test). Call history is cleared before every test; implementations are kept.
- `setMockSession()` / `clearMockSession()` (`tests/setup/mock-session.ts`) mirror the real session module, API-key branch included. `callRoute(GET, opts)` / `callRouteWithParams(POST, { id }, opts)`; `expectJson<T>(response, status)`.
- `cleanDatabase()` truncates every `public` table but `_prisma_migrations` and drops `media-list:` caches; a test that writes rows directly and then lists again calls `invalidateMediaCaches()`.
- `pnpm build` type-checks tests: a test that fails `tsc` breaks the build.
- Projects `unit` then `integration` (`pool: "forks"`, files in parallel, integration ≤ 6 workers; serial on `librariarr_test` under `VITEST_SKIP_DB_SETUP`): **a test never shares a fixed path, port or database name with another file**. Timeouts: test 15 s, hook 30 s.
- `worker-env.ts` points `BACKUP_DIR`, `IMAGE_CACHE_DIR`, `LOG_ARCHIVE_DIR` at a per-worker dir under `TEST_RUNTIME_DIR` (`tests/unit/setup/runtime-dirs.test.ts`); a new env-overridable `/config` path goes in both. A test needing its own directory sets the variable before the module loads.
- **Coverage requirement** (`src/lib/**/*.ts`, `src/app/api/**/*.ts`): every new or modified file has tests — a new route handler an integration test, a new `src/lib` module a unit test. A covered lib does not make its route covered.

### Browser E2E (Playwright)

`e2e/*.spec.ts`: `pnpm e2e:docker`, or `pnpm build && pnpm e2e:install && pnpm e2e`; CI `.github/workflows/e2e.yml`. Everything else: **`e2e-tests`** skill.

## Architecture

**Stack:** Next.js 16 (App Router) · React 19 · TypeScript · PostgreSQL 18 · Prisma 7 · Tailwind CSS v4 · shadcn/ui · Docker

- `src/app/(authenticated)/` — protected pages (`layout.tsx` validates the session): Dashboard, Settings, Library, Query, Lifecycle, Tools, System Logs. `src/app/login/`, `src/app/onboarding/` — public; sign-in responses carry `hasServers` (`src/lib/api/has-servers.ts`) to pick `/` or `/onboarding`.
- `src/app/api/` — routes, all session-guarded except auth; `src/app/api/v1/` — public API (API key only).
- `src/lib/` — server and shared logic; `src/components/` — UI (`src/components/ui/` is shadcn/ui, never edited directly); `src/hooks/`.

### Subsystem skills

**Load the matching skill before changing code in its area.**

| Area | Skill |
|------|-------|
| Plex / Jellyfin / Emby API specs, media-server clients, container guard, artwork cache | `media-server-api` |
| Sonarr / Radarr / Lidarr API specs, Arr clients, integration HTTP layer and instance routes, TRaSH Guide Sync | `arr-api` |
| Seerr API spec and integration | `seerr-api` |
| Watch history, play-state reconciliation, Tracearr import and API | `watch-history` |
| Full / incremental / requested syncs, SyncJob rows, Graphile Worker jobs and scheduling | `sync-engine` |
| Event bus, SSE, `useRealtime`, fallback polls, media-server WebSockets | `realtime-events` |
| Settings page, detail pages, list loading and caching, shell settings, shared components and hooks | `frontend` |
| Dashboard server render, zones, stats, custom cards | `dashboard` |
| Sessions, step-up / reauth, SSO, rate limiting, security headers | `auth-security` |
| Public API (`/api/v1`), API keys, OpenAPI document | `public-api` |
| Listing routes: pagination detail, SQL aggregates, server presence, listing cache, filter internals | `library-listings` |
| Condition/rule engine, Query criterion columns | `rule-engine` |
| Lifecycle detection, scheduling, deletion ceiling, execution, Plex collections | `lifecycle` |
| Backup & restore | `backup-restore` |
| AI Analysis | `ai-analysis` |
| Playwright e2e suite | `e2e-tests` |
| Docs site, which doc page covers what | `doc-feature` |
| Scaffolding: routes, tests, schemas, migrations, features | `api-route`, `api-test`, `zod-schema`, `prisma-migration`, `scaffold-feature` |
| Running the app, screenshots | `run-librariarr` |

**Keep skills current**: a change to behaviour, a default, a file path or an invariant a skill describes updates that skill in the same change.

### Core libraries

- `src/lib/db.ts` — Prisma singleton: import `@/lib/db`, NOT `@/lib/prisma`.
- `src/lib/validation.ts` (Zod schemas, `validateRequest`), `src/lib/auth/with-session.ts`, `src/lib/api/sanitize.ts` — see below.
- `src/lib/api/json-response.ts` — `jsonResponse(request, body, init?)` for any route that can return more than a few KB; serialises big lists in slices (`stringifyYielding`, `mapInSlices`). Next.js compresses responses itself: **never set `Content-Encoding` in a route**.
- `src/lib/progress/stream.ts` — `progressStreamResponse(run, { request })`, the NDJSON progress protocol (uncompressed, aborted by the request signal, a `heartbeat` line after 15 s idle; readers ignore unknown types). A new streaming route passes `request`.
- `src/lib/cache/` — `appCache`, `invalidateMediaCaches()`. `src/lib/integrations/http.ts` — `createIntegrationHttp`.
- `src/lib/url-normalize.ts` — `stripTrailingSlashes(url)`, the one trailing-slash rule. `src/lib/concurrency.ts` — `mapWithConcurrency` (fails fast), `settleWithConcurrency` (never stops).
- `src/lib/logger.ts` — `logger`, `apiLogger`, `dbLogger` (console + `LogEntry`; debug needs `LOG_DEBUG=true`); every message is one bounded line (`logLine`). Sign-in failures and security changes go through `src/lib/auth/audit.ts`. `GET /api/system/logs?count=false` skips the total (`COUNT_EVERY_TICKS`); `/api/system/logs/sources` is a recursive-CTE loose index scan.
- `src/lib/theme/accent-colors.ts` — accent presets. `src/lib/format.ts`, `src/lib/media/{display-title,quality-chips,hover-data,stream-decision}.ts` — the one place for dates, titles, quality chips, hover data, transcode decisions (`frontend` skill).

## Critical Conventions

### Single-user model

Exactly one admin: `AppSettings.userId @unique`; `src/app/api/auth/setup/route.ts` and `src/app/api/auth/plex/token/route.ts` reject a second user; `check-setup` uses `findFirst()`. `userId` FKs are ordinary relations. **Never** add per-user cache keys, multi-tenant invalidation, "no cross-tenant leak" tests or "tenant isolation" comments.

### Route Session Guard

Every signed-in route handler is wrapped in `withSession` (`src/lib/auth/with-session.ts`), which answers 401 `{ error: "Unauthorized" }` itself and hands the handler a `LoggedInSession` whose `userId` is a string:

```typescript
import { withSession } from "@/lib/auth/with-session";

export const GET = withSession(async (session, request: NextRequest) => {
  const items = await prisma.ruleSet.findMany({ where: { userId: session.userId } });
  return NextResponse.json({ items });
});

// Dynamic segments: the route context follows the request (params is a Promise in Next.js 16).
export const DELETE = withSession(async (session, request: NextRequest, { params }: { params: Promise<{ id: string }> }) => { … });
```

- It reads `getSession()`, so revocation, the settings bundle's `withSharedSession` and `withApiKey`'s principal apply.
- Declare only the parameters the handler reads (the settings bundle calls `(session)` handlers with no arguments).
- No inline `getSession()` + `isLoggedIn` check in a new route — only in sign-in flows and where something must run first (rate limit in `ai/chat`, `settings/ai/test`; SSO same-origin check; the bundle's path validation).

### API Request Validation

```typescript
import { validateRequest, someSchema } from "@/lib/validation";
const { data, error } = await validateRequest(request, someSchema);
if (error) return error;
```

- Every mutation route validates this way. All Zod schemas live in `src/lib/validation.ts` (never inline), imported from `zod/v4`.
- 400 `{ error: "Validation failed", details }`; malformed JSON → 400 `{ error: "Invalid JSON in request body" }`. `validateOptionalRequest` for an optional body.

### API Response Security

- Server/integration records go out through `sanitize()`, which masks `accessToken`, `apiKey`, `plexToken`, `passwordHash`, `backupEncryptionPassword`, `oidcClientSecret`, `aiApiKey`. Error text goes through `sanitizeErrorDetail()`.
- **A settings route returns only the fields its tab reads, never a whole `AppSettings` row**: always `select` on `appSettings` reads that reach a response (`tests/integration/settings/settings.test.ts`).
- Stored keys never go to the browser: edit flows test through POST `/api/integrations/{type}/{id}/test-connection`; the `[id]` PUT tests, and the forms require a passing test, only when URL (trailing slashes aside) or key changes (`changesConnection`); Arr/Seerr forms send `externalUrl` only when it changed; errors show the first `details` entry (`integrationSaveError`).
- Media queries verify ownership: `findFirst` with `library: { mediaServer: { userId: session.userId } }`, never a bare `findUnique({ where: { id } })`.

### Authentication and step-up (detail in the `auth-security` skill)

- The session cookie carries identity only; the Plex token is read from the `User` row (`getStoredPlexToken`). `getSession()` enforces revocation. **Every login path uses `rotateSession()`**, never `getSession()`. Under an API key the cookie is never read.
- **Actions that add a lasting way in, or expose a credential, need a recent sign-in** (`hasRecentLogin` / `reauthRequired`; full list in the skill). **Keep the list closed**: a new route that adds a sign-in method or long-lived credential, or returns or forwards a stored Plex token, must call it; a route relaying a media server's responses must restrict what it asks for.
- **Every client call to a recent-login-guarded route goes through `fetchWithReauth`** (`src/lib/auth/reauth-client.ts`; `tests/unit/auth/reauth-callers.test.ts`).
- Credential-verifying routes are charged only on failure (`peekAuthRateLimit` + `reserveAuthAttempt`) and answer 429 with `Retry-After`. `src/proxy.ts` CSRF-checks every non-GET/HEAD/OPTIONS `/api/*` request.

### Public API (detail in the `public-api` skill)

- `/api/v1` accepts only API keys; keys work nowhere else. Each file is `withApiKey(scope, handler)` over the internal handler; GET needs a read scope, other methods a write scope.
- **Every new v1 route needs** an `API_OPERATIONS` entry (`src/lib/api-keys/openapi.ts`), rows in `tests/integration/api-v1/routes.test.ts` and `docs/src/content/docs/docs/advanced/api.mdx`, and an update to `tests/unit/api-keys/v1-routes.test.ts`. Never wrap a handler that reads the stored Plex token, writes the session, streams, manages credentials, or runs heavy work inline.
- Every write input is bounded with `.max()`; a value placed in a media-server or Arr URL path is one encoded segment. A key can never delete in bulk (`src/lib/api-keys/limits.ts`).

### API Pagination (detail in the `library-listings` skill)

- `parseListPagination` (`src/lib/api/pagination.ts`): `page`, `limit` (`0` = all, kept for the public API), `offset`, `sortBy`, `sortOrder`; `index=1` adds the listing index (`src/lib/media/list-index.ts`).
- **Library pages never load a whole list**: `useLibraryList` reads a page at a time; counts, sums, the A–Z jump and sorting come from the server (`frontend` skill).
- **Every pageable list route orders by a total order** — append `{ id: "asc" }` after the user's sort.
- Fetch `limit + 1` for `hasMore`; response `{ items, pagination: { page, limit, hasMore } }`. List payloads exclude `summary` (`MediaListItem`).

### Multi-Server Dedup

`resolveServerFilter(userId, serverId, libraryType)` (`src/lib/dedup/server-filter.ts`) is the **required first step** of every media query route; when `isSingleServer` is false add `where.dedupCanonical = true` (the preferred copy per `dedupKey`, `src/lib/dedup/recompute-canonical.ts`). Detail: `library-listings` skill.

### Series identity

A show is keyed on **`MediaItem.seriesKey`** — never `parentTitle` (same-titled shows merge) or `grandparentRatingKey` (per server).

- `src/lib/media/series-key.ts`: `computeSeriesKey` → `tvdb:<id>`, else `tmdb:<id>`, else `title:<lower(trim(parentTitle))>`, from the series-level ids every episode stores (the sync resolves them via `grandparentRatingKey`); `resolveSeriesKey(row)` prefers the stored column; `seriesKeySqlExpression()` is the SQL twin. Keep the three in lockstep (`tests/integration/media/series-key-backfill.test.ts`).
- Written by both syncs (`buildRowParams` in `sync-server.ts`; NULL on non-SERIES rows); legacy rows backfilled by `backfillSeriesKeys` in `runBackfillIfNeeded`.
- **Anything that groups, counts or ranks shows keys on `seriesKey`**: listings and series detail routes (legacy `parentTitle` fallback; responses return `seriesKey`), search, the query engine and its actions, both rule engines (per library, `libraryId::seriesKey`), stats, `lifecycle/exception-guard.ts`, the Exceptions page.

### Artist identity

No artist-identity column: tracks carry the artist as `parentTitle` and its MusicBrainz id as `MUSICBRAINZ`. Compare titles with `normalizeArtistTitle` (`src/lib/media/artist-key.ts`); grouping: `lifecycle` skill.

### Naming series and episodes

An episode's `title` is its own name; the show is `parentTitle`. Name TV items only through `src/lib/media/display-title.ts` (`seriesTitleOf`, `formatEpisodeTitle`, `formatMediaItemTitle`, `formatEpisodeCode`), sessions through `formatSessionMediaTitle` (`grandparentTitle`, never `parentTitle`), lifecycle actions through `actionTargetTitle`. Rules: `frontend` skill.

### Play state and watch history (detail in the `watch-history` skill)

- **`MediaItem.playCount` and `lastPlayedAt` only move forward**: `GREATEST`/`Math.max`, never `= EXCLUDED`.
- **"Counts as a play" has one definition**, `src/lib/media/watch-completion.ts` (`completedPlaySql` / `COMPLETED_PLAY_FILTER`); every consumer of play counts, `watchedByUser` or Seerr watch correlation uses it, and a new one decides explicitly.
- A path that destroys watch history in bulk withdraws the server's watch-history evidence (`src/lib/media/watch-evidence.ts`); every withdrawal needs a writer that can restore it.

### Events and polling (detail in the `realtime-events` skill)

- **Events carry no figures** — only `meta.serverId` or a scope; the receiver refetches.
- **Every `AppEventType` has a `useRealtime` subscriber** or a `SERVER_ONLY` entry with a reason (`tests/unit/events/event-subscriber-coverage.test.ts`).
- Polls are fallbacks through `useFallbackPoll`; never delete one. **Do not remove `AuthenticatedShell`'s `useRealtime` call.**

### Integrations (detail in `arr-api`, `seerr-api`, `watch-history`, `media-server-api`)

- **Every integration client gets its axios instance from `createIntegrationHttp`.** **Every axios instance carrying a stored credential uses `confineCredentials(baseURL)`** (`src/lib/http-credentials.ts`) — Arr/Seerr/Tracearr, both media-server clients, the AI provider. `NO_RETRY` for interactive tests and probes; media-server clients use `instrumentMediaServerClient`.
- Integration routes are one-line builders over `src/lib/integrations/instance-routes.ts`.
- Bound every call to a possibly-dead instance (`withTimeout`, `UnreachableInstances`); a write's timeout is never a host-level failure.

### Lifecycle safety (detail in the `lifecycle` and `rule-engine` skills)

- A rule set whose criteria need an external source that cannot answer is **skipped, never evaluated as empty**: `src/lib/lifecycle/evaluability.ts` is the single policy point, and every call site passes the Arr instance and servers it evaluates against.
- A per-episode/per-track criterion may never make a whole show or artist an action's target. `groupScopeViolation(type, seriesScope, rules, action)` (`src/lib/conditions/group-scope.ts`) is the one predicate, checked by saves, detection, every execution path (`actionHoldOf`/`actionHoldFor`), the editor and Query actions (`queryActionScopeViolation`). **A new condition field or action type must be classified in `tests/unit/conditions/group-scope.test.ts`.** Cross-system criteria at series/artist scope must hold for every member (`isEveryMemberField`).
- An action never runs on matches computed from rules other than its rule set's current ones: a save that changes what it matches holds its actions (`actionsHeldSince`), and every step under way re-checks `ruleSetVersion` (`src/lib/lifecycle/rule-set-matching.ts`) before it writes or acts.
- An exception protects every copy of an item (same `dedupKey`); a whole-record delete is cancelled when any item of its group is excepted.
- Lifecycle and query engines share both evaluation phases — fix operator/NULL semantics once, in the shared functions. A shared evaluator returning `null` matches nothing without applying `negate`.
- Never sync a Plex collection per rule set — membership is the union of every contributing rule set.

### Cross-bundle singletons

In production the job worker and realtime manager (from `instrumentation.ts`) and the route handlers load separate module copies. **State both sides read or write (bus, registry, cache, lock) is pinned to `globalThis` unconditionally** (`globalForX.x ??= new X()`), never with the dev-only `if (process.env.NODE_ENV !== "production")` idiom. State one side alone touches needs no pin.

- Enforced by `tests/unit/events/cross-bundle-state.test.ts` (pinned or `ALLOWED` with a reason), `no-dev-only-global-pin.test.ts` (only `src/lib/db.ts` exempt) and `process-singletons.test.ts` (add new registries there); `e2e/realtime-push.spec.ts` runs the real build.
- The pinned media-server circuit breaker (`health-cache.ts`) is why `testConnection` sends `BYPASS_BREAKER` + `NO_RETRY` and `fetchImage` sends `NO_BREAKER_MARK`.

### In-Memory Cache

`appCache` (`src/lib/cache/memory-cache.ts`): in-process, **pinned to `globalThis`**, default TTL 60 s, bounded (`maxEntries`).

- `get`, `set(key, data, ttlMs?)`, `getOrSet(key, compute, ttlMs?, { shouldCache? })` (single-flight; an invalidation mid-compute keeps the result out), `invalidate`, `invalidatePrefix`, `clear`. Keep a bad result out with `shouldCache` — never cache-then-`invalidate`.
- Listing responses and grouped rows are cached under `media-list:` (`withListResponseCache`, `memoListRows`; `library-listings` skill).
- **Always call `invalidateMediaCaches()`** (`src/lib/cache/invalidate.ts`) after any mutation that changes media items, server membership, dedup canonical selection, or title/artwork preference (sync, purge, server CRUD, `PUT /api/servers/[id]/libraries`, dedup/title-preference settings). It drops every media-derived prefix: `server-filter:`, `stats:`, `group-summary:`, `cross-tab:`, `custom-stats:`, `timeline:`, `distinct-values` (incl. `distinct-values:genres`), `watch-history-filters:`, `recently-added:`, `image-meta:`, `query-action-live:`, `query-distinct-values`, `media-list:` (`tests/unit/cache/invalidate.test.ts`). Never hand-roll partial invalidation. Rule set create/rename/delete calls `invalidateRuleSetNameCaches()`.

### Filter Utilities (detail in the `library-listings` skill)

- `applyCommonFilters(where, params, genreSpellings?, resolutionSpellings?, opts?)` (`src/lib/filters/build-where.ts`); pass `loadGenreSpellings` / `loadResolutionSpellings`. `applyStartsWithFilter` handles `#` and A–Z.
- **Every user-supplied value in a LIKE-shaped comparison goes through `escapeLike`** (`src/lib/filters/escape-like.ts`), at the site of use, never in a parser.

### Prisma and Database

- `import { prisma } from "@/lib/db"`; client in `src/generated/prisma` (types `@/generated/prisma/client`). `fileSize` is `BigInt`: a string in responses, converted back on the frontend.
- Production runs `prisma migrate deploy` then `prisma db push`: schema changes need a migration file (`prisma-migration` skill).
- **A new model goes in `BACKUP_TABLE_ORDER` or `BACKUP_EXCLUDED_TABLES`** (`src/lib/backup/backup-service.ts`; `tests/unit/backup/table-order.test.ts`).
- **Mind JIT on new raw aggregates**: past `jit_above_cost` (100,000) a statement pays ~600 ms compiling (`EXPLAIN ANALYZE` shows `JIT:`). Prefer a join or a batched `id = ANY($1)` over correlated per-row subqueries.
- **A list as long as a library never goes into one `in` list** (32,767 bind parameters; Prisma 7 refuses with P2029 when a `findMany` has `orderBy`/`take`/`skip`, for `count`/`groupBy`/`aggregate`, or for two long lists in one query). Send one array parameter (`= ANY($1::text[])`) or slice with `inChunks`/`findInChunks` (`src/lib/conditions/in-chunks.ts`, `IN_CHUNK_SIZE` 10,000), in one transaction when all-or-nothing (`tests/integration/lifecycle/large-id-lists.test.ts`).
- **Indexes earn their place with an `EXPLAIN ANALYZE`** recorded in the migration (`0030_query_indexes`). Its expression index (`MediaItem(type, LOWER(TRIM("parentTitle")))`) and trigram GIN indexes exist only in migration SQL, so `db push`-built databases (dev, test, e2e) lack them and their plans are not production's.

### Styling

- Tailwind v4, **OKLCH** colours (not HSL) in `src/app/globals.css`; dark mode hardcoded (`className="dark"`); shadcn/ui "new-york". Fonts Sora (`font-display`), Plus Jakarta Sans (`font-sans`), JetBrains Mono (`font-mono`), self-hosted from `@fontsource-variable/*` (imported in `layout.tsx`, families in `globals.css` `@theme`) — never `next/font/google`.
- Page `<h1>`: `text-2xl sm:text-3xl font-bold font-display tracking-tight` (`PageHeader`); `<h2>`: `text-xl font-bold font-display`; small uppercase labels `.eyebrow`; button labels Title Case.
- Accents override `--primary`, `--primary-foreground`, `--ring`, `--sidebar-primary`; preset names persist in `AppSettings.accentColor` — never rename them.
- **Colour comes from tokens, never raw palette classes** (`text-green-500`…). Status: `green`/`amber`/`red`/`sky` with `-dim` fills (chip `border-<hue>/25 bg-<hue>-dim text-<hue>`; neutral `bg-muted/40 text-muted-foreground`). Identity never takes a status hue: `excluded`, `INTEGRATION_APP_STYLES` (`src/lib/theme/integration-colors.ts`), `MEDIA_TYPE_BADGE_COLORS` (`media-movie` = `sky`, `media-music` = `green`, `media-series` purple), `SERVER_TYPE_STYLES` (Plex orange everywhere); pinned by `tests/unit/theme/integration-colors.test.ts` and `media-type-colors.test.ts`. Charts use only `--chart-1`…`--chart-15` and `--chart-other` (`src/components/dashboard/chart-palette.ts`), axes `var(--muted-foreground)`, grids `var(--border)`, heatmaps `color-mix()`.
- No coloured left-border accents or decorative gradients (beyond the atmosphere, auth backdrop, sidebar wash and artwork scrims).
- **Mobile / PWA** (`src/app/manifest.ts`, theme colour `#0c0d10`, `viewport-fit=cover`): below `md` a glass header opens the drawer; safe-area utilities `.pt-safe`, `.pb-safe`, `.px-safe` (app frame, full-screen panel), `.pl-safe` (drawer). Size in `dvh`, never `vh` (`tests/unit/app/viewport-units.test.ts` refuses `h-screen`, `min-h-screen` and `h-`/`min-h-`/`max-h-[…vh]`). Every page fits 320px: toolbars `flex-wrap`, card headers with actions stack below `sm`, tab strips scroll in their own `max-w-full overflow-x-auto` box (style guide "Phone Widths").
- **Style guide:** `docs/src/content/docs/docs/development/style-guide.mdx` — consult for UI changes.

### Data Patterns

- Episodes are `MediaItem` rows (`parentTitle`, `seasonNumber`, `episodeNumber`). `LibraryType`: `MOVIE`, `SERIES`, `MUSIC`.
- External IDs live in `MediaItemExternalId`: movies TMDB → Radarr, series TVDB → Sonarr, music artist MusicBrainz id → Lidarr.
- Dynamic range normalizes to "Dolby Vision", "HDR10+", "HDR10", "HLG", "SDR"; audio profile to "Dolby Atmos", "Dolby TrueHD", "DTS-HD MA", "DTS:X", etc.
- Wildcards match through `wildcardToRegex` (`src/lib/conditions/wildcard.ts`) — never compile a rule value or any user- or model-supplied text into a `RegExp`.
- Calendar-day fields (`originallyAvailableAt`, `arrReleaseDate`, `arrInCinemasDate`, `arrFirstAired`, `lastEpisodeAiredAt`) are UTC midnight, `dateOnly: true` (`DATE_ONLY_FIELDS`, `fields.ts`), shown with `formatDateOnly` (instants: `formatDate`). A new one must set the flag.

### Notifications

- `src/lib/discord/client.ts` — webhooks for lifecycle events, maintenance changes and API key create/delete (`discordNotifyApiKeys`). One retry on a 429 asking ≤ 5 s; a failure logs WARN without the webhook URL and never blocks lifecycle processing.
- Text the app did not write goes through `escapeDiscordMarkdown` (`buildTruncatedList` escapes its own items); a failed action's title and reason are cut separately.

### Next.js Config

- `output: "standalone"`; alias `@/*` → `./src/*`; `optimizePackageImports: ["radix-ui"]` (compare two builds before changing). **The React Compiler stays off** until relative-time UI (`StatusStrip`, `LifecyclePipeline`) has a ticking `now`.
- Security headers: `next.config.ts` `headers()`; page CSP (nonce) and opt-in HSTS (`HSTS_MAX_AGE`) from `src/proxy.ts` (`auth-security` skill).
- **Dependency floors** in `pnpm-workspace.yaml` `overrides`: `sharp` ≥ 0.35.4, `js-yaml` ≥ 4.3.2; after changing them delete `node_modules/.pnpm-workspace-state-v1.json`.
- Runtime image: Prisma CLI at the lockfile's exact version (`/prisma-version`), trimmed to what `migrate deploy` / `db push` load; `runner` is plain Node 24 (same tag as `base`) without npm, corepack or yarn — nothing needing a package manager belongs at runtime.

### Documentation Maintenance

Behaviour changes **update `docs/src/content/docs/docs/` in the same PR** (`doc-feature` skill maps pages): defaults, env vars, config → `getting-started/configuration.mdx` and `installation.mdx`; rule engine → `features/lifecycle-rules.mdx` (fields, operators, actions, units match the code). Architecture, convention or path changes update this file or the skill.

### CI/CD

- `ci.yml` — lint, test, build, Docker build (amd64 = required `Docker Build` check, plus arm64); fails when `prisma migrate diff` finds schema changes no migration makes.
- `release-please.yml` (release → `latest` + semver), `docker-nightly.yml` (`nightly`, `nightly-<sha>`, never `latest`/semver; Trivy scan), `docker-publish.yml` (manual), all via `docker-image.yml` (amd64 + arm64 on native runners, never emulated; multi-arch with provenance and SBOM). `e2e.yml` — Playwright on PRs.
- `docs-deploy.yml` — **Build Docs** on every PR. **A change touching `docs/` (or a source the docs build reads) runs `pnpm docs:build` and passes before committing**; `.claude/hooks/docs-build-before-commit.sh` blocks a failing commit.
- **Every action is pinned to a full commit SHA** with a version comment (`uses: actions/checkout@<sha> # v7.0.1`; `tests/unit/setup/ci-actions-pinned.test.ts`).

### Git Conventions

- Husky pre-commit runs `pnpm exec eslint --quiet`; commit-msg enforces [Conventional Commits](https://www.conventionalcommits.org/) via commitlint (`@commitlint/config-conventional`).
- Format: `type(scope): description` — e.g. `feat: add stream manager`, `fix(auth): handle expired tokens`.
- **Every PR title MUST be a Conventional Commit from the moment the PR is opened**, whoever creates it: `type(scope): description` or `type: description`, `type` one of `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style`, `test`; description starts lowercase, no trailing period. Good: `fix(auth): confirm identity in place instead of requiring sign-out`. Bad: `Add in-place re-authentication for sensitive actions`. Model it on the branch's own commit subjects. When updating a PR, check its title too.
- Squash-merging makes the PR title the commit subject on `main`, which release-please reads for the version bump and changelog — a non-conventional title drops the PR from the release. `pr-title-lint.yml` enforces it.
