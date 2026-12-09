-- CreateTable
CREATE TABLE "integration_clients" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "keyPrefix" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "webhookUrl" TEXT,
    "webhookSecretEncrypted" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "lastUsedAt" TIMESTAMP(3),
    "createdByUserId" TEXT,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "integration_clients_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "integration_clients_keyHash_key" ON "integration_clients"("keyHash");

-- CreateIndex
CREATE INDEX "integration_clients_organizationId_idx" ON "integration_clients"("organizationId");

-- CreateIndex
CREATE INDEX "integration_clients_organizationId_active_idx" ON "integration_clients"("organizationId", "active");

-- AddForeignKey
ALTER TABLE "integration_clients" ADD CONSTRAINT "integration_clients_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

