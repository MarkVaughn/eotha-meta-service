-- The guild shipyard's berth fee: one row per docking a pilot paid for. A new table only; nothing existing changes.
-- Guarded (IF NOT EXISTS) so it is safe to apply to a database that `prisma db push` already brought up to date.

-- CreateTable
CREATE TABLE IF NOT EXISTS "BerthPayment" (
    "id" UUID NOT NULL,
    "playerId" UUID NOT NULL,
    "stationId" TEXT NOT NULL,
    "dockedAtMs" BIGINT NOT NULL,
    "feeCredits" INTEGER NOT NULL,
    "paidAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BerthPayment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "BerthPayment_playerId_stationId_dockedAtMs_key" ON "BerthPayment"("playerId", "stationId", "dockedAtMs");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "BerthPayment_playerId_stationId_paidAt_idx" ON "BerthPayment"("playerId", "stationId", "paidAt");

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "BerthPayment" ADD CONSTRAINT "BerthPayment_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
