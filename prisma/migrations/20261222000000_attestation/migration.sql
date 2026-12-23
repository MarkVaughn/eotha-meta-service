-- CreateTable
CREATE TABLE "AttestationChallenge" (
    "id" TEXT NOT NULL,
    "deviceHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AttestationChallenge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppAttestKey" (
    "keyId" TEXT NOT NULL,
    "publicKey" BYTEA NOT NULL,
    "counter" BIGINT NOT NULL DEFAULT 0,
    "deviceHash" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),

    CONSTRAINT "AppAttestKey_pkey" PRIMARY KEY ("keyId")
);

-- CreateIndex
CREATE INDEX "AttestationChallenge_expiresAt_idx" ON "AttestationChallenge"("expiresAt");

-- CreateIndex
CREATE INDEX "AppAttestKey_deviceHash_idx" ON "AppAttestKey"("deviceHash");
