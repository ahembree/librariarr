---
name: seerr-api
description: Seerr (Overseerr/Jellyseerr) — where to fetch the REST API spec and how Librariarr's Seerr integration works (request walks, the Seerr data map, request stats, links). Use when adding, debugging or extending a Seerr API call or anything that reads Seerr requests.
---

# Seerr

## API reference

Spec (YAML): `https://raw.githubusercontent.com/seerr-team/seerr/refs/heads/main/seerr-api.yml`

Seerr merges Overseerr and Jellyseerr; the API surface has Overseerr's shape. Auth (`components.securitySchemes`): `apiKey` — `X-Api-Key: <apiKey>` header — or `cookieAuth` via `/auth/plex` / `/auth/local`. Query with `yq` (mikefarah v4) or pipe `yq -o json` into `jq`:

```bash
U=https://raw.githubusercontent.com/seerr-team/seerr/refs/heads/main/seerr-api.yml
curl -sL $U | yq '.paths | keys'
curl -sL $U | yq '.paths."/request"'
curl -sL $U | yq '.components.schemas.MediaRequest'
curl -sL $U | yq -o json | jq '[.paths | to_entries[] | select(.value | .. | .tags? // [] | index("request")) | .key]'
curl -sL $U | yq '.components.securitySchemes'
```

The client is built on `createIntegrationHttp` and its routes on `instance-routes.ts` — see the `arr-api` skill.

## Librariarr's Seerr integration

- `src/lib/seerr/` — Seerr (Overseerr/Jellyseerr). `seerr-client.ts`: axios client, `SeerrRequestStatus` (1–5), media status 1–7 (6 BLOCKLISTED, 7 DELETED), `seerrRequesterKey` (plexUsername → username → email; the one requester identity for rules, editor, stats and drill-down), `seerrMediaUsername` (plexUsername → jellyfinUsername, for watch correlation).
  - **Every walk of `GET /api/v1/request` goes through `walkSeerrRequests` (`request-walk.ts`)**: pages of `SEERR_REQUEST_PAGE_SIZE` (500) overlapping by 10 and deduped by id.
    - It **throws rather than returning a partial walk** (a request never read makes media look never requested — fails open) on a page sharing no id with the previous one, a non-advancing cursor, a malformed page or the page cap.
    - A short page ends the walk only when `pageInfo.results` agrees; the walk advances by the rows actually returned.
    - Interactive callers (dashboard card, drill-down, query, `seerr-info`) pass `failFast` (first page `NO_RETRY`; a failed walk is never cached) and walk instances in parallel; `seerr-info` also passes an `AbortSignal`.
    - `mediaType` is sent where accepted (older servers answer 400 → retried without) and re-checked client-side.
  - `seerr-data-map.ts` (`SeerrDataMapBuilder`) is the ONE fold into `SeerrDataMap`: approval = status 2, 4 or 5; dates are the most recent request/approval/decline; TV is one record per TMDB id with a `TVDB:` alias; `requesters` lists each person whose request was not declined with every account Seerr links to them (one Seerr user, or one name on two instances, is one person; two users of one instance sharing a name are two), for the requester criteria (`rule-engine` skill). Lifecycle (`fetchSeerrMetadataByType(userId, types)`, one walk per instance for every type; `fetchSeerrMetadata` is its one-type form) and query (`fetchSeerrDataForQuery`) both merge **every enabled instance**; the query fetcher throws with none enabled, `POST /api/query/actions` checks `hasEnabledSeerrInstances`, and a saved query's `seerrInstanceId` is ignored.
  - `SeerrInstance.externalUrl` (http(s) only via `externalLinkUrlSchema`) is the browser link base, falling back to `url`; API calls use `url`. Links are keyed by TMDB id: `seerr-info`'s `seerrUrl` and each drill-down request's `seerrUrl` (`/api/seerr/users/[userKey]/requests`, on the instance the request came from; null without a TMDB id) — the dialog's **Open in Seerr** button.
  - **Avatars** go through the app's own `GET /api/seerr/users/[userKey]/avatar` (`src/lib/seerr/user-avatar.ts` over `src/lib/avatars/avatar-proxy.ts`, shared with the media-server and account avatars), never loaded from a third party by the browser (`UserAvatar src`, `seerrAvatarUrl`).
    - The address is never taken from the request: it is the stats result's `avatar` for that `userKey`, resolved against `avatarInstanceId` (the instance it came from). Each stats computation, partial ones included, records these in one `seerr-avatar-sources` entry (`getSeerrAvatarSource`, an hour), so an avatar request does not recompute the stats.
    - `resolveAvatarSource`: a path, or a URL on the instance's own or External URL origin, is fetched from the instance's configured `url` and pinned to that origin (redirects too), with no API key — an internal address is expected there. Any other URL must be https, port 443, no user info, on `AVATAR_HOSTS` (plex.tv; Plex's image CDN `assets.plex.tv`, where plex.tv sends an uploaded picture; Gravatar, and Gravatar's image CDN `i0`–`i3.wp.com`, where plex.tv → Gravatar → a missing picture's default ends up), and every hop's DNS answers must be public (`publicOnlyLookup` in the connection itself, `isBlockedAddress`). Dot segments (encoded too), encoded `/` or `\`, backslashes and control characters are refused.
    - Bounded: `AVATAR_TIMEOUT_MS`, `AVATAR_MAX_BYTES`, `AVATAR_MAX_REDIRECTS`; plain `node:http(s)` with `agent: false`, never an env proxy. Only PNG/JPEG/GIF/WebP by magic bytes (`sniffRasterImage`; never SVG, so no XML parser runs), re-encoded by `toAvatarWebp`. Never reuse the image cache's pass-through fallback here.
    - Every failure is the same 404, a thrown lookup included. Cached under `USER_AVATAR_CACHE_PREFIX` through one `getOrSet` (1 h; a failure is refetched after 10 min), so an invalidation mid-fetch keeps a result out; dropped by `invalidateSeerrCaches()`. Tests: `tests/unit/avatars/avatar-proxy.test.ts`, `tests/integration/integrations/seerr-user-avatar.test.ts`.
  - `request-stats.ts` + `library-match.ts` back the dashboard card and `/api/seerr/users/[userKey]/requests` (TV matched by TVDB or TMDB and grouped by `seriesKey`; watches correlated through every canonical edition sharing a TMDB id).
    - Their watch correlation goes through one shared lookup, `completedPlaysByDedupKey` (`request-stats.ts`): raw SQL with every requested title's `dedupKey` as ONE array parameter (`= ANY($1::text[])`) and the shared completed-play predicate, returning distinct (account, dedupKey) pairs.
    - Never a Prisma `in` there: the list is as long as the library (`tests/integration/integrations/seerr-large-library.test.ts`).
    - An instance whose walk fails marks the result `partial` and it is not cached (`shouldCache`).
    - Caches: one key for the card, `seerr-user-requests:<userKey>` for the drill-down; `invalidateSeerrCaches()` on Seerr instance writes.
    - Each stats row carries `mediaUsername` (`seerrMediaUsername`), and the drill-down's `user.mediaUsername` the same: `GET /api/users/requests?username=` answers the stats rows whose `mediaUsername` equals a media-server account exactly (the user page's Requests section), and the dialog's **Open User** links to that account's page.
  - `seerr-info` reports each copy a request exists for — `mediaStatus` (standard, any non-4K request) and `mediaStatus4k` (any 4K request), as Seerr shows each request the status of its own copy — and runs its TVDB-only walk for series only.
  - The manual Execute and force-retry routes refuse (Execute also disarms) a MUSIC rule set with Seerr criteria.
