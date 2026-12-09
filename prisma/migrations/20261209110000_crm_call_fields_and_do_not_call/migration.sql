-- AlterTable
ALTER TABLE "outbound_calls" ADD COLUMN     "externalLeadId" TEXT,
ADD COLUMN     "idempotencyKey" TEXT,
ADD COLUMN     "integrationClientId" TEXT;

-- CreateTable
CREATE TABLE "do_not_call" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "reason" TEXT,
    "source" TEXT NOT NULL DEFAULT 'INTEGRATION',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "do_not_call_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "do_not_call_organizationId_idx" ON "do_not_call"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "do_not_call_organizationId_phone_key" ON "do_not_call"("organizationId", "phone");

-- CreateIndex
CREATE INDEX "outbound_calls_integrationClientId_idx" ON "outbound_calls"("integrationClientId");

-- CreateIndex
CREATE UNIQUE INDEX "outbound_calls_organizationId_idempotencyKey_key" ON "outbound_calls"("organizationId", "idempotencyKey");

-- AddForeignKey
ALTER TABLE "do_not_call" ADD CONSTRAINT "do_not_call_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

