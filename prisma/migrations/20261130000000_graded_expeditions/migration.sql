-- Graded expedition outcomes (eotha-contracts 1.22.0): each crew member's base luck, the lookup of a pilot's last
-- expedition result, one ExpeditionRefusal per authentic AwayTeamClaim that can never be settled and one DepartedCrew
-- per crew member permanently removed. Guarded so it is
-- safe to apply to a database that `prisma db push` already brought up to date.

-- AlterTable: luck, 1 to 100 with 50 average. Crew hired before luck existed are seeded once, when this migration adds
-- the column: 50 moved by the difference of two draws of 0 to 8 taken from the member's id, the spread a new candidate
-- is rolled with (CREW_LUCK_DEVIATION, src/config/crew.js). A database that already has the column keeps its values.
DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'CrewMember' AND column_name = 'luck'
    ) THEN
        ALTER TABLE "CrewMember" ADD COLUMN "luck" INTEGER NOT NULL DEFAULT 50;
        UPDATE "CrewMember"
        SET "luck" = 50
            + mod(abs(hashtext("id"::text || ':luck_up')::bigint), 9)::int
            - mod(abs(hashtext("id"::text || ':luck_down')::bigint), 9)::int;
    END IF;
END $$;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ExpeditionRecord_playerId_completedAt_idx" ON "ExpeditionRecord"("playerId", "completedAt");

-- CreateTable
CREATE TABLE IF NOT EXISTS "ExpeditionRefusal" (
    "id" UUID NOT NULL,
    "playerId" UUID NOT NULL,
    "nonceHex" TEXT NOT NULL,
    "problem" TEXT NOT NULL,
    "completedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExpeditionRefusal_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "ExpeditionRefusal_nonceHex_key" ON "ExpeditionRefusal"("nonceHex");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ExpeditionRefusal_playerId_completedAt_idx" ON "ExpeditionRefusal"("playerId", "completedAt");

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "ExpeditionRefusal" ADD CONSTRAINT "ExpeditionRefusal_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- CreateTable
CREATE TABLE IF NOT EXISTS "DepartedCrew" (
    "crewId" TEXT NOT NULL,
    "playerId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DepartedCrew_pkey" PRIMARY KEY ("crewId")
);

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "DepartedCrew" ADD CONSTRAINT "DepartedCrew_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
