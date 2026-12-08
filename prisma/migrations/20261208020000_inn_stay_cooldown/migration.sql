-- The inn's cooldown runs from the last paid stay at a dock, not from any shore leave there. A nullable column only:
-- nothing existing changes, and a dock with no recorded stay allows one.

-- AlterTable
ALTER TABLE "CrewShoreLeave" ADD COLUMN "lastInnStayAtMs" BIGINT;
