-- D-250: Dual-mode parallel multi-agent & event-driven multi-bot channels.

-- AlterTable
ALTER TABLE "TelegramConnection" ADD COLUMN "botCursors" JSONB NOT NULL DEFAULT '{}';

-- AlterTable
ALTER TABLE "Message" ADD COLUMN "goalId" TEXT;

-- AlterTable
ALTER TABLE "Memory" ADD COLUMN "groupId" TEXT;

-- CreateIndex
CREATE INDEX "Message_goalId_idx" ON "Message"("goalId");

-- CreateIndex
CREATE INDEX "Memory_userId_groupId_idx" ON "Memory"("userId", "groupId");

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_goalId_fkey" FOREIGN KEY ("goalId") REFERENCES "Goal"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Memory" ADD CONSTRAINT "Memory_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "BotGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;
