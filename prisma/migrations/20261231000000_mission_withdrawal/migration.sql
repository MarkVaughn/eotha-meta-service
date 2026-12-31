-- An assault mission the pilot withdrew from after a wave, paid in part (eotha-contracts 1.83.0).
ALTER TABLE "CompletedMission" ADD COLUMN "withdrawnAfterWave" INTEGER NOT NULL DEFAULT 0;
