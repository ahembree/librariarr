import { prisma } from "@/lib/db";
import { restartTracearrImportReadout } from "@/lib/sync/tracearr-import-activity";

/**
 * The client a helper below writes through: the shared one, or a transaction's
 * — restore restarts the Tracearr walks inside its own transaction.
 */
type MediaServerDb = Pick<typeof prisma, "mediaServer">;

/**
 * The write half of `MediaServer.watchHistorySyncedAt` — the marker recording
 * whether a server's play history has been ESTABLISHED. Its read half is
 * `checkWatchHistoryCompleteness` in `lifecycle/evaluability.ts`, which refuses
 * to evaluate any play-activity criterion for a server that has none.
 *
 * The marker exists because an EMPTY `WatchHistory` is indistinguishable from
 * "nobody watched anything", and the two demand opposite behaviour. Every
 * play-activity field has a negative form that goes vacuously true against
 * absent evidence — `watchedByUser is not alice` compiles to
 * `watchHistory: { none: … }`, `playCount = 0` and `lastPlayedAt is null` match
 * everything once the denormalized columns were never established. On a DELETE
 * rule set that is the whole library.
 */

/**
 * Record that a sync has established what was played on these servers.
 *
 * Called only after a SUCCESSFUL sync — including one that legitimately finds
 * no plays at all. That case matters: a server nobody watches is a real steady
 * state, and leaving it unmarked would pause its play-activity rules forever. A
 * failed fetch must NOT call this; the history is still unknown.
 */
export async function markWatchHistoryEstablished(serverIds: string[]): Promise<number> {
  if (serverIds.length === 0) return 0;
  const { count } = await prisma.mediaServer.updateMany({
    where: { id: { in: serverIds } },
    data: { watchHistorySyncedAt: new Date() },
  });
  return count;
}

/**
 * Withdraw that record — the server's history is no longer known.
 *
 * **Every path that destroys watch history in bulk has to call this.**
 * `WatchHistory.mediaItem` is a required FK with `onDelete: Cascade`, so the
 * rows are destroyed by more than the obvious
 * route: changing a server's watch-history source (the `/api/servers/[id]` PUT,
 * which deletes them directly), purging a library or a whole media type,
 * disabling a server with `deleteData`, and restoring a backup (which
 * `TRUNCATE`s every table in `TABLE_ORDER` — `MediaItem` and `WatchHistory`
 * included — before re-inserting only what the file holds, so a config-only
 * backup empties both and refills neither).
 *
 * Re-established by the next successful sync, so this pauses play-activity
 * rules rather than disabling them.
 */
export async function invalidateWatchHistoryEvidence(serverIds: string[]): Promise<number> {
  if (serverIds.length === 0) return 0;
  const { count } = await prisma.mediaServer.updateMany({
    where: { id: { in: serverIds }, watchHistorySyncedAt: { not: null } },
    data: { watchHistorySyncedAt: null },
  });
  return count;
}

/**
 * Withdraw it from every server that currently holds no watch history at all.
 *
 * For callers that cannot enumerate the servers they affected — restore being
 * the case that matters, since it truncates the whole database and then
 * re-inserts servers from the backup file, so the surviving ids are not known
 * until afterwards. Asked of the rows rather than of the operation, so it
 * cannot miss a server the operation reached indirectly.
 */
export async function invalidateServersWithoutWatchHistory(): Promise<number> {
  const servers = await prisma.mediaServer.findMany({
    where: { watchHistorySyncedAt: { not: null }, watchHistory: { none: {} } },
    select: { id: true },
  });
  return invalidateWatchHistoryEvidence(servers.map((s) => s.id));
}

/**
 * Restart the Tracearr archive walk for these servers from the newest play.
 *
 * The companion to `invalidateWatchHistoryEvidence` for a Tracearr-mapped
 * server, called from the same bulk-destruction paths (restore through
 * `restartTracearrBackfillWithoutPlays`). Destroying a server's rows does not
 * touch `tracearrBackfillComplete`, and once that is true only the one-hour
 * forward pass runs — so the purged items' plays, which Tracearr still holds,
 * would never be imported again and the items would read as never watched.
 *
 * Moving the resume cursor to now (rather than clearing it) is what restarts
 * the walk from the top while other rows remain: with no cursor the walk
 * resumes below the OLDEST stored row, which after a partial purge is the far
 * end of the archive. It also makes a backfill slice that is running right now
 * discard its own progress write, which expects the cursor it started with.
 * An unfinished forward window is cleared with it: the restarted walk reads
 * everything older than now, which covers it. Servers with no Tracearr mapping
 * are untouched.
 */
export async function restartTracearrBackfill(
  serverIds: string[],
  db: MediaServerDb = prisma,
): Promise<number> {
  if (serverIds.length === 0) return 0;
  const { count } = await db.mediaServer.updateMany({
    where: { id: { in: serverIds }, tracearrServerId: { not: null } },
    data: {
      tracearrBackfillComplete: false,
      tracearrBackfillCursorAt: new Date(),
      tracearrForwardResumeAt: null,
    },
  });
  // The live readout must not count the old walk's slices toward the new one.
  for (const id of serverIds) restartTracearrImportReadout(id);
  return count;
}

/**
 * Restart the Tracearr import of every mapped server that holds no Tracearr
 * plays.
 *
 * For restore, which brings each `MediaServer` row back verbatim — its walk
 * state included — but its plays only when the file holds them (a config-only
 * backup never does). A row saved part-way through the server's first archive
 * walk comes back with `tracearrBackfillComplete` false and a cursor deep in
 * the archive over no rows: the next slice resumes at that cursor and never
 * reads the newer stretch again, and with no rows the forward pass has no
 * watermark to catch up from either. A row saved after the walk finished comes
 * back "complete" over nothing. Either way the state describes rows that are
 * not there, so the walk starts again from the newest play.
 *
 * Asked of the rows, like `invalidateServersWithoutWatchHistory`, and of
 * TRACEARR rows only: a server whose restored history holds them keeps its
 * state, which was saved alongside them, while NATIVE rows say nothing about
 * how far a Tracearr walk got. Takes the restore's transaction so the restored
 * state is never visible un-restarted: a crash before a later restart would
 * strand it for good, and a slice that read it and stored a page would leave
 * the server holding rows, and so never restarted.
 */
export async function restartTracearrBackfillWithoutPlays(
  db: MediaServerDb = prisma,
): Promise<number> {
  const servers = await db.mediaServer.findMany({
    where: { tracearrServerId: { not: null }, watchHistory: { none: { source: "TRACEARR" } } },
    select: { id: true },
  });
  return restartTracearrBackfill(
    servers.map((s) => s.id),
    db,
  );
}
