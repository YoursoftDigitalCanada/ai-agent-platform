-- Additive: dedicated columns for an unconfirmed call start and for webhook correlation.
ALTER TABLE "outbound_calls" ADD COLUMN "correlationId" TEXT;
ALTER TABLE "outbound_calls" ADD COLUMN "unconfirmed" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "outbound_calls" ADD COLUMN "unconfirmedAt" TIMESTAMP(3);
ALTER TABLE "outbound_calls" ADD COLUMN "unconfirmedFrom" TEXT;
ALTER TABLE "outbound_calls" ADD COLUMN "unconfirmedTo" TEXT;

-- Rows left unconfirmed by the earlier JSON-based marking keep working.
UPDATE "outbound_calls"
SET "unconfirmed" = true,
    "unconfirmedAt" = NULLIF(metadata->>'unconfirmedAt', '')::timestamp,
    "unconfirmedFrom" = metadata->>'unconfirmedFrom',
    "unconfirmedTo" = metadata->>'unconfirmedTo'
WHERE metadata->>'unconfirmed' = 'true' AND "providerCallSid" IS NULL AND status = 'DIALING';

CREATE UNIQUE INDEX "outbound_calls_correlationId_key" ON "outbound_calls"("correlationId");
CREATE INDEX "outbound_calls_unconfirmed_unconfirmedAt_idx" ON "outbound_calls"("unconfirmed", "unconfirmedAt");
