-- Wave C additive schema:
-- 1. MemoryEvidence: unique (memoryId, messageId) links with UTC-day tracking for independent corroboration
-- 2. MemoryJob: durable split-worker intent for CAPTURE / DREAM / REFLECT with lease fencing
-- 3. DreamRun & DreamChange: nightly shadow/review consolidation with reversible snapshots
-- 4. MemoryLesson: failure-triggered reflexion lessons scoped per bot (separate from standing memory)
-- 5. SkillRevision origin/baseVersion/evidenceRunIds for automatic DRAFT skill repair

CREATE TYPE "MemoryJobKind" AS ENUM ('CAPTURE', 'DREAM', 'REFLECT');
CREATE TYPE "MemoryJobStatus" AS ENUM ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED');
CREATE TYPE "DreamRunMode" AS ENUM ('SHADOW', 'REVIEW');
CREATE TYPE "DreamChangeOp" AS ENUM ('ARCHIVE_EXPIRED', 'ARCHIVE_STALE', 'DEDUPE_MERGE', 'RESOLVE_CONFLICT', 'FLAG_ARTIFACT', 'PROMOTE_CANDIDATE');
CREATE TYPE "DreamChangeStatus" AS ENUM ('PROPOSED', 'APPLIED', 'REJECTED', 'UNDONE');
CREATE TYPE "MemoryLessonStatus" AS ENUM ('SHADOW', 'ACTIVE', 'SUSPENDED', 'ARCHIVED');

ALTER TABLE "SkillRevision"
  ADD COLUMN IF NOT EXISTS "origin" TEXT NOT NULL DEFAULT 'MANUAL',
  ADD COLUMN IF NOT EXISTS "baseVersion" INTEGER,
  ADD COLUMN IF NOT EXISTS "evidenceRunIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

CREATE TABLE "MemoryEvidence" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "memoryId" TEXT NOT NULL,
  "messageId" TEXT NOT NULL,
  "utcDay" TEXT NOT NULL,
  "author" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "MemoryEvidence_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MemoryEvidence_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "MemoryEvidence_memoryId_fkey" FOREIGN KEY ("memoryId") REFERENCES "Memory"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "MemoryEvidence_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "MemoryEvidence_memoryId_messageId_key" ON "MemoryEvidence"("memoryId", "messageId");
CREATE INDEX "MemoryEvidence_userId_memoryId_idx" ON "MemoryEvidence"("userId", "memoryId");
CREATE INDEX "MemoryEvidence_messageId_idx" ON "MemoryEvidence"("messageId");

CREATE TABLE "MemoryJob" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "kind" "MemoryJobKind" NOT NULL,
  "dedupeKey" TEXT NOT NULL,
  "botId" TEXT,
  "groupId" TEXT,
  "status" "MemoryJobStatus" NOT NULL DEFAULT 'PENDING',
  "payload" JSONB NOT NULL DEFAULT '{}',
  "dueAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "workerId" TEXT,
  "attemptId" TEXT,
  "leaseEpoch" INTEGER NOT NULL DEFAULT 0,
  "leaseExpiresAt" TIMESTAMP(3),
  "modelStartedAt" TIMESTAMP(3),
  "error" TEXT,
  "startedAt" TIMESTAMP(3),
  "endedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "MemoryJob_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MemoryJob_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "MemoryJob_botId_fkey" FOREIGN KEY ("botId") REFERENCES "Bot"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "MemoryJob_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "BotGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "MemoryJob_dedupeKey_key" ON "MemoryJob"("dedupeKey");
CREATE INDEX "MemoryJob_status_dueAt_idx" ON "MemoryJob"("status", "dueAt");
CREATE INDEX "MemoryJob_userId_kind_status_idx" ON "MemoryJob"("userId", "kind", "status");
CREATE INDEX "MemoryJob_status_leaseExpiresAt_idx" ON "MemoryJob"("status", "leaseExpiresAt");

CREATE TABLE "DreamRun" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "scopeKey" TEXT NOT NULL,
  "botId" TEXT,
  "groupId" TEXT,
  "mode" "DreamRunMode" NOT NULL DEFAULT 'SHADOW',
  "policyVersion" TEXT NOT NULL,
  "localDate" TEXT NOT NULL,
  "inputRevision" TEXT NOT NULL,
  "candidatesReviewed" INTEGER NOT NULL DEFAULT 0,
  "changesProposed" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt" TIMESTAMP(3),

  CONSTRAINT "DreamRun_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DreamRun_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "DreamRun_botId_fkey" FOREIGN KEY ("botId") REFERENCES "Bot"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "DreamRun_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "BotGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "DreamRun_userId_scopeKey_localDate_policyVersion_key" ON "DreamRun"("userId", "scopeKey", "localDate", "policyVersion");
CREATE INDEX "DreamRun_userId_createdAt_idx" ON "DreamRun"("userId", "createdAt");

CREATE TABLE "DreamChange" (
  "id" TEXT NOT NULL,
  "dreamRunId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "scopeKey" TEXT NOT NULL,
  "botId" TEXT,
  "groupId" TEXT,
  "op" "DreamChangeOp" NOT NULL,
  "status" "DreamChangeStatus" NOT NULL DEFAULT 'PROPOSED',
  "targetMemoryIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "survivorMemoryId" TEXT,
  "beforeSnapshot" JSONB NOT NULL,
  "proposedText" TEXT,
  "proposedKind" "MemoryKind",
  "reasonCode" TEXT NOT NULL,
  "rationale" TEXT NOT NULL,
  "evidenceDates" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "appliedMemoryId" TEXT,
  "appliedAt" TIMESTAMP(3),
  "undoneAt" TIMESTAMP(3),
  "rejectedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "DreamChange_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DreamChange_dreamRunId_fkey" FOREIGN KEY ("dreamRunId") REFERENCES "DreamRun"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "DreamChange_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "DreamChange_userId_status_createdAt_idx" ON "DreamChange"("userId", "status", "createdAt");
CREATE INDEX "DreamChange_dreamRunId_idx" ON "DreamChange"("dreamRunId");

CREATE TABLE "MemoryLesson" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "botId" TEXT NOT NULL,
  "toolName" TEXT,
  "domain" TEXT NOT NULL,
  "triggerPattern" TEXT NOT NULL,
  "failureClass" TEXT NOT NULL,
  "suggestedAlternative" TEXT NOT NULL,
  "sourceRunId" TEXT,
  "sourceMessageId" TEXT,
  "signatureHash" TEXT NOT NULL,
  "status" "MemoryLessonStatus" NOT NULL DEFAULT 'SHADOW',
  "exposures" INTEGER NOT NULL DEFAULT 0,
  "lastExposedAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3),
  "revision" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "MemoryLesson_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MemoryLesson_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "MemoryLesson_botId_fkey" FOREIGN KEY ("botId") REFERENCES "Bot"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "MemoryLesson_sourceMessageId_fkey" FOREIGN KEY ("sourceMessageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "MemoryLesson_userId_botId_signatureHash_key" ON "MemoryLesson"("userId", "botId", "signatureHash");
CREATE INDEX "MemoryLesson_userId_botId_status_idx" ON "MemoryLesson"("userId", "botId", "status");
