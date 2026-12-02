-- Preserve an item's original date added across file replacements. Both
-- switches are off by default.
ALTER TABLE "AppSettings" ADD COLUMN "preserveOriginalAddedAt" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "AppSettings" ADD COLUMN "restorePlexAddedAt" BOOLEAN NOT NULL DEFAULT false;

-- The earliest date added seen per library item (by dedupKey), kept past the
-- item's own row so a replacement under a new rating key inherits it.
CREATE TABLE "OriginalAddedAt" (
    "id" TEXT NOT NULL,
    "libraryId" TEXT NOT NULL,
    "dedupKey" TEXT NOT NULL,
    "addedAt" TIMESTAMP(3) NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OriginalAddedAt_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "OriginalAddedAt_libraryId_dedupKey_key" ON "OriginalAddedAt"("libraryId", "dedupKey");
ALTER TABLE "OriginalAddedAt" ADD CONSTRAINT "OriginalAddedAt_libraryId_fkey"
  FOREIGN KEY ("libraryId") REFERENCES "Library"("id") ON DELETE CASCADE ON UPDATE CASCADE;
