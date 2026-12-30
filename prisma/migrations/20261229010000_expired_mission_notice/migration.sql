-- A mission the server closed as expired is reported once by GET /game/missions/active.
ALTER TABLE "AbandonedMission" ADD COLUMN "expiryUnread" BOOLEAN NOT NULL DEFAULT false;
