-- The chart and cargo sales of one docking are one job for a crew member's morale and idle streak. New columns only,
-- with defaults: a member with none recorded counts their next sale as the first of its docking.

-- AlterTable
ALTER TABLE "CrewMember" ADD COLUMN "saleDockedAtMs" BIGINT,
ADD COLUMN "saleUsed" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "saleGained" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "saleIdleLoss" INTEGER NOT NULL DEFAULT 0;
