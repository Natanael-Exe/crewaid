-- AlterTable
ALTER TABLE "AgentTurn" ADD COLUMN     "askMessageIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "displayRule" INTEGER,
ADD COLUMN     "displayStatus" "TurnStatus",
ADD COLUMN     "failedSteps" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "outputMessageIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "replyMessageId" TEXT;

