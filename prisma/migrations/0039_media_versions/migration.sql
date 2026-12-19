-- Every version, part and stream of an item, and the rest of its server
-- metadata (src/lib/sync/media-versions.ts, src/lib/sync/item-extras.ts).
-- MediaStream.mediaItemId becomes optional: only the item's own streams (first
-- version, first part) carry it; every other stream belongs to its part alone.

-- AlterTable
ALTER TABLE "MediaItem" ADD COLUMN     "bannerUrl" TEXT,
ADD COLUMN     "childCount" INTEGER,
ADD COLUMN     "compositeUrl" TEXT,
ADD COLUMN     "guid" TEXT,
ADD COLUMN     "heroUrl" TEXT,
ADD COLUMN     "images" JSONB,
ADD COLUMN     "leafCount" INTEGER,
ADD COLUMN     "parentArtUrl" TEXT,
ADD COLUMN     "parentHeroUrl" TEXT,
ADD COLUMN     "parentThemeUrl" TEXT,
ADD COLUMN     "primaryExtraKey" TEXT,
ADD COLUMN     "ratings" JSONB,
ADD COLUMN     "seasonHeroUrl" TEXT,
ADD COLUMN     "skipChildren" BOOLEAN,
ADD COLUMN     "skipParent" BOOLEAN,
ADD COLUMN     "subtype" TEXT,
ADD COLUMN     "tagDetails" JSONB,
ADD COLUMN     "themeUrl" TEXT,
ADD COLUMN     "viewedLeafCount" INTEGER;

-- AlterTable
ALTER TABLE "MediaStream" ADD COLUMN     "anamorphic" TEXT,
ADD COLUMN     "audioSpatialFormat" TEXT,
ADD COLUMN     "canAutoSync" BOOLEAN,
ADD COLUMN     "chromaLocation" TEXT,
ADD COLUMN     "codedHeight" INTEGER,
ADD COLUMN     "codedWidth" INTEGER,
ADD COLUMN     "colorSpace" TEXT,
ADD COLUMN     "colorTrc" TEXT,
ADD COLUMN     "doviBlCompatId" INTEGER,
ADD COLUMN     "doviBlPresent" BOOLEAN,
ADD COLUMN     "doviElPresent" BOOLEAN,
ADD COLUMN     "doviLevel" INTEGER,
ADD COLUMN     "doviPresent" BOOLEAN,
ADD COLUMN     "doviProfile" INTEGER,
ADD COLUMN     "doviRpuPresent" BOOLEAN,
ADD COLUMN     "doviVersion" TEXT,
ADD COLUMN     "hasScalingMatrix" BOOLEAN,
ADD COLUMN     "hdr10PlusPresent" BOOLEAN,
ADD COLUMN     "headerCompression" TEXT,
ADD COLUMN     "key" TEXT,
ADD COLUMN     "level" DOUBLE PRECISION,
ADD COLUMN     "mediaPartId" TEXT,
ADD COLUMN     "pixelFormat" TEXT,
ADD COLUMN     "refFrames" INTEGER,
ADD COLUMN     "selected" BOOLEAN,
ADD COLUMN     "serverStreamId" TEXT,
ADD COLUMN     "streamIdentifier" INTEGER,
ADD COLUMN     "title" TEXT,
ADD COLUMN     "videoRange" TEXT,
ADD COLUMN     "videoResolution" TEXT,
ALTER COLUMN "mediaItemId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "RadarrInstance" ADD COLUMN "pathMappings" JSONB;

-- CreateTable
CREATE TABLE "MediaVersion" (
    "id" TEXT NOT NULL,
    "mediaItemId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "serverMediaId" TEXT,
    "name" TEXT,
    "duration" INTEGER,
    "bitrate" INTEGER,
    "width" INTEGER,
    "height" INTEGER,
    "aspectRatio" DOUBLE PRECISION,
    "resolution" TEXT,
    "videoCodec" TEXT,
    "videoResolution" TEXT,
    "videoProfile" TEXT,
    "videoFrameRate" TEXT,
    "audioCodec" TEXT,
    "audioChannels" INTEGER,
    "audioProfile" TEXT,
    "container" TEXT,
    "has64bitOffsets" BOOLEAN,
    "hasVoiceActivity" BOOLEAN,
    "optimizedForStreaming" BOOLEAN,
    "dynamicRange" TEXT,
    "itemColumns" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MediaVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MediaPart" (
    "id" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "serverPartId" TEXT,
    "key" TEXT,
    "file" TEXT,
    "size" BIGINT,
    "duration" INTEGER,
    "container" TEXT,
    "has64bitOffsets" BOOLEAN,
    "optimizedForStreaming" BOOLEAN,
    "audioProfile" TEXT,
    "videoProfile" TEXT,
    "hasThumbnail" TEXT,
    "indexes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MediaPart_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MediaVersion_mediaItemId_position_key" ON "MediaVersion"("mediaItemId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "MediaPart_versionId_position_key" ON "MediaPart"("versionId", "position");

-- CreateIndex
CREATE INDEX "MediaStream_mediaPartId_idx" ON "MediaStream"("mediaPartId");

-- AddForeignKey
ALTER TABLE "MediaVersion" ADD CONSTRAINT "MediaVersion_mediaItemId_fkey" FOREIGN KEY ("mediaItemId") REFERENCES "MediaItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MediaPart" ADD CONSTRAINT "MediaPart_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "MediaVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MediaStream" ADD CONSTRAINT "MediaStream_mediaPartId_fkey" FOREIGN KEY ("mediaPartId") REFERENCES "MediaPart"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A full sync re-reads an item only when the server reports it changed: clear
-- the watermark so the next one stores the versions and metadata of every
-- item already synced.
UPDATE "MediaItem" SET "serverUpdatedAt" = NULL;
