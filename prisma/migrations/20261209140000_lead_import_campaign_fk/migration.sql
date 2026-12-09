-- Fresh installations: 20260624170000_lead_management_imports cannot add this foreign key because the
-- campaigns table is created later (20260624203000_outbound_campaign_foundation). Add it now.
-- On a database that already has it this does nothing. The key is added NOT VALID so that old rows are never
-- checked (a deploy can not fail on old data) while new rows are; it is then validated only when no row would fail,
-- which is always the case on a fresh installation.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_imports_campaignId_fkey') THEN
    ALTER TABLE "lead_imports"
      ADD CONSTRAINT "lead_imports_campaignId_fkey"
      FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id")
      ON DELETE SET NULL ON UPDATE CASCADE
      NOT VALID;
    IF NOT EXISTS (
      SELECT 1 FROM "lead_imports" li
      WHERE li."campaignId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "campaigns" c WHERE c."id" = li."campaignId")
    ) THEN
      ALTER TABLE "lead_imports" VALIDATE CONSTRAINT "lead_imports_campaignId_fkey";
    END IF;
  END IF;
END $$;
