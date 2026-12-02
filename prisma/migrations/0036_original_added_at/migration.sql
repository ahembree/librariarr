-- Preserve an item's original date added across file replacements. Both
-- switches are off by default.
ALTER TABLE "AppSettings" ADD COLUMN "preserveOriginalAddedAt" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "AppSettings" ADD COLUMN "restorePlexAddedAt" BOOLEAN NOT NULL DEFAULT false;

-- The earliest date added seen per library item (by dedupKey), kept past the
-- item's own row so a replacement under a new rating key inherits it;
-- "forgottenAt" tombstones media a lifecycle action deleted on purpose.
CREATE TABLE "OriginalAddedAt" (
    "id" TEXT NOT NULL,
    "libraryId" TEXT NOT NULL,
    "dedupKey" TEXT NOT NULL,
    "addedAt" TIMESTAMP(3) NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL,
    "forgottenAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OriginalAddedAt_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "OriginalAddedAt_libraryId_dedupKey_key" ON "OriginalAddedAt"("libraryId", "dedupKey");
ALTER TABLE "OriginalAddedAt" ADD CONSTRAINT "OriginalAddedAt_libraryId_fkey"
  FOREIGN KEY ("libraryId") REFERENCES "Library"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Catch-up: schema changes that went in without a migration (deletion stats,
-- commit 22960897; MediaItem filter indexes, commit 2719c590). Every existing
-- install already has them — the entrypoint's `db push` added them — so each
-- statement is a no-op there and only fills in a database built from
-- migrations alone. CI now fails when the migrations and the schema differ.
ALTER TABLE "AppSettings" ADD COLUMN IF NOT EXISTS "deletionStatsResetAt" TIMESTAMP(3);
ALTER TABLE "LifecycleAction" ADD COLUMN IF NOT EXISTS "deletedBytes" BIGINT;
CREATE INDEX IF NOT EXISTS "MediaItem_contentRating_type_idx" ON "MediaItem"("contentRating", "type");
CREATE INDEX IF NOT EXISTS "MediaItem_studio_type_idx" ON "MediaItem"("studio", "type");
CREATE INDEX IF NOT EXISTS "MediaItem_videoCodec_type_idx" ON "MediaItem"("videoCodec", "type");
CREATE INDEX IF NOT EXISTS "MediaItem_audioCodec_type_idx" ON "MediaItem"("audioCodec", "type");
CREATE INDEX IF NOT EXISTS "MediaItem_dynamicRange_type_idx" ON "MediaItem"("dynamicRange", "type");
CREATE INDEX IF NOT EXISTS "MediaItem_container_type_idx" ON "MediaItem"("container", "type");
CREATE INDEX IF NOT EXISTS "MediaItem_originallyAvailableAt_idx" ON "MediaItem"("originallyAvailableAt");
CREATE INDEX IF NOT EXISTS "MediaItem_year_type_idx" ON "MediaItem"("year", "type");
CREATE INDEX IF NOT EXISTS "MediaItem_isWatchlisted_type_idx" ON "MediaItem"("isWatchlisted", "type");
