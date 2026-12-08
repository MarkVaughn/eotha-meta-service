-- Engine-delivered faction patrol penalties (eotha-contracts 1.43.0 PatrolFineClaim). A new table only: nothing existing changes.

-- CreateTable
CREATE TABLE "PatrolFineLedger" (
    "id" UUID NOT NULL,
    "pilotId" UUID NOT NULL,
    "nonce" TEXT NOT NULL,
    "systemH3" VARCHAR(15) NOT NULL,
    "factionId" TEXT NOT NULL,
    "reason" INTEGER NOT NULL,
    "fineCredits" INTEGER NOT NULL,
    "chargedCredits" INTEGER NOT NULL,
    "reputationChange" INTEGER NOT NULL,
    "issuedAtMs" BIGINT NOT NULL,
    "authorityRevision" BIGINT NOT NULL DEFAULT 0,
    "settledAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PatrolFineLedger_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PatrolFineLedger_pilotId_nonce_key" ON "PatrolFineLedger"("pilotId", "nonce");

-- AddForeignKey
ALTER TABLE "PatrolFineLedger" ADD CONSTRAINT "PatrolFineLedger_pilotId_fkey" FOREIGN KEY ("pilotId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
