-- The Long Table (eotha-contracts 1.89.0): each pilot's latest hand of the casino's card table. One new table. Guarded
-- (IF NOT EXISTS) so it is safe to apply to a database that `prisma db push` already brought up to date.

-- CreateTable
CREATE TABLE IF NOT EXISTS "LongTableHand" (
    "playerId" UUID NOT NULL,
    "handId" UUID NOT NULL,
    "dealtDay" INTEGER NOT NULL,
    "seed" TEXT NOT NULL,
    "state" JSONB NOT NULL,

    CONSTRAINT "LongTableHand_pkey" PRIMARY KEY ("playerId")
);

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "LongTableHand" ADD CONSTRAINT "LongTableHand_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
