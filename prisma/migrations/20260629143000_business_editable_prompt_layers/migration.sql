-- Organization-level editable business prompt fields.
ALTER TABLE "organizations"
  ADD COLUMN "businessDescription" TEXT,
  ADD COLUMN "brandVoice" TEXT,
  ADD COLUMN "valueProposition" TEXT,
  ADD COLUMN "promptInstructions" TEXT;

-- Campaign-level editable prompt fields.
ALTER TABLE "campaigns"
  ADD COLUMN "promptInstructions" TEXT,
  ADD COLUMN "offer" TEXT,
  ADD COLUMN "callObjective" TEXT,
  ADD COLUMN "targetAudience" TEXT,
  ADD COLUMN "qualificationQuestions" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "objectionHandling" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "callToAction" TEXT;
