import { API_SCOPE_INFO, API_SCOPES, type ApiScope } from "./scopes";
import { API_DESTRUCTIVE_PER_HOUR, API_DESTRUCTIVE_PER_REQUEST, FULL_LISTING_REQUEST_COST, MAX_SEARCH_QUERY_LENGTH } from "./limits";

// The list routes' limits (`src/lib/api/pagination.ts`), repeated rather than
// imported: this module is read by the docs build and must stay free of path
// aliases. `tests/unit/api-keys/openapi.test.ts` pins them to the source.
export const DOCUMENTED_LIST_LIMIT = { default: 50, flat: 100, grouped: 200 } as const;

const PER_REQUEST = API_DESTRUCTIVE_PER_REQUEST;
const PER_HOUR = API_DESTRUCTIVE_PER_HOUR;
const BUDGET_429 = `Every API key together has deleted or unprotected ${PER_HOUR} items in the last hour; wait \`Retry-After\` seconds`;

/**
 * The OpenAPI 3.1 description of `/api/v1`, built from one operation table.
 *
 * The table is the documentation twin of the route files: every entry names
 * the same method, path and scope the file's `withApiKey` wrapper does, and
 * `tests/unit/api-keys/openapi.test.ts` asserts the two agree over every file
 * on disk — an endpoint added, removed or re-scoped without this table is a
 * failing test, not a stale spec. Descriptions are kept short; the docs page
 * (`docs/…/advanced/api.mdx`) is the prose.
 *
 * Client-safe: no Node imports.
 */

type Method = "get" | "post" | "put" | "delete";

interface Param {
  name: string;
  description: string;
  schema?: Record<string, unknown>;
  required?: boolean;
}

interface Operation {
  method: Method;
  path: string;
  /** `null` = any valid key (introspection). */
  scope: ApiScope | null;
  summary: string;
  description?: string;
  tag: string;
  query?: Param[];
  body?: { description: string; schema: Record<string, unknown>; required?: boolean };
  responses?: Record<string, string>;
  /** The response is not JSON. */
  binary?: string;
}

/** `page`/`limit`/`offset`/sorting, for a listing whose `limit` is capped at `maxLimit`. */
function listPaging(maxLimit: number): Param[] {
  return [
    { name: "page", description: "1-based page number.", schema: { type: "integer", minimum: 1, default: 1 } },
    {
      name: "limit",
      description:
        `Rows per page, at most ${maxLimit} (a larger value is capped). 0 = everything, which counts as ` +
        `${FULL_LISTING_REQUEST_COST} requests against the key's budget.`,
      schema: { type: "integer", minimum: 0, maximum: maxLimit, default: DOCUMENTED_LIST_LIMIT.default },
    },
    { name: "offset", description: "Skip this many rows; overrides `page`.", schema: { type: "integer", minimum: 0 } },
    { name: "sortBy", description: "Field to sort by." },
    { name: "sortOrder", description: "Sort direction.", schema: { type: "string", enum: ["asc", "desc"] } },
  ];
}

const LIST_PAGING = listPaging(DOCUMENTED_LIST_LIMIT.flat);
const GROUPED_PAGING = listPaging(DOCUMENTED_LIST_LIMIT.grouped);

// Read by every library listing (`wantsListIndex`, src/lib/media/list-index.ts).
const LIST_INDEX: Param = {
  name: "index",
  description:
    "`1` adds `index` to the answer: `total`, the rows in the whole listing; on the movies and grouped listings " +
    "`letters`, each starting letter's first row (`#` for titles not starting with a letter) in the listing's order; " +
    "on the grouped listings `sums` (shows: `seasons` and `episodes`; artists: `albums` and `tracks`). Page through " +
    "a listing of any size with `limit` and `offset` knowing its length, rather than reading it whole with `limit=0`.",
  schema: { type: "integer", enum: [0, 1] },
};

const STARTS_WITH: Param = { name: "startsWith", description: "First letter, or `#` for titles not starting with a letter." };
const SERVER_ID: Param = { name: "serverId", description: "Limit to one media server." };
// The movies and grouped series listings: only what one person is credited on.
const PERSON_FILTER: Param[] = [
  {
    name: "personId",
    description:
      "Only titles this person is credited on (a `personId` from an item's `credits`). Each row then carries `credit`: how they are credited on it.",
  },
  {
    name: "creditKind",
    description: "With `personId`, only credits of this kind.",
    schema: { type: "string", enum: ["ACTOR", "DIRECTOR", "WRITER"] },
  },
];

// Read by the movies, episodes and tracks lists. Only movies take
// `startsWith`; the episode and track lists ignore it.
const LIBRARY_FILTERS: Param[] = [
  { name: "search", description: "Title search." },
  SERVER_ID,
  { name: "resolution", description: "Pipe-separated values, e.g. `4K|1080P`." },
  { name: "genre", description: "Pipe-separated values." },
  { name: "yearConditions", description: "Pipe-separated `op:value` pairs, e.g. `gte:2020|lte:2024`." },
  { name: "yearLogic", description: "How multiple `yearConditions` combine.", schema: { type: "string", enum: ["and", "or"] } },
];

const MEDIA_TYPE = { type: "string", enum: ["MOVIE", "SERIES", "MUSIC"] };

export const API_OPERATIONS: readonly Operation[] = [
  {
    method: "get",
    path: "/me",
    scope: null,
    tag: "Key",
    summary: "The calling key",
    description: "Its id, name, prefix, scopes (only ones this version grants), expiry, creation and last use. Works with any valid key.",
  },
  {
    method: "get",
    path: "/openapi.json",
    scope: null,
    tag: "Key",
    summary: "This OpenAPI document",
    description: "Works with any valid key.",
  },
  {
    method: "get",
    path: "/system/info",
    scope: "system:read",
    tag: "System",
    summary: "App version, database size and counts",
    query: [
      {
        name: "updateCheck",
        description: "`false` leaves out `updateInfo`, the GitHub release lookup, so the answer never waits on GitHub.",
        schema: { type: "boolean", default: true },
      },
    ],
  },
  {
    method: "get",
    path: "/servers",
    scope: "servers:read",
    tag: "Servers and syncs",
    summary: "Media servers with their libraries and latest sync (tokens masked; addresses, machine ids and owner omitted)",
    query: [{ name: "fields", description: "`basic` returns only each server's `id`, `name`, `type` and `enabled`, without its libraries, item counts or sync jobs.", schema: { type: "string", enum: ["basic"] } }],
  },
  { method: "get", path: "/sync/status", scope: "servers:read", tag: "Servers and syncs", summary: "Running and recent sync jobs (server addresses and machine ids omitted, errors redacted)" },
  {
    method: "post",
    path: "/servers/{id}/sync",
    scope: "sync:write",
    tag: "Servers and syncs",
    summary: "Sync one server",
    body: {
      description: "Optionally one library.",
      schema: { type: "object", properties: { libraryKey: { type: "string", maxLength: 200 } } },
    },
    responses: { "409": "A sync is already running for this server" },
  },
  {
    method: "post",
    path: "/sync/cancel",
    scope: "sync:write",
    tag: "Servers and syncs",
    summary: "Stop a server's running or queued sync",
    body: { description: "", required: true, schema: { type: "object", required: ["serverId"], properties: { serverId: { type: "string" } } } },
    responses: { "404": "No such server, or it has no running or queued sync" },
  },
  {
    method: "post",
    path: "/jobs/sync",
    scope: "sync:write",
    tag: "Servers and syncs",
    summary: "Queue a sync of every enabled server",
    description: "The Settings “Run now” job. Servers already syncing are skipped.",
    responses: { "202": "Queued: `{ queued: true, jobs }`, `jobs` being how many servers were queued", "500": "A sync could not be queued" },
  },
  { method: "get", path: "/media/movies", scope: "media:read", tag: "Library", summary: "Movies", query: [...LIST_PAGING, LIST_INDEX, ...LIBRARY_FILTERS, STARTS_WITH, ...PERSON_FILTER] },
  {
    method: "get",
    path: "/media/series",
    scope: "media:read",
    tag: "Library",
    summary: "Episodes",
    query: [
      ...LIST_PAGING,
      LIST_INDEX,
      ...LIBRARY_FILTERS,
      { name: "seriesKey", description: "One show." },
      { name: "seasonNumber", description: "One season.", schema: { type: "integer" } },
      { name: "itemId", description: "An episode's id: the season it belongs to, in place of `seriesKey` and `seasonNumber`. `404` if it is not one of your episodes." },
    ],
  },
  {
    method: "get",
    path: "/media/series/grouped",
    scope: "media:read",
    tag: "Library",
    summary: "Shows, with episode and watched counts",
    query: [...GROUPED_PAGING, LIST_INDEX, { name: "search", description: "Title search." }, STARTS_WITH, SERVER_ID, ...PERSON_FILTER],
  },
  {
    method: "get",
    path: "/media/series/seasons",
    scope: "media:read",
    tag: "Library",
    summary: "Seasons of one show",
    query: [
      { name: "seriesKey", description: "From the grouped listing. Required unless `itemId` is given." },
      { name: "itemId", description: "An episode's id: the seasons of its show. `404` if it is not one of your episodes." },
      SERVER_ID,
    ],
  },
  {
    method: "get",
    path: "/media/music",
    scope: "media:read",
    tag: "Library",
    summary: "Tracks",
    query: [
      ...LIST_PAGING,
      LIST_INDEX,
      ...LIBRARY_FILTERS,
      { name: "parentTitle", description: "Artist." },
      { name: "albumTitle", description: "Album." },
      { name: "itemId", description: "A track's id: the album it belongs to, in place of `parentTitle` and `albumTitle`. `404` if it is not one of your tracks." },
    ],
  },
  {
    method: "get",
    path: "/media/music/grouped",
    scope: "media:read",
    tag: "Library",
    summary: "Artists, with track and album counts",
    query: [...GROUPED_PAGING, LIST_INDEX, { name: "search", description: "Artist search." }, STARTS_WITH, SERVER_ID],
  },
  {
    method: "get",
    path: "/media/music/albums",
    scope: "media:read",
    tag: "Library",
    summary: "Albums of one artist",
    query: [
      { name: "parentTitle", description: "Artist. Required unless `itemId` is given." },
      { name: "itemId", description: "A track's id: the albums of its artist. `404` if it is not one of your tracks." },
      SERVER_ID,
    ],
  },
  {
    method: "get",
    path: "/media/search",
    scope: "media:read",
    tag: "Library",
    summary: "Search by title",
    query: [
      { name: "q", description: `Search text, at most ${MAX_SEARCH_QUERY_LENGTH} characters. Matches anywhere in a title, ignoring case; starting it with a double quote matches the whole title (\`"ER"\`, the closing quote optional).`, schema: { type: "string", maxLength: MAX_SEARCH_QUERY_LENGTH }, required: true },
      { name: "type", description: "Library type. Required unless `types` is given; the answer is `{ items }`.", schema: MEDIA_TYPE },
      {
        name: "types",
        description:
          "Several library types, comma-separated (`MOVIE,SERIES,MUSIC`), searched in one request; the answer is " +
          "`{ results: { MOVIE: [...], ... } }`, each list what `type` returns for it.",
      },
      { name: "seriesScope", description: "With `type=SERIES`, return shows rather than episodes.", schema: { type: "boolean", default: false } },
      { name: "musicScope", description: "With `type=MUSIC`, return artists and albums rather than tracks.", schema: { type: "boolean", default: false } },
    ],
  },
  {
    method: "get",
    path: "/media/recently-added",
    scope: "media:read",
    tag: "Library",
    summary: "Newest additions",
    query: [{ name: "limit", description: "1–50.", schema: { type: "integer", minimum: 1, maximum: 50, default: 10 } }, { name: "type", description: "Library type.", schema: MEDIA_TYPE }, SERVER_ID],
    responses: { "404": "`serverId` names no server of yours" },
  },
  { method: "get", path: "/media/stats", scope: "media:read", tag: "Library", summary: "Library totals and breakdowns", query: [SERVER_ID], responses: { "404": "`serverId` names no server of yours" } },
  {
    method: "get",
    path: "/media/history",
    scope: "media:read",
    tag: "Library",
    summary: "Play history",
    query: [
      { name: "page", description: "1-based page number.", schema: { type: "integer", minimum: 1 } },
      { name: "limit", description: "Rows per page, at most 200.", schema: { type: "integer", minimum: 1, maximum: 200 } },
      { name: "search", description: "Title search." },
      { name: "username", description: "Pipe-separated media-server usernames." },
      { name: "user", description: "One media-server username, matched whole (a name holding `|` included); repeat for several. Combines with `username`." },
      { name: "type", description: "Pipe-separated library types.", schema: { type: "string" } },
      { name: "serverId", description: "Limit to one media server." },
      { name: "since", description: "Only plays at or after this instant (ISO 8601).", schema: { type: "string", format: "date-time" } },
      { name: "sortBy", description: "Field to sort by." },
      { name: "sortOrder", description: "Sort direction.", schema: { type: "string", enum: ["asc", "desc"] } },
      { name: "mediaItemId", description: "Only this item's plays." },
      { name: "seriesKey", description: "Only this show's plays (its series identity), across servers." },
      { name: "parentTitle", description: "Only the plays of the show with this title (case- and space-insensitive), when no `seriesKey` is given." },
      { name: "seasonNumber", description: "With a show: only this season (0 includes episodes with no season).", schema: { type: "integer" } },
      { name: "episodeNumber", description: "With a show: only this episode of `seasonNumber`, or of no season when that is absent.", schema: { type: "integer" } },
    ],
  },
  { method: "get", path: "/media/{id}", scope: "media:read", tag: "Library", summary: "One item with streams, external ids, credits and file details (file path and server addresses omitted)" },
  {
    method: "get",
    path: "/media/{id}/plays",
    scope: "media:read",
    tag: "Library",
    summary: "One item's plays",
    description: "With `view=users`, the viewers instead, paged by `page` and `limit`: one entry per media-server account and server (`username`, `server`, `playCount`, `lastWatchedAt`, most recent first), the plays across all of them as `totalPlays`, and the number of viewers as `pagination.totalCount`.",
    query: [
      { name: "page", description: "1-based page number.", schema: { type: "integer", minimum: 1 } },
      { name: "limit", description: "At most 200.", schema: { type: "integer", minimum: 1, maximum: 200, default: 50 } },
      { name: "serverId", description: "Limit to one media server." },
      { name: "username", description: "Only this media-server account's plays (exact name, which may be empty); pair it with `serverId`.", schema: { type: "string", maxLength: 256 } },
      { name: "view", description: "`users` for the viewers instead of the plays.", schema: { type: "string", enum: ["plays", "users"] } },
    ],
  },
  {
    method: "get",
    path: "/media/{id}/image",
    scope: "media:read",
    tag: "Library",
    summary: "Artwork",
    binary: "image/webp",
    query: [
      {
        name: "type",
        description:
          "Which artwork; poster by default. `role` is a cast member's photo, picked by `index`; `credit` is the photo of a person credited on the item and `seriesCredit` of one credited on the episode's show, picked by `kind` and `index`.",
        schema: { type: "string", enum: ["art", "parent", "season", "role", "credit", "seriesCredit"] },
      },
      { name: "index", description: "With `type=role`, the cast member's position in the item's roles; with `credit` or `seriesCredit`, the credit's `position`.", schema: { type: "integer", minimum: 0 } },
      { name: "kind", description: "With `type=credit` or `seriesCredit`, the credit's kind.", schema: { type: "string", enum: ["ACTOR", "DIRECTOR", "WRITER"] } },
      { name: "w", description: "Width.", schema: { type: "integer", enum: [400, 640, 800] } },
    ],
  },
  { method: "get", path: "/lifecycle/rules", scope: "lifecycle:read", tag: "Lifecycle", summary: "Rule sets (owner omitted)" },
  { method: "get", path: "/lifecycle/rules/matches", scope: "lifecycle:read", tag: "Lifecycle", summary: "Current matches per rule set", description: `Each match carries the item snapshot detection stored, without its file path, cast and crew lists, tagline or original title (read \`/media/{id}\` for those). Not paged: every read counts as ${FULL_LISTING_REQUEST_COST} requests.` },
  {
    method: "get",
    path: "/lifecycle/actions",
    scope: "lifecycle:read",
    tag: "Lifecycle",
    summary: "Actions by status",
    description:
      `Grouped by rule set. A series action's \`mediaItem.title\` is the show, or \`<Show> SxxExx\` when it acts on a single episode, and its \`parentTitle\` is null. ` +
      `Each group's \`ruleSet.actionsHeldSince\` is the time its rules, servers or sticky matches were changed, or it was enabled again, while its actions wait for the next detection run ` +
      `to re-check its matches (executing or retrying one answers 409 until then), and null otherwise. ` +
      `Its \`ruleSet.scopeHoldReason\` is set, a sentence, while its actions are held because it uses per-episode or per-track criteria ` +
      `with series or artist scope on, or follows them with an action on the whole show or artist (Delete from Sonarr or Lidarr, ` +
      `Change Quality Profile, Arr tags, …) with the scope off (executing or retrying one answers 409 with that reason until the rule ` +
      `set is edited), and null otherwise. ` +
      `Its \`ruleSet.wholeSeasons\` is true when its Sonarr Unmonitor (Only, or & Delete Files) acts on the matched episodes on ` +
      `criteria that decide per season (Season Number or Seasons Behind Latest), so a season every episode of which in the library ` +
      `matched is unmonitored whole, the episodes the library does not hold included. ` +
      `Each action's \`error\` is redacted of internal addresses and paths, and the owner is omitted. Not paged: every read counts as ${FULL_LISTING_REQUEST_COST} requests.`,
    query: [{ name: "status", description: "Which actions.", schema: { type: "string", enum: ["PENDING", "COMPLETED", "FAILED", "ALL"], default: "PENDING" } }],
  },
  {
    method: "get",
    path: "/lifecycle/exceptions",
    scope: "lifecycle:read",
    tag: "Lifecycle",
    summary: "Exceptions (owner omitted)",
    description: `Not paged: every read counts as ${FULL_LISTING_REQUEST_COST} requests.`,
    query: [{ name: "type", description: "Library type, or ALL.", schema: { type: "string", enum: ["MOVIE", "SERIES", "MUSIC", "ALL"] } }],
  },
  { method: "get", path: "/lifecycle/stats", scope: "lifecycle:read", tag: "Lifecycle", summary: "Deletion statistics" },
  {
    method: "post",
    path: "/lifecycle/exceptions",
    scope: "lifecycle:write",
    tag: "Lifecycle",
    summary: "Exclude an item from every rule",
    body: {
      description: "",
      required: true,
      schema: {
        type: "object",
        required: ["mediaItemId"],
        properties: {
          mediaItemId: { type: "string" },
          reason: { type: "string", maxLength: 1000 },
          scope: { type: "string", enum: ["individual", "series", "artist", "album"], default: "individual" },
        },
      },
    },
    responses: {
      "201": "Created: `{ exception }`, or `{ count, scope }` for a series, artist or album",
      "404": "No such media item, or nothing related to it for that scope",
    },
  },
  {
    method: "post",
    path: "/jobs/detection",
    scope: "lifecycle:write",
    tag: "Lifecycle",
    summary: "Queue lifecycle detection for every enabled rule set",
    responses: { "202": "Queued: `{ queued: true, jobs: 1 }`", "500": "The job could not be queued" },
  },
  {
    method: "delete",
    path: "/lifecycle/exceptions",
    scope: "lifecycle:execute",
    tag: "Lifecycle",
    summary: "Remove exceptions",
    description:
      `Removing an exception lets the rules match the item again, which can lead to its deletion — hence the destructive scope. ` +
      `At most ${PER_REQUEST} per request, and each removal counts against the API's ${PER_HOUR}-an-hour deletion budget.`,
    body: { description: "", required: true, schema: { type: "object", required: ["ids"], additionalProperties: false, properties: { ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: PER_REQUEST } } } },
    responses: { "429": BUDGET_429 },
  },
  {
    method: "delete",
    path: "/lifecycle/exceptions/{id}",
    scope: "lifecycle:execute",
    tag: "Lifecycle",
    summary: "Remove one exception",
    description: `Counts against the API's ${PER_HOUR}-an-hour deletion budget.`,
    responses: { "429": BUDGET_429 },
  },
  {
    method: "post",
    path: "/lifecycle/actions/execute",
    scope: "lifecycle:execute",
    tag: "Lifecycle",
    summary: "Run a rule set's action now on named matches",
    description:
      `Acts only on the listed items that are current matches of the rule set; name every item (there is no "every match"). ` +
      `At most ${PER_REQUEST} items per request. When the action deletes (Sonarr, Radarr or Lidarr), the items count against the ` +
      `${PER_HOUR}-an-hour deletion budget every key shares. The rule set must be enabled with actions turned on. ` +
      `Listed items that are not current matches, or are protected by an exception, are skipped and the rest run — compare ` +
      `\`executed\` + \`failed\` with what you sent (400 when nothing is left). Refused whole — nothing runs — when an item changed ` +
      `identity since it matched, or the rule set was edited (its rules, servers or sticky matches) or enabled again since its matches were detected (409: run ` +
      `detection again), or the rule set uses per-episode or per-track criteria with series or artist scope on, or follows ` +
      `them with an action on the whole show or artist with the scope off (409: edit the rule set), or when a limit would be ` +
      `exceeded. A call naming an item that ` +
      `another execution of the same rule set is acting on right now is refused (409) rather than repeating the deletion; ` +
      `calls naming different items run side by side. The answer lists \`failures\` (each failed item's \`title\` and \`error\`) ` +
      `and \`notActedOn\` (each episode or track an action that ran left alone, with its \`title\` and \`reason\`; at most 200, ` +
      `\`notActedOnCount\` counts them all).`,
    body: {
      description: "",
      required: true,
      schema: {
        type: "object",
        required: ["ruleSetId", "mediaItemIds"],
        additionalProperties: false,
        properties: { ruleSetId: { type: "string" }, mediaItemIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: PER_REQUEST } },
      },
    },
    responses: {
      "200": "`{ executed, failed, errors, stopped? }` — `stopped`, a sentence, when the rule set was edited or held while the items ran: the items not yet reached were left untouched",
      "404": "No such rule set",
      "409": "Another execution of this rule set is acting on one of the named items, an item changed identity since it matched (a re-match on the media server), the rule set was edited (its rules, servers or sticky matches) or enabled again since its matches were detected, or the rule set uses per-episode or per-track criteria with series or artist scope on, or follows them with an action on the whole show or artist with the scope off, or the rule set was edited before the first item ran; nothing was executed",
      "429": BUDGET_429,
    },
  },
  {
    method: "post",
    path: "/jobs/execution",
    scope: "lifecycle:execute",
    tag: "Lifecycle",
    summary: "Queue lifecycle execution of every due pending action",
    description:
      `A run queued here is held — nothing deleted, every action left pending for the schedule or the Pending page — ` +
      `when it would delete more than ${PER_REQUEST} items or exceed the ${PER_HOUR}-an-hour deletion budget.`,
    responses: { "202": "Queued: `{ queued: true, jobs: 1 }`", "500": "The job could not be queued" },
  },
  { method: "get", path: "/tools/sessions", scope: "streams:read", tag: "Streams", summary: "Active playback sessions on every enabled server", description: "Who is watching what, on which player and from which address. The path of the file being played is omitted. Answered from a listing at most 5 seconds old, so polling faster than that returns the same answer." },
  { method: "get", path: "/tools/maintenance", scope: "streams:read", tag: "Streams", summary: "Maintenance mode status" },
  {
    method: "post",
    path: "/tools/sessions/terminate",
    scope: "streams:write",
    tag: "Streams",
    summary: "Stop playback",
    description: "Omit `sessionIds` to stop every stream on the server; `serverId` may be `all`. Session ids are the `sessionId` values `/tools/sessions` returns (letters, digits, `-` and `_`).",
    body: {
      description: "",
      required: true,
      schema: {
        type: "object",
        required: ["serverId", "message"],
        properties: { serverId: { type: "string" }, sessionIds: { type: "array", items: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" }, maxItems: 200 }, message: { type: "string", minLength: 1, maxLength: 500 } },
      },
    },
    responses: { "404": "`serverId` names no enabled server of yours" },
  },
  {
    method: "put",
    path: "/tools/maintenance",
    scope: "streams:write",
    tag: "Streams",
    summary: "Turn maintenance mode on or off",
    description: "`message` and `delay` keep their current values when left out. Any other field is refused.",
    body: {
      description: "",
      required: true,
      schema: {
        type: "object",
        required: ["enabled"],
        additionalProperties: false,
        properties: { enabled: { type: "boolean" }, message: { type: "string", maxLength: 500 }, delay: { type: "integer", minimum: 0, maximum: 3600 } },
      },
    },
  },
];

const ERROR_RESPONSES: Record<string, string> = {
  "400": "Bad request: invalid body or parameters, a key in the URL, or two different keys in the headers",
  "401": "No key, an unknown or deleted key, or an expired key (`WWW-Authenticate: Bearer`)",
  "403": "The key lacks the required scope; `requiredScope` names it",
  "429": "Rate limited; wait `Retry-After` seconds",
  "503": "Authentication is temporarily unavailable (the database could not be reached); retry later",
};

function errorResponse(description: string) {
  return {
    description,
    content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
  };
}

/** `get /media/{id}/image` → `getMediaByIdImage`. */
export function operationId(method: Method, path: string): string {
  const words = path.replace(/\{(\w+)\}/g, "by-$1").split(/[^a-zA-Z0-9]+/).filter(Boolean);
  return method + words.map((w) => w[0].toUpperCase() + w.slice(1)).join("");
}

function pathParams(path: string) {
  return [...path.matchAll(/\{(\w+)\}/g)].map((m) => ({
    name: m[1],
    in: "path",
    required: true,
    description: "A Librariarr id, as returned by the listing endpoints.",
    schema: { type: "string" },
  }));
}

interface OpenApiDocumentOptions {
  /**
   * Make `baseUrl` a template the reader fills in (`{baseUrl}` with a default),
   * for a document published away from any instance — the docs site — where
   * "Try it out" should run against whatever address the reader types.
   */
  serverVariables?: Record<string, { default: string; description?: string }>;
}

/** The OpenAPI document for `/api/v1`, served at `baseUrl` (`""` for the relative `/api/v1`). */
export function buildOpenApiDocument(
  baseUrl: string,
  version: string,
  options: OpenApiDocumentOptions = {},
): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const op of API_OPERATIONS) {
    const responses: Record<string, unknown> = {};
    for (const [status, description] of Object.entries(op.responses ?? {})) {
      responses[status] = status.startsWith("2")
        ? { description, content: { "application/json": { schema: { type: "object" } } } }
        : errorResponse(description);
    }
    if (!Object.keys(responses).some((s) => s.startsWith("2"))) {
      responses["200"] = op.binary
        ? { description: "OK", content: { [op.binary]: { schema: { type: "string", format: "binary" } } } }
        : { description: "OK", content: { "application/json": { schema: { type: "object" } } } };
    }
    for (const [status, description] of Object.entries(ERROR_RESPONSES)) responses[status] ??= errorResponse(description);
    if (op.path.includes("{")) responses["404"] ??= errorResponse("Not found");

    const scopeLine = op.scope ? `Scope: \`${op.scope}\`.` : "Any valid key.";
    paths[op.path] ??= {};
    paths[op.path][op.method] = {
      operationId: operationId(op.method, op.path),
      tags: [op.tag],
      summary: op.summary,
      description: [scopeLine, op.description].filter(Boolean).join(" "),
      "x-scope": op.scope,
      parameters: [
        ...pathParams(op.path),
        ...(op.query ?? []).map((q) => ({
          name: q.name,
          in: "query",
          required: q.required ?? false,
          description: q.description,
          schema: q.schema ?? { type: "string" },
        })),
      ],
      ...(op.body && {
        requestBody: {
          required: op.body.required ?? false,
          ...(op.body.description && { description: op.body.description }),
          content: { "application/json": { schema: op.body.schema } },
        },
      }),
      responses,
      security: [{ bearerAuth: [] }, { apiKeyHeader: [] }],
    };
  }

  const scopeTable = API_SCOPES.map((s) => `- \`${s}\` — ${API_SCOPE_INFO[s].description}`).join("\n");

  return {
    openapi: "3.1.0",
    info: {
      title: "Librariarr API",
      version,
      description: [
        "The public API for third-party applications. Every request is authenticated with an API key issued under Settings → Authentication → API Keys, sent as `Authorization: Bearer <key>` or `X-Api-Key: <key>` — never in the URL, where it is refused.",
        "Each operation names the scope its key needs (`x-scope`). A read-only key holds every read scope.",
        "",
        "Scopes:",
        scopeTable,
        "",
        `Rate limits: 600 requests per minute per key (a \`limit=0\` listing, and any read of a listing without paging, counts as ${FULL_LISTING_REQUEST_COST}). Errors are \`{ error }\`, sometimes with \`details\`.`,
        "",
        `Deletion limits: a request can delete (or remove the exception of) at most ${PER_REQUEST} items, and every key together at most ${PER_HOUR} an hour. Every item must be named; nothing acts on "all matches".`,
      ].join("\n"),
    },
    servers: [
      {
        url: `${baseUrl}/api/v1`,
        ...(options.serverVariables && { variables: options.serverVariables }),
      },
    ],
    tags: ["Key", "Library", "Servers and syncs", "Lifecycle", "Streams", "System"].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", description: "`Authorization: Bearer lbr_…`" },
        apiKeyHeader: { type: "apiKey", in: "header", name: "X-Api-Key" },
      },
      schemas: {
        Error: {
          type: "object",
          required: ["error"],
          properties: {
            error: { type: "string" },
            details: { type: "array", items: { type: "string" }, description: "Validation failures" },
            requiredScope: { type: "string" },
          },
        },
      },
    },
  };
}
