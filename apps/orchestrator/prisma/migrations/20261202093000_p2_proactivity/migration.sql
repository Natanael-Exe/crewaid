-- CreateEnum
CREATE TYPE "FollowupStatus" AS ENUM ('PENDING', 'FIRED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ProcessWatchStatus" AS ENUM ('ACTIVE', 'EXITED', 'STOPPED');

-- AlterTable
ALTER TABLE "Bot" ADD COLUMN "workTriggers" JSONB NOT NULL DEFAULT '{}';

-- AlterTable
ALTER TABLE "Routine"
  ALTER COLUMN "timezone" SET DEFAULT 'UTC',
  ADD COLUMN "preCheckPrompt" TEXT,
  ADD COLUMN "silentOnNoAction" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "TaskSeries" ADD COLUMN "autoStart" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "BotFollowup" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "runAt" TIMESTAMP(3) NOT NULL,
    "prompt" TEXT NOT NULL,
    "status" "FollowupStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "firedAt" TIMESTAMP(3),

    CONSTRAINT "BotFollowup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ManagedProcessWatch" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "sandboxId" TEXT NOT NULL,
    "processId" TEXT NOT NULL,
    "command" TEXT NOT NULL,
    "notifyOnExit" BOOLEAN NOT NULL DEFAULT false,
    "status" "ProcessWatchStatus" NOT NULL DEFAULT 'ACTIVE',
    "exitCode" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "exitedAt" TIMESTAMP(3),

    CONSTRAINT "ManagedProcessWatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BotWebhook" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "secretCiphertext" TEXT NOT NULL,
    "secretHash" TEXT NOT NULL,
    "promptTemplate" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "rateLimitPerHour" INTEGER NOT NULL DEFAULT 30,
    "rateWindowStartedAt" TIMESTAMP(3),
    "rateWindowCount" INTEGER NOT NULL DEFAULT 0,
    "lastFiredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BotWebhook_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BotFollowup_botId_status_runAt_idx" ON "BotFollowup"("botId", "status", "runAt");

-- CreateIndex
CREATE INDEX "BotFollowup_userId_idx" ON "BotFollowup"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "ManagedProcessWatch_botId_processId_key" ON "ManagedProcessWatch"("botId", "processId");

-- CreateIndex
CREATE INDEX "ManagedProcessWatch_status_idx" ON "ManagedProcessWatch"("status");

-- CreateIndex
CREATE INDEX "ManagedProcessWatch_userId_idx" ON "ManagedProcessWatch"("userId");

-- CreateIndex
CREATE INDEX "BotWebhook_botId_idx" ON "BotWebhook"("botId");

-- CreateIndex
CREATE INDEX "BotWebhook_userId_idx" ON "BotWebhook"("userId");

-- AddForeignKey
ALTER TABLE "BotFollowup" ADD CONSTRAINT "BotFollowup_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BotFollowup" ADD CONSTRAINT "BotFollowup_botId_fkey" FOREIGN KEY ("botId") REFERENCES "Bot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ManagedProcessWatch" ADD CONSTRAINT "ManagedProcessWatch_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ManagedProcessWatch" ADD CONSTRAINT "ManagedProcessWatch_botId_fkey" FOREIGN KEY ("botId") REFERENCES "Bot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BotWebhook" ADD CONSTRAINT "BotWebhook_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BotWebhook" ADD CONSTRAINT "BotWebhook_botId_fkey" FOREIGN KEY ("botId") REFERENCES "Bot"("id") ON DELETE CASCADE ON UPDATE CASCADE;
