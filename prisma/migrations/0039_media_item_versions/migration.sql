-- Multiple versions (files) of one media item. The main version stays in the
-- item's own columns; "versionCount" is NULL until a full sync reads the item.
ALTER TABLE "MediaItem" ADD COLUMN "edition" TEXT;
ALTER TABLE "MediaItem" ADD COLUMN "versionCount" INTEGER;
ALTER TABLE "MediaItem" ADD COLUMN "totalFileSize" BIGINT;

CREATE TABLE "MediaItemVersion" (
    "id" TEXT NOT NULL,
    "mediaItemId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "edition" TEXT,
    "name" TEXT,
    "resolution" TEXT,
    "videoWidth" INTEGER,
    "videoHeight" INTEGER,
    "videoCodec" TEXT,
    "videoProfile" TEXT,
    "videoBitDepth" INTEGER,
    "videoBitrate" INTEGER,
    "dynamicRange" TEXT,
    "audioCodec" TEXT,
    "audioProfile" TEXT,
    "audioChannels" INTEGER,
    "container" TEXT,
    "fileSize" BIGINT,
    "filePath" TEXT,
    "duration" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MediaItemVersion_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "MediaItemVersion_mediaItemId_idx" ON "MediaItemVersion"("mediaItemId");
ALTER TABLE "MediaItemVersion" ADD CONSTRAINT "MediaItemVersion_mediaItemId_fkey"
  FOREIGN KEY ("mediaItemId") REFERENCES "MediaItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
