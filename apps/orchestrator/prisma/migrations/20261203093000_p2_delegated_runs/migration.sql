-- D-250: a delegated specialist run records the coordinator run it serves.

-- AlterTable
ALTER TABLE "AgentTurn" ADD COLUMN "delegatedByRunId" TEXT;
