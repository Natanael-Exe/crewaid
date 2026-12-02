-- AlterTable
ALTER TABLE "Bot" ADD COLUMN "reasoningEffort" TEXT;

-- AlterTable
ALTER TABLE "UserSettings" ADD COLUMN "utilityModelId" TEXT;

-- CreateIndex
CREATE INDEX "UserSettings_utilityModelId_idx" ON "UserSettings"("utilityModelId");

-- AddForeignKey
ALTER TABLE "UserSettings" ADD CONSTRAINT "UserSettings_utilityModelId_fkey" FOREIGN KEY ("utilityModelId") REFERENCES "ProviderModel"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
