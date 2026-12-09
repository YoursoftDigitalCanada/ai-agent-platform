-- Fresh installations: 20260624170000_lead_management_imports cannot add this foreign key because the
-- campaigns table is created later (20260624203000_outbound_campaign_foundation). Add it now.
-- On a database that already has it this does nothing.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_imports_campaignId_fkey') THEN
    ALTER TABLE "lead_imports"
      ADD CONSTRAINT "lead_imports_campaignId_fkey"
      FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
