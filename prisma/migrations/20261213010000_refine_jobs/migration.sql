-- Timed refine jobs (POST /game/cargo/refine).

-- CreateTable
CREATE TABLE "RefineJob" (
    "id" UUID NOT NULL,
    "playerId" UUID NOT NULL,
    "stationId" UUID NOT NULL,
    "systemH3" VARCHAR(15) NOT NULL,
    "yieldBp" INTEGER NOT NULL,
    "inputLots" JSONB NOT NULL,
    "outputLots" JSONB NOT NULL,
    "feeCredits" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readyAt" TIMESTAMP(3) NOT NULL,
    "collectedAt" TIMESTAMP(3),

    CONSTRAINT "RefineJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RefineJob_playerId_collectedAt_idx" ON "RefineJob"("playerId", "collectedAt");

-- AddForeignKey
ALTER TABLE "RefineJob" ADD CONSTRAINT "RefineJob_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
