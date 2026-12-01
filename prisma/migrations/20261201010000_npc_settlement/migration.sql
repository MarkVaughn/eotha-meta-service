-- CreateTable
CREATE TABLE "NpcSettlement" (
    "id" UUID NOT NULL,
    "playerId" UUID NOT NULL,
    "nonce" BYTEA NOT NULL,
    "kind" TEXT NOT NULL,
    "encounterId" UUID,
    "systemH3" VARCHAR(15) NOT NULL,
    "amountCredits" INTEGER NOT NULL,
    "crewShareCredits" INTEGER NOT NULL DEFAULT 0,
    "tradeId" UUID,
    "leaseId" UUID,
    "seq" BIGINT,
    "items" JSONB,
    "settledAtMs" BIGINT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NpcSettlement_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "NpcSettlement_nonce_key" ON "NpcSettlement"("nonce");

-- CreateIndex
CREATE INDEX "NpcSettlement_playerId_createdAt_idx" ON "NpcSettlement"("playerId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "NpcSettlement_playerId_encounterId_key" ON "NpcSettlement"("playerId", "encounterId");

-- AddForeignKey
ALTER TABLE "NpcSettlement" ADD CONSTRAINT "NpcSettlement_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
