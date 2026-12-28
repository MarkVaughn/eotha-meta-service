-- The home faction of the crew member a captain was promoted from, which the LOYALIST quirk reads. Nullable and not
-- backfilled: a captain promoted before this, like any captain not promoted from the crew, has none.
ALTER TABLE "Captain" ADD COLUMN "homeFactionId" TEXT;
ALTER TABLE "RetiredCaptain" ADD COLUMN "homeFactionId" TEXT;
