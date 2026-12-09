-- Per-organisation Twilio account (each business uses its own account and number for AI calls). Additive only.
CREATE TYPE "OrganizationTwilioStatus" AS ENUM ('ACTIVE', 'PROBLEM');

CREATE TABLE "organization_twilio_credentials" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "accountSid" TEXT NOT NULL,
    "authTokenEncrypted" TEXT NOT NULL,
    "apiKeySid" TEXT,
    "apiKeySecretEncrypted" TEXT,
    "status" "OrganizationTwilioStatus" NOT NULL DEFAULT 'ACTIVE',
    "lastVerifiedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "lastErrorAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "organization_twilio_credentials_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "organization_twilio_credentials_organizationId_key" ON "organization_twilio_credentials"("organizationId");
CREATE INDEX "organization_twilio_credentials_accountSid_idx" ON "organization_twilio_credentials"("accountSid");

ALTER TABLE "organization_twilio_credentials" ADD CONSTRAINT "organization_twilio_credentials_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Which Twilio account owns a number (null = the platform's account) and what its webhooks were before.
ALTER TABLE "phone_numbers" ADD COLUMN "twilioAccountSid" TEXT;
ALTER TABLE "phone_numbers" ADD COLUMN "twilioPreviousConfig" JSONB;
