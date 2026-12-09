-- CreateEnum
CREATE TYPE "SalesOutcome" AS ENUM ('INTERESTED', 'MEETING_REQUESTED', 'CALLBACK_REQUESTED', 'NOT_INTERESTED', 'WRONG_NUMBER', 'DO_NOT_CALL', 'UNCLEAR');

-- AlterTable
ALTER TABLE "call_summaries" ADD COLUMN     "callbackAt" TIMESTAMP(3),
ADD COLUMN     "salesOutcome" "SalesOutcome";

