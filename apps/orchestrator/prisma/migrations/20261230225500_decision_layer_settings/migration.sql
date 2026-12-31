-- AlterTable
ALTER TABLE "UserSettings" ADD COLUMN     "decisionModel" TEXT,
ADD COLUMN     "decisionApiKeyCiphertext" TEXT,
ADD COLUMN     "decisionApiKeyVersion" INTEGER,
ADD COLUMN     "decisionApiKeySetAt" TIMESTAMP(3);
