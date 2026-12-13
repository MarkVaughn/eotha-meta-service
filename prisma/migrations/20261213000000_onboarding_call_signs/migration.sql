-- Ship call signs and the onboarding story.

-- AlterTable
ALTER TABLE "Player" ADD COLUMN "playerHails" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "Spaceship" ADD COLUMN "registrationTail" TEXT;

-- AlterTable
ALTER TABLE "StationSightingRecord" ADD COLUMN "shipCallsign" TEXT;

-- CreateTable
CREATE TABLE "PlayerOnboarding" (
    "playerId" UUID NOT NULL,
    "status" TEXT NOT NULL,
    "motivation" TEXT,
    "pilotQuirkId" TEXT,
    "backstorySeed" TEXT,
    "spawnFactionId" TEXT,
    "backstory" JSONB,
    "claimedMilestones" JSONB NOT NULL DEFAULT '[]',
    "startedAt" TIMESTAMP(3),
    "chartingCompletedAt" TIMESTAMP(3),
    "m7SiteClaimedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlayerOnboarding_pkey" PRIMARY KEY ("playerId")
);

-- AddForeignKey
ALTER TABLE "PlayerOnboarding" ADD CONSTRAINT "PlayerOnboarding_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Give every existing ship a call sign tail: four characters of the contracts alphabet (no I or O) with at least one
-- letter and one digit, and no word src/lib/callsign.js blocks. New ships get theirs from that module.
DO $$
DECLARE
  alphabet CONSTANT TEXT := 'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789';
  ship RECORD;
  tail TEXT;
BEGIN
  FOR ship IN SELECT "id" FROM "Spaceship" WHERE "registrationTail" IS NULL LOOP
    LOOP
      SELECT string_agg(substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1), '') INTO tail
        FROM generate_series(1, 4);
      EXIT WHEN tail ~ '[A-Z]' AND tail ~ '[0-9]'
        AND translate(lower(tail), '013457', 'oieast') !~ '(anal|anus|arse|ass|cock|coon|cum|cunt|dik|fag|fuck|fuk|gook|kkk|nazi|nig|piss|porn|rape|sex|shit|slut|spic|tit|twat|wank)'
        AND tail !~ '1488'
        AND NOT EXISTS (SELECT 1 FROM "Spaceship" WHERE "registrationTail" = tail);
    END LOOP;
    UPDATE "Spaceship" SET "registrationTail" = tail WHERE "id" = ship."id";
  END LOOP;
END $$;

-- CreateIndex
CREATE UNIQUE INDEX "Spaceship_registrationTail_key" ON "Spaceship"("registrationTail");

-- Players who already have a name started before the story: they are never shown it.
INSERT INTO "PlayerOnboarding" ("playerId", "status", "updatedAt")
SELECT "id", 'COMPLETED_LEGACY', CURRENT_TIMESTAMP FROM "Player" WHERE "pilotNamedAt" IS NOT NULL;
