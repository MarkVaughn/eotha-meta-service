-- The pay-after-docking berth path is removed: a guild shipyard berth is bought only with the yard's hail receipt, before
-- docking. Drops the legacy BerthPayment table, the permits backfilled from it (the only ones with an empty
-- `systemH3`, which the engine never saw and which only covered the gate here) and `coversDockedAtMs`, the docking a
-- permit bought while docked was for. Guarded (IF EXISTS) so it is safe to apply to a database that `prisma db push`
-- already brought up to date.

-- Backfilled permits. Any BerthPermitRedemption the removed docked-receipt path recorded against one is cascade-deleted
-- with it.
DELETE FROM "BerthPermit" WHERE "systemH3" = '';

-- AlterTable
ALTER TABLE "BerthPermit" DROP COLUMN IF EXISTS "coversDockedAtMs";

-- DropTable (its indexes and foreign key go with it)
DROP TABLE IF EXISTS "BerthPayment";
