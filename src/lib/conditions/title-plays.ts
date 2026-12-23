import { prisma } from "@/lib/db";
import { completedPlaySql } from "@/lib/media/watch-completion";
import { setTitlePlays, type TitlePlay, type TitlePlays, type TitleServer } from "./requester-watch";

/**
 * Set on every row (in place) the counted plays of its title on every server,
 * which the requester criteria read (requester-watch.ts). A copy is a row of
 * the same `dedupKey`, whichever server or library holds it and whether or not
 * the rule set or query covers it. An episode also gets those of its whole show
 * (every row of its `seriesKey`), for the record built for the show. A copy on a
 * disabled server adds its plays but not its server: whether a requester is
 * known there decides nothing.
 *
 * Every list goes out as ONE array parameter: it can be as long as the library.
 * The rows must carry `id`; the rest is read here.
 */
export async function attachTitlePlays<T extends object>(rows: T[]): Promise<T[]> {
  const ids = [...new Set(rows.map((row) => (row as { id?: unknown }).id).filter((id): id is string => typeof id === "string"))];
  if (ids.length === 0) return rows;

  const own = await prisma.$queryRaw<Array<{ id: string; dedupKey: string | null; seriesKey: string | null }>>`
    SELECT "id", "dedupKey", "seriesKey" FROM "MediaItem" WHERE "id" = ANY(${ids}::text[])
  `;
  const ownOf = new Map(own.map((row) => [row.id, row]));
  const seriesKeys = [...new Set(own.map((row) => row.seriesKey).filter((key): key is string => !!key))];
  const keys = [...new Set(own.map((row) => row.dedupKey).filter((key): key is string => !!key))];
  const keyless = own.filter((row) => !row.dedupKey).map((row) => row.id);

  const copies = await prisma.$queryRaw<Array<{ id: string; dedupKey: string | null; seriesKey: string | null; serverId: string; enabled: boolean }>>`
    SELECT mi."id", mi."dedupKey", mi."seriesKey", ms."id" AS "serverId", ms."enabled"
    FROM (
      SELECT "id", "dedupKey", "seriesKey", "libraryId" FROM "MediaItem" WHERE "dedupKey" = ANY(${keys}::text[])
      UNION
      SELECT "id", "dedupKey", "seriesKey", "libraryId" FROM "MediaItem" WHERE "type" = 'SERIES' AND "seriesKey" = ANY(${seriesKeys}::text[])
      UNION
      SELECT "id", "dedupKey", "seriesKey", "libraryId" FROM "MediaItem" WHERE "id" = ANY(${keyless}::text[])
    ) mi
    JOIN "Library" l ON l."id" = mi."libraryId"
    JOIN "MediaServer" ms ON ms."id" = l."mediaServerId"
  `;

  const plays = await prisma.$queryRawUnsafe<
    Array<{ mediaItemId: string; serverId: string; user: string; at: Date | null; undated: boolean }>
  >(
    `SELECT wh."mediaItemId", wh."mediaServerId" AS "serverId", wh."serverUsername" AS "user",
            MAX(wh."watchedAt") AS "at", BOOL_OR(wh."watchedAt" IS NULL) AS "undated"
       FROM "WatchHistory" wh
      WHERE wh."mediaItemId" = ANY($1::text[]) AND ${completedPlaySql("wh")}
      GROUP BY wh."mediaItemId", wh."mediaServerId", wh."serverUsername"`,
    copies.map((copy) => copy.id),
  );

  const servers = await loadServers();
  // Keyed by the title: its `dedupKey`, or the item itself without one.
  const titleOf = (id: string, dedupKey: string | null | undefined) => (dedupKey ? `key:${dedupKey}` : `id:${id}`);
  // Titles and shows alike; a copy's plays go to its title and to its show.
  const groups = new Map<string, TitlePlays>();
  const groupsOfCopy = new Map<string, TitlePlays[]>();
  for (const copy of copies) {
    const server = servers.get(copy.serverId);
    const groupKeys = [titleOf(copy.id, copy.dedupKey), ...(copy.seriesKey ? [`show:${copy.seriesKey}`] : [])];
    groupsOfCopy.set(copy.id, groupKeys.map((key) => {
      let group = groups.get(key);
      if (!group) groups.set(key, (group = { servers: [], plays: [] }));
      if (server && copy.enabled && !group.servers.includes(server)) group.servers.push(server);
      return group;
    }));
  }
  for (const play of plays) {
    const server = servers.get(play.serverId);
    if (!server) continue;
    const read: TitlePlay = {
      user: play.user.toLowerCase(),
      at: play.at ? new Date(play.at).toISOString() : null,
      undated: play.undated,
      server,
    };
    for (const group of groupsOfCopy.get(play.mediaItemId) ?? []) group.plays.push(read);
  }

  for (const row of rows) {
    const id = (row as { id?: unknown }).id as string;
    const item = ownOf.get(id);
    const title = item && groups.get(titleOf(id, item.dedupKey));
    if (title) setTitlePlays(row, title, item.seriesKey ? groups.get(`show:${item.seriesKey}`) : undefined);
  }
  return rows;
}

/** Every server, with the names its play history knows and whether that history is complete. */
async function loadServers(): Promise<Map<string, TitleServer>> {
  const [servers, users] = await Promise.all([
    prisma.mediaServer.findMany({ select: { id: true, type: true, watchHistorySyncedAt: true, tracearrServerId: true, tracearrBackfillComplete: true } }),
    prisma.$queryRaw<Array<{ serverId: string; user: string }>>`
      SELECT DISTINCT "mediaServerId" AS "serverId", "serverUsername" AS "user" FROM "WatchHistory"
    `,
  ]);
  const names = new Map<string, Set<string>>(servers.map((s) => [s.id, new Set<string>()]));
  for (const { serverId, user } of users) names.get(serverId)?.add(user.toLowerCase());
  return new Map(servers.map((s) => [s.id, {
    id: s.id,
    type: s.type,
    // The two faults of `checkWatchHistoryCompleteness` (lifecycle/evaluability.ts).
    established: s.watchHistorySyncedAt !== null && (s.tracearrServerId === null || s.tracearrBackfillComplete),
    users: names.get(s.id)!,
  }]));
}
