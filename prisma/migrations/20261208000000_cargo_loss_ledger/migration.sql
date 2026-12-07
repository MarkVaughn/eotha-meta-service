-- Engine-delivered cargo losses (eotha-contracts 1.39.0 CargoLossClaim). A new table only: nothing existing changes.

-- CreateTable
CREATE TABLE "CargoLossLedger" (
    "id" UUID NOT NULL,
    "pilotId" UUID NOT NULL,
    "nonce" TEXT NOT NULL,
    "causeId" TEXT NOT NULL,
    "cause" INTEGER NOT NULL,
    "claimLeaseId" TEXT NOT NULL,
    "claimSeq" BIGINT NOT NULL,
    "holdOutcome" TEXT NOT NULL,
    "leaseId" UUID,
    "lotsTaken" JSONB NOT NULL,
    "occurredAtMs" BIGINT NOT NULL,
    "authorityRevision" BIGINT NOT NULL DEFAULT 0,
    "settledAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CargoLossLedger_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CargoLossLedger_pilotId_nonce_key" ON "CargoLossLedger"("pilotId", "nonce");

-- CreateIndex
CREATE UNIQUE INDEX "CargoLossLedger_pilotId_causeId_key" ON "CargoLossLedger"("pilotId", "causeId");

-- AddForeignKey
ALTER TABLE "CargoLossLedger" ADD CONSTRAINT "CargoLossLedger_pilotId_fkey" FOREIGN KEY ("pilotId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
