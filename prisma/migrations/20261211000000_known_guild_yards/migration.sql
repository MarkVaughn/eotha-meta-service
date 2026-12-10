-- Guild shipyard leads (eotha-contracts 1.48.0): a pilot who learns where a mercenary guild shipyard is, from bought
-- intel or a beaten pirate's mercy plea, keeps the lead for good. New table, one row per (pilot, shipyard). Guarded
-- (IF NOT EXISTS) so it is safe to apply to a database that `prisma db push` already brought up to date.

-- CreateTable
CREATE TABLE IF NOT EXISTS "KnownGuildYard" (
    "id" UUID NOT NULL,
    "playerId" UUID NOT NULL,
    "stationId" TEXT NOT NULL,
    "systemH3" VARCHAR(15) NOT NULL,
    "source" TEXT NOT NULL,
    "sourceRef" TEXT NOT NULL,
    "learnedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KnownGuildYard_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "KnownGuildYard_playerId_stationId_key" ON "KnownGuildYard"("playerId", "stationId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "KnownGuildYard_playerId_learnedAt_idx" ON "KnownGuildYard"("playerId", "learnedAt");

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "KnownGuildYard" ADD CONSTRAINT "KnownGuildYard_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
