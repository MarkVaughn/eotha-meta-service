-- Customs bribe claims the engine delivers, assessed customs fines, and what each needs from the tables beside them.

-- CreateTable
CREATE TABLE "CustomsBribeLedger" (
    "id" UUID NOT NULL,
    "pilotId" UUID NOT NULL,
    "nonce" TEXT NOT NULL,
    "missionId" TEXT NOT NULL DEFAULT '',
    "stationEntityId" TEXT NOT NULL,
    "systemH3" TEXT NOT NULL,
    "controllingFactionId" TEXT NOT NULL DEFAULT '',
    "amountCredits" BIGINT NOT NULL,
    "chargedCredits" BIGINT NOT NULL,
    "takenCredits" INTEGER NOT NULL,
    "paidAtMs" BIGINT NOT NULL,
    "authorityRevision" BIGINT NOT NULL DEFAULT 0,
    "settledAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustomsBribeLedger_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustomsFine" (
    "id" UUID NOT NULL,
    "playerId" UUID NOT NULL,
    "nonce" TEXT NOT NULL,
    "stationId" TEXT NOT NULL,
    "factionId" TEXT NOT NULL DEFAULT '',
    "captureTier" INTEGER NOT NULL,
    "fineCredits" INTEGER NOT NULL,
    "owedCredits" INTEGER NOT NULL,
    "seizedAtMs" BIGINT NOT NULL,
    "paidAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustomsFine_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "StationLockout" ADD COLUMN "crimeUntil" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "CompletedMission" ADD COLUMN "bribePaidCredits" INTEGER NOT NULL DEFAULT 0;

-- CreateIndex
CREATE UNIQUE INDEX "CustomsBribeLedger_pilotId_nonce_key" ON "CustomsBribeLedger"("pilotId", "nonce");

-- CreateIndex
CREATE INDEX "CustomsBribeLedger_pilotId_missionId_idx" ON "CustomsBribeLedger"("pilotId", "missionId");

-- CreateIndex
CREATE UNIQUE INDEX "CustomsFine_playerId_nonce_key" ON "CustomsFine"("playerId", "nonce");

-- CreateIndex
CREATE INDEX "CustomsFine_playerId_owedCredits_idx" ON "CustomsFine"("playerId", "owedCredits");

-- AddForeignKey
ALTER TABLE "CustomsBribeLedger" ADD CONSTRAINT "CustomsBribeLedger_pilotId_fkey" FOREIGN KEY ("pilotId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomsFine" ADD CONSTRAINT "CustomsFine_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A lockout from before this column does not say which part a combat crime holds, so all of it is kept as one: paying
-- a fine never shortens a lockout that was already standing.
UPDATE "StationLockout" SET "crimeUntil" = "until";

-- The bribe each bribed completion signed, from the reputation ledger that recorded it, so a bribe claim delivered
-- later for the same mission is not charged again.
UPDATE "CompletedMission" AS c
SET "bribePaidCredits" = l."paid"
FROM (
  SELECT "playerId", "missionId", MAX("bribePaidCredits") AS "paid"
  FROM "ReputationLedger"
  WHERE "reason" = 'COMPLETE_BRIBED' AND "missionId" IS NOT NULL
  GROUP BY "playerId", "missionId"
) AS l
WHERE c."playerId" = l."playerId" AND c."missionId" = l."missionId";
