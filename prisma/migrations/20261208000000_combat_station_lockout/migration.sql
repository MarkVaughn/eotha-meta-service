-- A combat crime's docking lockout is kept as StationLockout rows, one per station its claim names (eotha-contracts
-- 1.37.0), no longer as a faction lockout on CombatLedger.
ALTER TABLE "CombatLedger" DROP COLUMN "lockoutFactionId",
DROP COLUMN "lockoutUntil";
