-- Guild bans (eotha-contracts 1.47.0): a fight a pilot opens on a guild shipyard's neutral ground bans it from every
-- shipyard of the guild. New table, one row per (pilot, guild). Guarded (IF NOT EXISTS) so it is safe to apply to a
-- database that `prisma db push` already brought up to date.

-- CreateTable
CREATE TABLE IF NOT EXISTS "GuildBan" (
    "id" UUID NOT NULL,
    "playerId" UUID NOT NULL,
    "guildId" TEXT NOT NULL,
    "until" TIMESTAMP(3) NOT NULL,
    "offences" INTEGER NOT NULL,
    "lastOffenceAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GuildBan_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "GuildBan_playerId_guildId_key" ON "GuildBan"("playerId", "guildId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "GuildBan_playerId_until_idx" ON "GuildBan"("playerId", "until");

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "GuildBan" ADD CONSTRAINT "GuildBan_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
