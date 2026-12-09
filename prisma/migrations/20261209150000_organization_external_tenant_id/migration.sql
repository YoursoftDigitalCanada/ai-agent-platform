-- The Sales CRM's own tenant id, set only for organisations created through the CRM provisioning API.
-- Null for every organisation created by normal sign-up; the provisioning secret can only reach rows where it is set.
ALTER TABLE "Organization" ADD COLUMN "externalTenantId" TEXT;

CREATE UNIQUE INDEX "Organization_externalTenantId_key" ON "Organization"("externalTenantId");
