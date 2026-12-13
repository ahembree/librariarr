import type { APIRequestContext } from "@playwright/test";
import { Client } from "pg";

/**
 * Direct-to-DB seeding for the data-dependent specs. The production e2e image
 * has no seed endpoint, so we insert a minimal but complete media stack
 * (server → library → item) the same way global-setup talks to Postgres.
 *
 * Single-server listings skip dedup-canonical filtering (see resolveServerFilter),
 * so one server + one library + one item is enough to render a populated view.
 *
 * IDs are fixed and namespaced ("e2e-seed-*") so seeding is idempotent and
 * cleanup is exact. Enum values are inlined as SQL literals (not bound params)
 * because a bound text param will not implicitly cast to a Postgres enum column.
 * Column values are spelled the way the sync stores them (Plex's lower-case
 * codecs and resolution, `computeDedupKey`'s keys, series-level TVDB ids on
 * every episode), and every seeded server points at 127.0.0.1:1, which
 * refuses at once instead of waiting on a DNS lookup.
 */

const SERVER_ID = "e2e-seed-server";
const MOVIE_LIB_ID = "e2e-seed-lib-movie";
export const SEED = {
  serverName: "E2E Seed Server",
  movieId: "e2e-seed-movie-1",
  movieTitle: "E2E Seed Movie",
  movieYear: 2021,
} as const;

function databaseUrl(): string {
  return (
    process.env.E2E_DATABASE_URL ??
    "postgresql://librariarr:librariarr@localhost:5432/librariarr_e2e"
  );
}

async function withClient<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: databaseUrl() });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/**
 * The seed writes straight to Postgres, past the app's in-memory caches, which
 * a sync would have dropped. A spec reading a cached answer (the filter facets
 * are cached for 5 minutes, and an earlier spec loaded them over the empty
 * database) drops them the way the app itself does: by saving a setting that
 * changes every listing — the dedup toggle, saved unchanged.
 */
export async function dropAppCaches(request: APIRequestContext): Promise<void> {
  const current = await request.get("/api/settings/dedup");
  if (!current.ok()) throw new Error(`GET /api/settings/dedup answered ${current.status()}`);
  const { dedupStats } = (await current.json()) as { dedupStats: boolean };
  const saved = await request.put("/api/settings/dedup", { data: { dedupStats } });
  if (!saved.ok()) throw new Error(`PUT /api/settings/dedup answered ${saved.status()}`);
}

/**
 * Store a dashboard layout for the admin, for a spec that needs a known grid.
 * The dashboard takes its saved layout from the server render, so a stubbed
 * `/api/settings/dashboard-layout` GET is never requested. Returns the restore,
 * which puts the previous value (NULL included) back so nothing leaks into the
 * other specs.
 */
export async function storeDashboardLayout(layout: unknown): Promise<() => Promise<void>> {
  const previous = await withClient(async (c) => {
    const { rows } = await c.query<{ dashboardLayout: unknown }>(`SELECT "dashboardLayout" FROM "AppSettings"`);
    if (rows.length !== 1) throw new Error(`expected one AppSettings row, found ${rows.length}`);
    await c.query(`UPDATE "AppSettings" SET "dashboardLayout" = $1::jsonb`, [JSON.stringify(layout)]);
    return rows[0].dashboardLayout;
  });
  return () =>
    withClient(async (c) => {
      await c.query(`UPDATE "AppSettings" SET "dashboardLayout" = $1::jsonb`, [
        previous === null ? null : JSON.stringify(previous),
      ]);
    });
}

/** Remove any previously seeded rows. Deleting the library cascades its items. */
export async function cleanupSeed(): Promise<void> {
  await withClient(async (c) => {
    await c.query(`DELETE FROM "Library" WHERE id = $1`, [MOVIE_LIB_ID]);
    await c.query(`DELETE FROM "MediaServer" WHERE id = $1`, [SERVER_ID]);
  });
}

/** Insert the seed stack owned by the (single) admin user. Idempotent. */
export async function seedMovieLibrary(): Promise<void> {
  await cleanupSeed();
  await withClient(async (c) => {
    const { rows } = await c.query<{ id: string }>(
      `SELECT id FROM "User" ORDER BY "createdAt" ASC LIMIT 1`,
    );
    if (rows.length === 0) throw new Error("No admin user found to own seed data");
    const userId = rows[0].id;

    await c.query(
      `INSERT INTO "MediaServer"
         (id, "userId", type, name, url, "accessToken", enabled, "createdAt", "updatedAt")
       VALUES ($1, $2, 'PLEX', $3, 'http://127.0.0.1:1', 'e2e-seed-token', true, NOW(), NOW())`,
      [SERVER_ID, userId, SEED.serverName],
    );

    await c.query(
      `INSERT INTO "Library"
         (id, "mediaServerId", key, title, type, enabled, "createdAt", "updatedAt")
       VALUES ($1, $2, 'e2e-movies', 'E2E Movies', 'MOVIE', true, NOW(), NOW())`,
      [MOVIE_LIB_ID, SERVER_ID],
    );

    await c.query(
      `INSERT INTO "MediaItem"
         (id, "libraryId", "ratingKey", title, year, type, resolution, "videoCodec",
          "audioCodec", "dynamicRange", "fileSize", duration, summary, "addedAt",
          "dedupKey", "createdAt", "updatedAt")
       VALUES ($1, $2, 'e2e-rk-1', $3, $4, 'MOVIE', '4k', 'hevc', 'aac', 'HDR10',
               2147483648, 7200000, 'A seeded movie for E2E tests.', NOW(),
               'movie:title:e2e seed movie:2021', NOW(), NOW())`,
      [SEED.movieId, MOVIE_LIB_ID, SEED.movieTitle, SEED.movieYear],
    );
  });
}

/**
 * A media server nothing listens for (`127.0.0.1:1` refuses at once), for the
 * specs that need work the job worker or the realtime manager does on a real
 * server row — a sync that fails, a WebSocket that cannot connect.
 */
export const UNREACHABLE_SERVER = {
  id: "e2e-unreachable-server",
  name: "E2E Unreachable Server",
} as const;

interface SeedServer {
  id: string;
  name: string;
}

export async function seedUnreachableServer(server: SeedServer = UNREACHABLE_SERVER): Promise<void> {
  await cleanupUnreachableServer(server);
  await withClient(async (c) => {
    const { rows } = await c.query<{ id: string }>(
      `SELECT id FROM "User" ORDER BY "createdAt" ASC LIMIT 1`,
    );
    if (rows.length === 0) throw new Error("No admin user found to own seed data");
    await c.query(
      `INSERT INTO "MediaServer"
         (id, "userId", type, name, url, "accessToken", enabled, "createdAt", "updatedAt")
       VALUES ($1, $2, 'PLEX', $3, 'http://127.0.0.1:1', 'e2e-unreachable-token', true, NOW(), NOW())`,
      [server.id, rows[0].id, server.name],
    );
  });
}

/** Remove the server and any retry of its sync still queued in the worker. */
export async function cleanupUnreachableServer(server: SeedServer = UNREACHABLE_SERVER): Promise<void> {
  await withClient(async (c) => {
    await c
      .query(`SELECT graphile_worker.remove_job($1)`, [`sync:${server.id}`])
      .catch(() => undefined); // schema absent before the worker's first start
    await c.query(`DELETE FROM "MediaServer" WHERE id = $1`, [server.id]);
  });
}

/**
 * A SERIES library (one show, two episodes in season 1) and a MUSIC library
 * (one artist, one album, two tracks) on their own server, for the detail
 * pages that group rows: show / season / episode and artist / album / track.
 */
const GROUPED_SERVER_ID = "e2e-seed-grouped-server";
const SERIES_LIB_ID = "e2e-seed-lib-series";
const MUSIC_LIB_ID = "e2e-seed-lib-music";
export const GROUPED_SEED = {
  serverName: "E2E Grouped Server",
  showTitle: "E2E Seed Show",
  seriesKey: "tvdb:990001",
  episodes: [
    { id: "e2e-seed-ep-1", title: "Seed Pilot", season: 1, episode: 1 },
    { id: "e2e-seed-ep-2", title: "Seed Second", season: 1, episode: 2 },
  ],
  artistTitle: "E2E Seed Artist",
  albumTitle: "E2E Seed Album",
  tracks: [
    { id: "e2e-seed-track-1", title: "Seed First Track", number: 1 },
    { id: "e2e-seed-track-2", title: "Seed Second Track", number: 2 },
  ],
} as const;

export async function cleanupGroupedSeed(): Promise<void> {
  await withClient(async (c) => {
    await c.query(`DELETE FROM "Library" WHERE id = ANY($1)`, [[SERIES_LIB_ID, MUSIC_LIB_ID]]);
    await c.query(`DELETE FROM "MediaServer" WHERE id = $1`, [GROUPED_SERVER_ID]);
  });
}

export async function seedGroupedLibraries(): Promise<void> {
  await cleanupGroupedSeed();
  await withClient(async (c) => {
    const { rows } = await c.query<{ id: string }>(
      `SELECT id FROM "User" ORDER BY "createdAt" ASC LIMIT 1`,
    );
    if (rows.length === 0) throw new Error("No admin user found to own seed data");

    await c.query(
      `INSERT INTO "MediaServer"
         (id, "userId", type, name, url, "accessToken", enabled, "createdAt", "updatedAt")
       VALUES ($1, $2, 'PLEX', $3, 'http://127.0.0.1:1', 'e2e-seed-token', true, NOW(), NOW())`,
      [GROUPED_SERVER_ID, rows[0].id, GROUPED_SEED.serverName],
    );
    await c.query(
      `INSERT INTO "Library" (id, "mediaServerId", key, title, type, enabled, "createdAt", "updatedAt")
       VALUES ($1, $3, 'e2e-series', 'E2E Series', 'SERIES', true, NOW(), NOW()),
              ($2, $3, 'e2e-music', 'E2E Music', 'MUSIC', true, NOW(), NOW())`,
      [SERIES_LIB_ID, MUSIC_LIB_ID, GROUPED_SERVER_ID],
    );

    for (const ep of GROUPED_SEED.episodes) {
      await c.query(
        `INSERT INTO "MediaItem"
           (id, "libraryId", "ratingKey", title, "parentTitle", "seriesKey", "seasonNumber",
            "episodeNumber", year, type, resolution, "fileSize", duration, "addedAt",
            "dedupKey", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 2020, 'SERIES', '1080', 1073741824, 2700000,
                 NOW(), $9, NOW(), NOW())`,
        [
          ep.id, SERIES_LIB_ID, `${ep.id}-rk`, ep.title, GROUPED_SEED.showTitle,
          GROUPED_SEED.seriesKey, ep.season, ep.episode,
          `series:${GROUPED_SEED.seriesKey}:s${ep.season}e${ep.episode}`,
        ],
      );
      // The show's TVDB id, which the sync stores on every episode and
      // derives `seriesKey` from.
      await c.query(
        `INSERT INTO "MediaItemExternalId" (id, "mediaItemId", source, "externalId")
         VALUES ($1, $2, 'TVDB', $3)`,
        [`${ep.id}-tvdb`, ep.id, GROUPED_SEED.seriesKey.replace(/^tvdb:/, "")],
      );
    }

    for (const track of GROUPED_SEED.tracks) {
      await c.query(
        `INSERT INTO "MediaItem"
           (id, "libraryId", "ratingKey", title, "parentTitle", "albumTitle", "episodeNumber",
            year, type, "audioCodec", "fileSize", duration, "addedAt", "dedupKey",
            "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, 2019, 'MUSIC', 'flac', 31457280, 240000,
                 NOW(), $8, NOW(), NOW())`,
        [
          track.id, MUSIC_LIB_ID, `${track.id}-rk`, track.title, GROUPED_SEED.artistTitle,
          GROUPED_SEED.albumTitle, track.number,
          `track:${GROUPED_SEED.artistTitle.toLowerCase()}:${GROUPED_SEED.albumTitle.toLowerCase()}:${track.title.toLowerCase()}`,
        ],
      );
    }
  });
}

// ---------------------------------------------------------------------------
// People seed: movies and a show with cast and crew, as a sync stores them —
// the names in the item's JSON lists, and the people behind them as credits.
// Two different people share one name.
// ---------------------------------------------------------------------------

const PEOPLE_SERVER_ID = "e2e-seed-people-server";
const PEOPLE_MOVIE_LIB_ID = "e2e-seed-people-lib-movie";
const PEOPLE_SERIES_LIB_ID = "e2e-seed-people-lib-series";
export const PEOPLE_SEED = {
  serverName: "E2E People Server",
  actor: { id: "e2e-seed-person-actor", name: "E2E Seed Actor" },
  /** Another person with the actor's name. */
  namesake: { id: "e2e-seed-person-namesake", name: "E2E Seed Actor" },
  director: { id: "e2e-seed-person-director", name: "E2E Seed Director" },
  movies: [
    { id: "e2e-seed-people-movie-1", title: "E2E People Movie One" },
    { id: "e2e-seed-people-movie-2", title: "E2E People Movie Two" },
  ],
  showTitle: "E2E People Show",
  seriesKey: "tvdb:990002",
  showRatingKey: "e2e-seed-people-show-rk",
  episodes: [
    { id: "e2e-seed-people-ep-1", title: "People Pilot", episode: 1 },
    { id: "e2e-seed-people-ep-2", title: "People Second", episode: 2 },
  ],
} as const;

export async function cleanupPeopleSeed(): Promise<void> {
  await withClient(async (c) => {
    await c.query(`DELETE FROM "Library" WHERE id = ANY($1)`, [[PEOPLE_MOVIE_LIB_ID, PEOPLE_SERIES_LIB_ID]]);
    await c.query(`DELETE FROM "MediaServer" WHERE id = $1`, [PEOPLE_SERVER_ID]);
    // Deleting a person cascades to their identities and credits.
    await c.query(`DELETE FROM "Person" WHERE id = ANY($1)`, [
      [PEOPLE_SEED.actor.id, PEOPLE_SEED.namesake.id, PEOPLE_SEED.director.id],
    ]);
  });
}

/**
 * Movie One: the actor (as "Lead") and the director. Movie Two: the namesake
 * and the same director. The show: the actor in its own cast; its second
 * episode directed by the director.
 */
export async function seedPeople(): Promise<void> {
  await cleanupPeopleSeed();
  const S = PEOPLE_SEED;
  await withClient(async (c) => {
    const { rows } = await c.query<{ id: string }>(`SELECT id FROM "User" ORDER BY "createdAt" ASC LIMIT 1`);
    if (rows.length === 0) throw new Error("No admin user found to own seed data");

    await c.query(
      `INSERT INTO "MediaServer"
         (id, "userId", type, name, url, "accessToken", enabled, "createdAt", "updatedAt")
       VALUES ($1, $2, 'PLEX', $3, 'http://127.0.0.1:1', 'e2e-seed-token', true, NOW(), NOW())`,
      [PEOPLE_SERVER_ID, rows[0].id, S.serverName],
    );
    await c.query(
      `INSERT INTO "Library" (id, "mediaServerId", key, title, type, enabled, "createdAt", "updatedAt")
       VALUES ($1, $3, 'e2e-people-movies', 'E2E People Movies', 'MOVIE', true, NOW(), NOW()),
              ($2, $3, 'e2e-people-series', 'E2E People Series', 'SERIES', true, NOW(), NOW())`,
      [PEOPLE_MOVIE_LIB_ID, PEOPLE_SERIES_LIB_ID, PEOPLE_SERVER_ID],
    );

    for (const person of [S.actor, S.namesake, S.director]) {
      await c.query(`INSERT INTO "Person" (id, name, "createdAt", "updatedAt") VALUES ($1, $2, NOW(), NOW())`, [
        person.id, person.name,
      ]);
      await c.query(
        `INSERT INTO "PersonSource" (id, key, "personId", name, "nameKey", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`,
        [`${person.id}-source`, `plex:${person.id}`, person.id, person.name, person.name.toLowerCase()],
      );
    }

    const movieCast = [S.actor, S.namesake];
    for (const [i, movie] of S.movies.entries()) {
      const actor = movieCast[i];
      await c.query(
        `INSERT INTO "MediaItem"
           (id, "libraryId", "ratingKey", title, "titleSort", year, type, resolution, "videoCodec",
            "fileSize", duration, "addedAt", "dedupKey", roles, directors, "creditsSyncedAt",
            "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $4, $5, 'MOVIE', '1080', 'h264', 2147483648, 6000000, NOW(), $6,
                 $7::jsonb, $8::jsonb, NOW(), NOW(), NOW())`,
        [
          movie.id, PEOPLE_MOVIE_LIB_ID, `${movie.id}-rk`, movie.title, 2015 + i, `movie:tmdb:99000${i}`,
          JSON.stringify([{ tag: actor.name, role: "Lead", thumb: null }]),
          JSON.stringify([S.director.name]),
        ],
      );
      await c.query(
        `INSERT INTO "MediaItemCredit" ("mediaItemId", kind, position, "personSourceId", character)
         VALUES ($1, 'ACTOR', 0, $2, 'Lead'), ($1, 'DIRECTOR', 0, $3, NULL)`,
        [movie.id, `${actor.id}-source`, `${S.director.id}-source`],
      );
    }

    for (const ep of S.episodes) {
      await c.query(
        `INSERT INTO "MediaItem"
           (id, "libraryId", "ratingKey", "grandparentRatingKey", title, "parentTitle", "seriesKey",
            "seasonNumber", "episodeNumber", year, type, resolution, "fileSize", duration, "addedAt",
            "dedupKey", "creditsSyncedAt", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, 2020, 'SERIES', '1080', 1073741824, 2700000,
                 NOW(), $9, NOW(), NOW(), NOW())`,
        [
          ep.id, PEOPLE_SERIES_LIB_ID, `${ep.id}-rk`, S.showRatingKey, ep.title, S.showTitle, S.seriesKey,
          ep.episode, `series:${S.seriesKey}:s1e${ep.episode}`,
        ],
      );
    }
    await c.query(
      `INSERT INTO "MediaItemCredit" ("mediaItemId", kind, position, "personSourceId")
       VALUES ($1, 'DIRECTOR', 0, $2)`,
      [S.episodes[1].id, `${S.director.id}-source`],
    );
    await c.query(
      `INSERT INTO "SeriesCast" (id, "libraryId", "showRatingKey", "seriesKey", "createdAt", "updatedAt")
       VALUES ('e2e-seed-people-cast', $1, $2, $3, NOW(), NOW())`,
      [PEOPLE_SERIES_LIB_ID, S.showRatingKey, S.seriesKey],
    );
    await c.query(
      `INSERT INTO "SeriesCredit" ("seriesCastId", kind, position, "personSourceId", character)
       VALUES ('e2e-seed-people-cast', 'ACTOR', 0, $1, 'Regular')`,
      [`${S.actor.id}-source`],
    );
  });
}
