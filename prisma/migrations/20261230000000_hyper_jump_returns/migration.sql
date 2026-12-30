-- A used hyper jump survives signing out and an engine restart. New column only: existing rows have none used.

-- AlterTable
ALTER TABLE "PilotShipState" ADD COLUMN "jumpReturnsAtMs" BIGINT[] DEFAULT ARRAY[]::BIGINT[];
