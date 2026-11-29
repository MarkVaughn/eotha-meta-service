-- Meteoroids and comets: every ship carries a HARVESTER, so each existing ship gets the tier 1 a new ship starts with,
-- free. Every hull budget grows by one point in the same release, so no ship that fitted its budget goes over it.
-- Safe to run again: a ship that already has a harvester keeps it.
INSERT INTO "ShipComponentRecord" ("id", "spaceshipId", "type", "tier", "quality", "healthPct", "updatedAt")
SELECT gen_random_uuid(), "id", 'HARVESTER', 1, 'BASIC', 100, CURRENT_TIMESTAMP
FROM "Spaceship"
ON CONFLICT ("spaceshipId", "type") DO NOTHING;
