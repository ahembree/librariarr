-- Data only: read every Tracearr-mapped server's history again, once.
--
-- Earlier versions dropped a Tracearr play whose rating key the server no
-- longer had (media deleted and re-added, or re-matched) unless the play also
-- carried a TMDB/IMDB id, and episodes never matched that way. The importer now
-- follows such a play through Tracearr's media id to the item's current rating
-- key, but a finished archive walk is never read again, so those plays stay
-- missing. Restarting the walk from now (what `restartTracearrBackfill` in
-- src/lib/media/watch-evidence.ts writes) re-reads the whole archive with the
-- current matching. Stored rows are kept: the importer's upsert is
-- non-regressive, so a play already stored is merged, never lowered.
--
-- A walk part-way through is restarted too: the stretch newer than its cursor
-- was read by the earlier matching. Until the walk finishes, play-activity
-- lifecycle rule sets on the server are skipped (`checkWatchHistoryCompleteness`).
-- Settings → System → Data Fixes → "Re-read Tracearr History" does the same on
-- demand. The cursor is written in UTC, as Prisma stores timestamps.
UPDATE "MediaServer"
   SET "tracearrBackfillComplete" = false,
       "tracearrBackfillCursorAt" = (now() AT TIME ZONE 'UTC'),
       "tracearrForwardResumeAt" = NULL
 WHERE "tracearrServerId" IS NOT NULL;
