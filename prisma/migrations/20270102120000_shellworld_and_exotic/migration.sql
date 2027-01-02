-- The shellworld and the exotic grade (eotha-contracts 1.88.0): the pilot's weekly runs, the exotic blueprints they
-- hold, and the journal line of a trail claim. New tables and one new column; existing trail records carry no line.
-- Guarded (IF NOT EXISTS) so it is safe to apply to a database that `prisma db push` already brought up to date.

-- AlterTable
ALTER TABLE "MegastructureTrailRecord" ADD COLUMN IF NOT EXISTS "text" TEXT NOT NULL DEFAULT '';

-- CreateTable
CREATE TABLE IF NOT EXISTS "ShellworldRun" (
    "playerId" UUID NOT NULL,
    "week" INTEGER NOT NULL,
    "regionH3" VARCHAR(15) NOT NULL,
    "runId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3),
    "settledAt" TIMESTAMP(3),
    "claimNonceHex" TEXT,
    "shellsCleared" INTEGER,
    "end" INTEGER,
    "firstCore" BOOLEAN NOT NULL DEFAULT false,
    "blueprintsAwarded" INTEGER NOT NULL DEFAULT 0,
    "blueprintsHeld" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShellworldRun_pkey" PRIMARY KEY ("playerId","week","regionH3")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "ShellworldPilot" (
    "playerId" UUID NOT NULL,
    "blueprints" INTEGER NOT NULL DEFAULT 0,
    "coreClearedAt" TIMESTAMP(3),

    CONSTRAINT "ShellworldPilot_pkey" PRIMARY KEY ("playerId")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "ShellworldRun_runId_key" ON "ShellworldRun"("runId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "ShellworldRun_claimNonceHex_key" ON "ShellworldRun"("claimNonceHex");

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "ShellworldRun" ADD CONSTRAINT "ShellworldRun_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "ShellworldPilot" ADD CONSTRAINT "ShellworldPilot_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
