-- CreateEnum
CREATE TYPE "ProactiveCadence" AS ENUM ('DAILY', 'EVERY_2_DAYS', 'EVERY_3_DAYS', 'WEEKLY', 'CUSTOM_DAYS');

-- CreateEnum
CREATE TYPE "ProactiveMode" AS ENUM ('CHECKIN_ONLY', 'HYBRID');

-- CreateEnum
CREATE TYPE "InitiativeKind" AS ENUM ('CHECK_IN', 'SUGGESTION', 'PREPARED_BRIEF');

-- CreateEnum
CREATE TYPE "InitiativeStatus" AS ENUM ('PROPOSED', 'ACCEPTED', 'ENGAGED', 'SKIPPED', 'DISMISSED_ANGLE', 'IGNORED');

-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "initiativeId" TEXT;

-- CreateTable
CREATE TABLE "ProactiveSettings" (
    "userId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "cadence" "ProactiveCadence" NOT NULL DEFAULT 'DAILY',
    "customDays" INTEGER[] DEFAULT ARRAY[1, 3, 5]::INTEGER[],
    "preferredHour" INTEGER NOT NULL DEFAULT 9,
    "quietStartHour" INTEGER NOT NULL DEFAULT 22,
    "quietEndHour" INTEGER NOT NULL DEFAULT 8,
    "mode" "ProactiveMode" NOT NULL DEFAULT 'HYBRID',
    "maxPerWeek" INTEGER NOT NULL DEFAULT 5,
    "pauseAfterIgnored" INTEGER NOT NULL DEFAULT 2,
    "mutedBotIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "lastEvaluatedAt" TIMESTAMP(3),
    "lastDeliveredAt" TIMESTAMP(3),
    "nextDueAt" TIMESTAMP(3),
    "pausedByBackoffAt" TIMESTAMP(3),
    "consecutiveIgnored" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProactiveSettings_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "Initiative" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" "InitiativeKind" NOT NULL,
    "status" "InitiativeStatus" NOT NULL DEFAULT 'PROPOSED',
    "topicKey" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "rationale" TEXT,
    "targetBotId" TEXT,
    "goalId" TEXT,
    "mainMessageId" TEXT,
    "deliverableIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "feedbackNote" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Initiative_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProactiveSettings_enabled_pausedByBackoffAt_nextDueAt_idx" ON "ProactiveSettings"("enabled", "pausedByBackoffAt", "nextDueAt");

-- CreateIndex
CREATE INDEX "Initiative_userId_createdAt_idx" ON "Initiative"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "Initiative_userId_status_idx" ON "Initiative"("userId", "status");

-- CreateIndex
CREATE INDEX "Initiative_userId_topicKey_idx" ON "Initiative"("userId", "topicKey");

-- CreateIndex
CREATE INDEX "Initiative_mainMessageId_idx" ON "Initiative"("mainMessageId");

-- CreateIndex
CREATE INDEX "Message_initiativeId_idx" ON "Message"("initiativeId");

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_initiativeId_fkey" FOREIGN KEY ("initiativeId") REFERENCES "Initiative"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProactiveSettings" ADD CONSTRAINT "ProactiveSettings_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Initiative" ADD CONSTRAINT "Initiative_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Initiative" ADD CONSTRAINT "Initiative_targetBotId_fkey" FOREIGN KEY ("targetBotId") REFERENCES "Bot"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Initiative" ADD CONSTRAINT "Initiative_goalId_fkey" FOREIGN KEY ("goalId") REFERENCES "Goal"("id") ON DELETE SET NULL ON UPDATE CASCADE;

