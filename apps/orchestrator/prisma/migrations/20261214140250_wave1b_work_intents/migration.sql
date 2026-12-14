-- AlterTable
ALTER TABLE "Task" ADD COLUMN     "autoStartPending" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "PendingWorkTrigger" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "assigneeBotId" TEXT NOT NULL,
    "actorBotId" TEXT,
    "trigger" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "messageId" TEXT,
    "dispatchedAt" TIMESTAMP(3),

    CONSTRAINT "PendingWorkTrigger_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PendingWorkTrigger_messageId_key" ON "PendingWorkTrigger"("messageId");

-- CreateIndex
CREATE INDEX "PendingWorkTrigger_dispatchedAt_createdAt_idx" ON "PendingWorkTrigger"("dispatchedAt", "createdAt");

-- CreateIndex
CREATE INDEX "PendingWorkTrigger_userId_taskId_idx" ON "PendingWorkTrigger"("userId", "taskId");

-- CreateIndex
CREATE INDEX "Task_autoStartPending_createdAt_idx" ON "Task"("autoStartPending", "createdAt");

-- AddForeignKey
ALTER TABLE "PendingWorkTrigger" ADD CONSTRAINT "PendingWorkTrigger_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
