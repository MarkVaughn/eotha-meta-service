-- Merchant tips (eotha-contracts 1.67.0): a paid tip settles as an NpcSettlement row of kind TIP, and its receipt
-- names no system.
ALTER TABLE "NpcSettlement" ALTER COLUMN "systemH3" DROP NOT NULL;
