-- Guild shipyard berth permits (eotha-contracts 1.45.0): the signed permits pilots buy with POST /game/dock/berth and
-- the receipts each was answered for. New tables, and one permit backfilled for every BerthPayment already made, so a
-- docking a legacy payment covered stays covered: issued when it was paid, for an hour, as bought while docked for the
-- docking it paid (`coversDockedAtMs`), with a random nonce and an empty `systemH3` (the system is unknown; the engine
-- never sees these permits, they only cover the gate). BerthPayment itself is unchanged and stays read-only.
-- Guarded (IF NOT EXISTS, and the backfill skips a payment already backfilled) so it is safe to apply to a database
-- that `prisma db push` already brought up to date.

-- CreateTable
CREATE TABLE IF NOT EXISTS "BerthPermit" (
    "id" UUID NOT NULL,
    "playerId" UUID NOT NULL,
    "stationId" TEXT NOT NULL,
    "systemH3" VARCHAR(15) NOT NULL,
    "feeCredits" INTEGER NOT NULL,
    "nonce" BYTEA NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "proof" TEXT NOT NULL,
    "coversDockedAtMs" BIGINT,

    CONSTRAINT "BerthPermit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "BerthPermitRedemption" (
    "id" UUID NOT NULL,
    "playerId" UUID NOT NULL,
    "proofNonce" TEXT NOT NULL,
    "permitId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BerthPermitRedemption_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "BerthPermit_nonce_key" ON "BerthPermit"("nonce");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "BerthPermit_playerId_stationId_expiresAt_idx" ON "BerthPermit"("playerId", "stationId", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "BerthPermitRedemption_playerId_proofNonce_key" ON "BerthPermitRedemption"("playerId", "proofNonce");

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "BerthPermit" ADD CONSTRAINT "BerthPermit_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "BerthPermitRedemption" ADD CONSTRAINT "BerthPermitRedemption_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "BerthPermitRedemption" ADD CONSTRAINT "BerthPermitRedemption_permitId_fkey" FOREIGN KEY ("permitId") REFERENCES "BerthPermit"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Backfill: one permit per legacy payment (uuid_send of a random UUID is 16 random-enough bytes for the nonce).
INSERT INTO "BerthPermit" ("id", "playerId", "stationId", "systemH3", "feeCredits", "nonce", "issuedAt", "expiresAt", "proof", "coversDockedAtMs")
SELECT gen_random_uuid(), b."playerId", b."stationId", '', b."feeCredits", uuid_send(gen_random_uuid()), b."paidAt", b."paidAt" + INTERVAL '60 minutes', 'DOCKED', b."dockedAtMs"
FROM "BerthPayment" b
WHERE NOT EXISTS (
    SELECT 1 FROM "BerthPermit" p
    WHERE p."playerId" = b."playerId" AND p."stationId" = b."stationId" AND p."coversDockedAtMs" = b."dockedAtMs" AND p."systemH3" = ''
);
