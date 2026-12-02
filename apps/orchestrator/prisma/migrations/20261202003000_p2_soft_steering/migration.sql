-- D-248: Live step-boundary soft-steering inbox columns on Message.
ALTER TABLE "Message" ADD COLUMN "steeredByRunId" TEXT;
ALTER TABLE "Message" ADD COLUMN "steeredAt" TIMESTAMP(3);

CREATE INDEX "Message_conversationId_steeredByRunId_steeredAt_idx"
  ON "Message"("conversationId", "steeredByRunId", "steeredAt");
