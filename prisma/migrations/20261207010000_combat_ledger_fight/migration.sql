-- One settlement per pilot and fight (combat_id): a second claim for a fight already settled, signed again with a
-- fresh nonce by an engine restarted after a crash, is answered with the first settlement.

-- AlterTable
ALTER TABLE "CombatLedger" ADD COLUMN     "combatId" TEXT;

-- Backfill from each settled summary, which has always recorded its fight. Where a fight was already settled twice,
-- only the earliest settlement holds it; the later rows keep a null combatId and every other column as they were.
UPDATE "CombatLedger" AS l
SET "combatId" = l."summaryJson"->>'combatId'
WHERE l."summaryJson"->>'combatId' IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "CombatLedger" AS e
    WHERE e."pilotId" = l."pilotId"
      AND e."summaryJson"->>'combatId' = l."summaryJson"->>'combatId'
      AND (e."settledAt", e."nonce") < (l."settledAt", l."nonce")
  );

-- CreateIndex
CREATE UNIQUE INDEX "CombatLedger_pilotId_combatId_key" ON "CombatLedger"("pilotId", "combatId");
