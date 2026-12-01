-- AlterTable
ALTER TABLE "Memory" ADD COLUMN "claimHash" TEXT;

-- CreateIndex
CREATE INDEX "Memory_userId_botId_claimHash_idx" ON "Memory"("userId", "botId", "claimHash");
