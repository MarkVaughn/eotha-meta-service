-- Megastructure trails and the casino ringworld (eotha-contracts 1.87.0): the trails and their applied claims, the race
-- tickets, the day's prizes, grand leave and the collector, the house's loan and the hail receipts that repaid it, and on
-- a settled fight the bounty it captured. New tables and one new column; existing fights name no bounty. Guarded
-- (IF NOT EXISTS) so it is safe to apply to a database that `prisma db push` already brought up to date.

-- AlterTable
ALTER TABLE "CombatLedger" ADD COLUMN IF NOT EXISTS "bountyMissionId" TEXT;

-- CreateTable
CREATE TABLE IF NOT EXISTS "MegastructureTrail" (
    "playerId" UUID NOT NULL,
    "regionH3" VARCHAR(15) NOT NULL,
    "kind" INTEGER NOT NULL,
    "firstClueAtMs" BIGINT,
    "foundAtMs" BIGINT,
    "rewardCredits" INTEGER NOT NULL DEFAULT 0,
    "rewardCaptainXp" INTEGER NOT NULL DEFAULT 0,
    "rewardedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MegastructureTrail_pkey" PRIMARY KEY ("playerId","regionH3")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "MegastructureTrailRecord" (
    "playerId" UUID NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "regionH3" VARCHAR(15) NOT NULL,
    "event" INTEGER NOT NULL,
    "issuedAtMs" BIGINT NOT NULL,
    "cellH3" VARCHAR(15),
    "systemH3" VARCHAR(15),
    "bearingSystemH3" VARCHAR(15),
    "bearingLatitude" DOUBLE PRECISION,
    "bearingLongitude" DOUBLE PRECISION,
    "bearingDeg" DOUBLE PRECISION,
    "evidenceChancePct" INTEGER NOT NULL DEFAULT 0,
    "evidenceGuaranteedTry" INTEGER NOT NULL DEFAULT 0,
    "creditsAwarded" INTEGER NOT NULL DEFAULT 0,
    "captainXpAwarded" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MegastructureTrailRecord_pkey" PRIMARY KEY ("playerId","sourceKey")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "CasinoRaceTicket" (
    "id" UUID NOT NULL,
    "playerId" UUID NOT NULL,
    "nonce" BYTEA NOT NULL,
    "stationId" TEXT NOT NULL,
    "systemH3" VARCHAR(15) NOT NULL,
    "entryFeeCredits" INTEGER NOT NULL,
    "prizeCredits" INTEGER NOT NULL,
    "targetMs" INTEGER NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "settledAt" TIMESTAMP(3),
    "outcome" INTEGER,
    "paidCredits" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "CasinoRaceTicket_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "CasinoPrizeDay" (
    "playerId" UUID NOT NULL,
    "day" INTEGER NOT NULL,
    "paidCredits" INTEGER NOT NULL,

    CONSTRAINT "CasinoPrizeDay_pkey" PRIMARY KEY ("playerId","day")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "CasinoPilot" (
    "playerId" UUID NOT NULL,
    "leaveDay" INTEGER,
    "leaveDockedAtMs" BIGINT,
    "collectorCameAtMs" BIGINT,

    CONSTRAINT "CasinoPilot_pkey" PRIMARY KEY ("playerId")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "CasinoLoan" (
    "playerId" UUID NOT NULL,
    "amountCredits" INTEGER NOT NULL,
    "takenAt" TIMESTAMP(3) NOT NULL,
    "dueAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CasinoLoan_pkey" PRIMARY KEY ("playerId")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "CasinoLoanHail" (
    "playerId" UUID NOT NULL,
    "nonce" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CasinoLoanHail_pkey" PRIMARY KEY ("playerId","nonce")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "MegastructureTrailRecord_playerId_regionH3_idx" ON "MegastructureTrailRecord"("playerId", "regionH3");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "CasinoRaceTicket_nonce_key" ON "CasinoRaceTicket"("nonce");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "CasinoRaceTicket_playerId_settledAt_expiresAt_idx" ON "CasinoRaceTicket"("playerId", "settledAt", "expiresAt");

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "MegastructureTrail" ADD CONSTRAINT "MegastructureTrail_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "MegastructureTrailRecord" ADD CONSTRAINT "MegastructureTrailRecord_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "MegastructureTrailRecord" ADD CONSTRAINT "MegastructureTrailRecord_playerId_regionH3_fkey" FOREIGN KEY ("playerId", "regionH3") REFERENCES "MegastructureTrail"("playerId", "regionH3") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "CasinoRaceTicket" ADD CONSTRAINT "CasinoRaceTicket_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "CasinoPrizeDay" ADD CONSTRAINT "CasinoPrizeDay_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "CasinoPilot" ADD CONSTRAINT "CasinoPilot_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "CasinoLoan" ADD CONSTRAINT "CasinoLoan_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "CasinoLoanHail" ADD CONSTRAINT "CasinoLoanHail_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
