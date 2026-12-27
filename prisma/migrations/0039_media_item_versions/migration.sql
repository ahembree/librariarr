-- Multiple versions (files) of one media item. The main version stays in the
-- item's own columns; "versionCount" is NULL until a full sync reads the item.
ALTER TABLE "MediaItem" ADD COLUMN "edition" TEXT;
ALTER TABLE "MediaItem" ADD COLUMN "versionCount" INTEGER;
ALTER TABLE "MediaItem" ADD COLUMN "totalFileSize" BIGINT;

-- Every fact a rule can read about a version's file, its tracks ("streams")
-- included, so a rule set can judge the version its own Radarr or Sonarr
-- instance manages.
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
    "videoFrameRate" TEXT,
    "videoBitDepth" INTEGER,
    "videoBitrate" INTEGER,
    "aspectRatio" TEXT,
    "scanType" TEXT,
    "dynamicRange" TEXT,
    "audioCodec" TEXT,
    "audioProfile" TEXT,
    "audioChannels" INTEGER,
    "audioBitrate" INTEGER,
    "audioSamplingRate" INTEGER,
    "container" TEXT,
    "fileSize" BIGINT,
    "filePath" TEXT,
    "duration" INTEGER,
    "streams" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MediaItemVersion_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "MediaItemVersion_mediaItemId_idx" ON "MediaItemVersion"("mediaItemId");
ALTER TABLE "MediaItemVersion" ADD CONSTRAINT "MediaItemVersion_mediaItemId_fkey"
  FOREIGN KEY ("mediaItemId") REFERENCES "MediaItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
