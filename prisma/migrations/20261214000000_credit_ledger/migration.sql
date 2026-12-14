-- One row per credit balance change.

-- CreateTable
CREATE TABLE "CreditLedger" (
    "id" BIGSERIAL NOT NULL,
    "playerId" UUID NOT NULL,
    "amount" INTEGER NOT NULL,
    "balanceAfter" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "referenceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CreditLedger_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CreditLedger_playerId_id_idx" ON "CreditLedger"("playerId", "id");

-- AddForeignKey
ALTER TABLE "CreditLedger" ADD CONSTRAINT "CreditLedger_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Balances from before the ledger have no history: each starts from what the pilot holds now.
INSERT INTO "CreditLedger" ("playerId", "amount", "balanceAfter", "reason")
SELECT "id", "credits", "credits", 'OPENING_BALANCE' FROM "Player" WHERE "credits" <> 0;
