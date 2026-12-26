-- Shipyard intel target tag (eotha-contracts 1.66.0): the 16 byte IntelItem.target_tag of a known shipyard, so the
-- client can tell that a sealed report is about a shipyard the pilot already knows. NULL for a lead learned without one.
-- Guarded (IF NOT EXISTS) so it is safe to apply to a database that `prisma db push` already brought up to date.

-- AlterTable
ALTER TABLE "KnownGuildYard" ADD COLUMN IF NOT EXISTS "targetTag" BYTEA;
