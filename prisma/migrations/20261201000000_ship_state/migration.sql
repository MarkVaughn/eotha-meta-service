-- CreateTable
CREATE TABLE "PilotShipState" (
    "playerId" UUID NOT NULL,
    "stateOrder" BIGINT NOT NULL,
    "latitude" DOUBLE PRECISION NOT NULL,
    "longitude" DOUBLE PRECISION NOT NULL,
    "headingDeg" DOUBLE PRECISION NOT NULL,
    "dockedStationId" TEXT,
    "dockedSystemH3" TEXT,
    "dockedAtMs" BIGINT,

    CONSTRAINT "PilotShipState_pkey" PRIMARY KEY ("playerId")
);

-- AddForeignKey
ALTER TABLE "PilotShipState" ADD CONSTRAINT "PilotShipState_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;
