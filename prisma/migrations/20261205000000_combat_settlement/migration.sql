-- AlterTable
ALTER TABLE "Spaceship" ADD COLUMN     "enginesOfflineStartedAt" TIMESTAMP(3),
ADD COLUMN     "enginesOfflineUntil" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "CombatLedger" (
    "nonce" TEXT NOT NULL,
    "pilotId" UUID NOT NULL,
    "outcome" INTEGER NOT NULL,
    "settledAt" TIMESTAMP(3) NOT NULL,
    "authorityRevision" BIGINT NOT NULL DEFAULT 0,
    "enginesOfflineUntilMs" BIGINT NOT NULL DEFAULT 0,
    "summaryJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CombatLedger_pkey" PRIMARY KEY ("nonce")
);

-- CreateIndex
CREATE INDEX "CombatLedger_pilotId_settledAt_idx" ON "CombatLedger"("pilotId", "settledAt");

-- AddForeignKey
ALTER TABLE "CombatLedger" ADD CONSTRAINT "CombatLedger_pilotId_fkey" FOREIGN KEY ("pilotId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
