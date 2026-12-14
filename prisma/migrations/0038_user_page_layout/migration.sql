-- The media-server user page's card layout, shared by every user's page.
ALTER TABLE "AppSettings" ADD COLUMN "userPageLayout" JSONB;
ALTER TABLE "AppSettings" ADD COLUMN "userPageLayoutRevision" INTEGER NOT NULL DEFAULT 0;
