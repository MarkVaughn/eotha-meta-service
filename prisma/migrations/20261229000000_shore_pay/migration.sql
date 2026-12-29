-- Shore pay's cooldown runs from the last shore pay at a dock. A nullable column only: nothing existing changes, and a
-- dock with no recorded shore pay allows one.

-- AlterTable
ALTER TABLE "CrewShoreLeave" ADD COLUMN "lastShorePayAtMs" BIGINT;
