-- Pilot name, gender preference and frozen portrait, set once at sign up (POST /game/onboarding/pilot).
ALTER TABLE "Player"
    ADD COLUMN "pilotName" TEXT,
    ADD COLUMN "pilotGender" TEXT,
    ADD COLUMN "pilotPortrait" JSONB,
    ADD COLUMN "pilotNamedAt" TIMESTAMP(3);

-- Every player from before pilot setup is "Bob" and is never asked. The account handle ("callsign") is unchanged.
UPDATE "Player" SET "pilotName" = 'Bob', "pilotNamedAt" = NOW() AT TIME ZONE 'UTC';
-- A starter captain's name was copied from the account handle; a promoted crew member keeps theirs.
UPDATE "Captain" SET "name" = 'Bob' WHERE "originType" = 'STARTER';
-- Ships named after a generated placeholder handle.
UPDATE "Spaceship" SET "callsign" = 'Bob' WHERE "callsign" ~* '^Pilot-[0-9a-f]{12}$';

-- A pilot's name is private until hailed, so station sighting logs no longer keep any name.
ALTER TABLE "StationSightingRecord"
    DROP COLUMN "shipName",
    DROP COLUMN "captainName";
