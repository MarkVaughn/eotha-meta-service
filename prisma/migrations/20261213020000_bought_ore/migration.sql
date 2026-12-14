-- Ore bought at destitute docks, which earns no mission or reputation credit.

-- CreateTable
CREATE TABLE "BoughtOre" (
    "playerId" UUID NOT NULL,
    "resourceType" TEXT NOT NULL,
    "unitsMilli" BIGINT NOT NULL,
    "withheldMilli" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "BoughtOre_pkey" PRIMARY KEY ("playerId","resourceType")
);

-- AddForeignKey
ALTER TABLE "BoughtOre" ADD CONSTRAINT "BoughtOre_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
