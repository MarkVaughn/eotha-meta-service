-- AlterTable
ALTER TABLE "CombatLedger" ADD COLUMN     "citationFactionId" TEXT,
ADD COLUMN     "citationIssuedAtMs" BIGINT,
ADD COLUMN     "citationUntil" TIMESTAMP(3),
ADD COLUMN     "lockoutFactionId" TEXT,
ADD COLUMN     "lockoutUntil" TIMESTAMP(3);
