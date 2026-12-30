-- A mission the server closed as expired is reported once by GET /game/missions/active.
ALTER TABLE "AbandonedMission" ADD COLUMN "expiryUnread" BOOLEAN NOT NULL DEFAULT false;
-- What a claim completed in time needs to reopen it.
ALTER TABLE "AbandonedMission" ADD COLUMN "acceptedAt" TIMESTAMP(3), ADD COLUMN "colorsFactionId" TEXT;
