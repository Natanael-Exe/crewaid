-- CreateEnum
CREATE TYPE "WebSearchUsageKind" AS ENUM ('SEARCH', 'FETCH');

-- AlterEnum
ALTER TYPE "ProviderKind" ADD VALUE 'EXA';

-- AlterTable
ALTER TABLE "AgentTurn" ADD COLUMN     "webSources" JSONB;

-- AlterTable
ALTER TABLE "UsageLedger" ADD COLUMN     "webSearchMicroUsd" BIGINT NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "WebSearchCharge" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "kind" "WebSearchUsageKind" NOT NULL,
    "costMicroUsd" BIGINT NOT NULL,
    "settledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WebSearchCharge_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WebSearchCharge_userId_periodStart_idx" ON "WebSearchCharge"("userId", "periodStart");

-- AddForeignKey
ALTER TABLE "WebSearchCharge" ADD CONSTRAINT "WebSearchCharge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
