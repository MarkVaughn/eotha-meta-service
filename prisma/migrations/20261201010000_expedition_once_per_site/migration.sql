-- An expedition site is landed once per pilot. Existing ExpeditionRecord rows keep a NULL "oncePerSite" and are left as
-- they are, repeats of a site included: NULLs never collide in a unique index. Guarded so it is safe to apply to a
-- database that `prisma db push` already brought up to date.

-- AlterTable
ALTER TABLE "ExpeditionRecord" ADD COLUMN IF NOT EXISTS "oncePerSite" BOOLEAN;

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "ExpeditionRecord_once_per_site_key" ON "ExpeditionRecord"("playerId", "systemH3", "planetId", "siteNodeH3", "oncePerSite");
