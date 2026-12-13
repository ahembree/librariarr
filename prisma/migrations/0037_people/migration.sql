-- People: cast, directors and writers as rows the app can look up by person.
--
-- `MediaItem.roles` / `directors` / `writers` keep the names for display, but
-- hold no identity: two people who share a name cannot be told apart there.
-- These tables store the id each media server gives a person (`PersonSource`),
-- group the ids that are one person (`Person`, written by
-- `recomputePersonLinks`), and credit them on items (`MediaItemCredit`) and on
-- whole shows (`SeriesCast` / `SeriesCredit`: episodes are the only stored rows
-- of a series, and a show's cast belongs to none of them).
--
-- Nothing is backfilled: the stored JSON has no ids. A row's credits are
-- written the next time a full sync reads it, which `creditsSyncedAt` records.
-- A Plex sync re-reads every row still NULL there whatever its
-- `serverUpdatedAt` (Jellyfin and Emby rewrite every row on every full sync).

CREATE TYPE "CreditKind" AS ENUM ('ACTOR', 'DIRECTOR', 'WRITER');

ALTER TABLE "MediaItem" ADD COLUMN "creditsSyncedAt" TIMESTAMP(3);

CREATE TABLE "Person" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Person_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PersonSource" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "personId" TEXT NOT NULL,
    "mediaServerId" TEXT,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "tmdbId" TEXT,
    "imdbId" TEXT,
    "externalIdsCheckedAt" TIMESTAMP(3),
    "thumb" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PersonSource_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "MediaItemCredit" (
    "mediaItemId" TEXT NOT NULL,
    "kind" "CreditKind" NOT NULL,
    "position" INTEGER NOT NULL,
    "personSourceId" TEXT NOT NULL,
    "character" TEXT,

    CONSTRAINT "MediaItemCredit_pkey" PRIMARY KEY ("mediaItemId","kind","position")
);

CREATE TABLE "SeriesCast" (
    "id" TEXT NOT NULL,
    "libraryId" TEXT NOT NULL,
    "showRatingKey" TEXT NOT NULL,
    "seriesKey" TEXT NOT NULL,
    "serverUpdatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SeriesCast_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SeriesCredit" (
    "seriesCastId" TEXT NOT NULL,
    "kind" "CreditKind" NOT NULL,
    "position" INTEGER NOT NULL,
    "personSourceId" TEXT NOT NULL,
    "character" TEXT,

    CONSTRAINT "SeriesCredit_pkey" PRIMARY KEY ("seriesCastId","kind","position")
);

CREATE UNIQUE INDEX "PersonSource_key_key" ON "PersonSource"("key");
CREATE INDEX "PersonSource_personId_idx" ON "PersonSource"("personId");
CREATE INDEX "PersonSource_nameKey_idx" ON "PersonSource"("nameKey");
CREATE INDEX "PersonSource_tmdbId_idx" ON "PersonSource"("tmdbId");
CREATE INDEX "PersonSource_imdbId_idx" ON "PersonSource"("imdbId");
CREATE INDEX "PersonSource_mediaServerId_idx" ON "PersonSource"("mediaServerId");
CREATE INDEX "MediaItemCredit_personSourceId_idx" ON "MediaItemCredit"("personSourceId");
CREATE INDEX "SeriesCast_seriesKey_idx" ON "SeriesCast"("seriesKey");
CREATE UNIQUE INDEX "SeriesCast_libraryId_showRatingKey_key" ON "SeriesCast"("libraryId", "showRatingKey");
CREATE INDEX "SeriesCredit_personSourceId_idx" ON "SeriesCredit"("personSourceId");

ALTER TABLE "PersonSource" ADD CONSTRAINT "PersonSource_personId_fkey" FOREIGN KEY ("personId") REFERENCES "Person"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PersonSource" ADD CONSTRAINT "PersonSource_mediaServerId_fkey" FOREIGN KEY ("mediaServerId") REFERENCES "MediaServer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MediaItemCredit" ADD CONSTRAINT "MediaItemCredit_mediaItemId_fkey" FOREIGN KEY ("mediaItemId") REFERENCES "MediaItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MediaItemCredit" ADD CONSTRAINT "MediaItemCredit_personSourceId_fkey" FOREIGN KEY ("personSourceId") REFERENCES "PersonSource"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SeriesCast" ADD CONSTRAINT "SeriesCast_libraryId_fkey" FOREIGN KEY ("libraryId") REFERENCES "Library"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SeriesCredit" ADD CONSTRAINT "SeriesCredit_seriesCastId_fkey" FOREIGN KEY ("seriesCastId") REFERENCES "SeriesCast"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SeriesCredit" ADD CONSTRAINT "SeriesCredit_personSourceId_fkey" FOREIGN KEY ("personSourceId") REFERENCES "PersonSource"("id") ON DELETE CASCADE ON UPDATE CASCADE;
