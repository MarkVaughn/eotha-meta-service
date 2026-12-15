-- Harvester wear claims settled, once per pilot and nonce.

-- CreateTable
CREATE TABLE "HarvesterWearLedger" (
    "id" UUID NOT NULL,
    "pilotId" UUID NOT NULL,
    "nonce" TEXT NOT NULL,
    "wearPct" INTEGER NOT NULL,
    "healthBefore" INTEGER NOT NULL,
    "healthAfter" INTEGER NOT NULL,
    "issuedAtMs" BIGINT NOT NULL,
    "authorityRevision" BIGINT NOT NULL DEFAULT 0,
    "settledAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HarvesterWearLedger_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "HarvesterWearLedger_pilotId_nonce_key" ON "HarvesterWearLedger"("pilotId", "nonce");

-- AddForeignKey
ALTER TABLE "HarvesterWearLedger" ADD CONSTRAINT "HarvesterWearLedger_pilotId_fkey" FOREIGN KEY ("pilotId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
