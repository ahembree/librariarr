-- The rest of what a version's file says about itself, so a rule set can judge
-- the version its own Radarr or Sonarr instance manages on every file criterion.
ALTER TABLE "MediaItemVersion" ADD COLUMN "videoFrameRate" TEXT;
ALTER TABLE "MediaItemVersion" ADD COLUMN "aspectRatio" TEXT;
ALTER TABLE "MediaItemVersion" ADD COLUMN "scanType" TEXT;
ALTER TABLE "MediaItemVersion" ADD COLUMN "audioBitrate" INTEGER;
ALTER TABLE "MediaItemVersion" ADD COLUMN "audioSamplingRate" INTEGER;
ALTER TABLE "MediaItemVersion" ADD COLUMN "streams" JSONB;

-- Versions stored before these columns are read again by the next full sync.
UPDATE "MediaItem" SET "versionCount" = NULL WHERE "versionCount" > 1;
