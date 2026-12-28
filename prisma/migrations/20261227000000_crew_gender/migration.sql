-- The gender of hired crew, rolled with the name (src/config/crew-names.js). A promoted crew member keeps it as a
-- captain, and as a retired one. Nullable and not backfilled: rows from before it have none.
ALTER TABLE "CrewMember" ADD COLUMN "gender" TEXT;
ALTER TABLE "Captain" ADD COLUMN "gender" TEXT;
ALTER TABLE "RetiredCaptain" ADD COLUMN "gender" TEXT;
