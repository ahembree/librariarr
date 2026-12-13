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
CREATE UNIQUE INDEX "SeriesCast_libraryId_showRatingKey_key" ON "SeriesCast"("libraryId", "showRatingKey");

-- Each index below was measured with EXPLAIN ANALYZE on a synthetic library:
-- 60k movies and 120k episodes of 3k shows, 80k person identities, 1.84M item
-- credits and 60k show credits.

-- A person is read through their identities: the person page and the listings'
-- `personId` filter go person -> identities -> credits. Everything one person
-- is credited on: 66 ms -> 1.0 ms with the two indexes this walk uses.
CREATE INDEX "PersonSource_personId_idx" ON "PersonSource"("personId");
CREATE INDEX "MediaItemCredit_personSourceId_idx" ON "MediaItemCredit"("personSourceId");

-- The same walk for the shows whose own cast a person is in: 12.8 ms -> 0.05 ms.
CREATE INDEX "SeriesCredit_personSourceId_idx" ON "SeriesCredit"("personSourceId");

-- The two credit indexes also serve the cascade from a deleted identity. The
-- cleanup at the end of a full sync deletes every identity no credit names any
-- more, one cascade each: 148 ms -> 0.7 ms per identity, and finding them
-- 120 ms -> 48 ms.

-- "Others with this name" on the person page, by the normalized name:
-- 18 ms -> 0.05 ms.
CREATE INDEX "PersonSource_nameKey_idx" ON "PersonSource"("nameKey");

-- Measured and left out, as no plan gained from them: "PersonSource" by
-- "tmdbId" / "imdbId" (the linking pass joins the whole table once per sync,
-- 13 ms without against 3 ms with) and by "mediaServerId" (one read per sync,
-- 9 ms against 2.5 ms; a server delete scans the table once), and "SeriesCast"
-- by "seriesKey" (a few thousand rows: 0.25 ms against 0.48 ms for a lookup,
-- 36 ms against 39 ms for the shows-without-a-cast count).

ALTER TABLE "PersonSource" ADD CONSTRAINT "PersonSource_personId_fkey" FOREIGN KEY ("personId") REFERENCES "Person"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PersonSource" ADD CONSTRAINT "PersonSource_mediaServerId_fkey" FOREIGN KEY ("mediaServerId") REFERENCES "MediaServer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MediaItemCredit" ADD CONSTRAINT "MediaItemCredit_mediaItemId_fkey" FOREIGN KEY ("mediaItemId") REFERENCES "MediaItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MediaItemCredit" ADD CONSTRAINT "MediaItemCredit_personSourceId_fkey" FOREIGN KEY ("personSourceId") REFERENCES "PersonSource"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SeriesCast" ADD CONSTRAINT "SeriesCast_libraryId_fkey" FOREIGN KEY ("libraryId") REFERENCES "Library"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SeriesCredit" ADD CONSTRAINT "SeriesCredit_seriesCastId_fkey" FOREIGN KEY ("seriesCastId") REFERENCES "SeriesCast"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SeriesCredit" ADD CONSTRAINT "SeriesCredit_personSourceId_fkey" FOREIGN KEY ("personSourceId") REFERENCES "PersonSource"("id") ON DELETE CASCADE ON UPDATE CASCADE;
