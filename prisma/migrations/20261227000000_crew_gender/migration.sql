-- The gender of hired crew, rolled with the name (src/config/crew-names.js). Nullable and not backfilled: rows from before it have none.
ALTER TABLE "CrewMember" ADD COLUMN "gender" TEXT;
