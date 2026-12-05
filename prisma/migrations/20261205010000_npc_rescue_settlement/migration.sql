-- AlterTable
ALTER TABLE "NpcSettlement" ADD COLUMN     "captainXp" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "factionId" TEXT,
ADD COLUMN     "merchantEntityId" UUID,
ADD COLUMN     "merchantHullTier" INTEGER,
ADD COLUMN     "reputationDelta" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "rescueId" UUID;

-- CreateIndex
CREATE UNIQUE INDEX "NpcSettlement_playerId_rescueId_key" ON "NpcSettlement"("playerId", "rescueId");
