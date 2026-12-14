-- AlterTable
ALTER TABLE "Recording" ADD COLUMN     "compileAttemptId" TEXT,
ADD COLUMN     "compileLeaseExpiresAt" TIMESTAMP(3),
ADD COLUMN     "compileModelStartedAt" TIMESTAMP(3),
ADD COLUMN     "compileWorkerId" TEXT;

-- AlterTable
ALTER TABLE "SkillRevision" ADD COLUMN     "attemptId" TEXT,
ADD COLUMN     "leaseExpiresAt" TIMESTAMP(3),
ADD COLUMN     "modelStartedAt" TIMESTAMP(3),
ADD COLUMN     "workerId" TEXT;

-- CreateIndex
CREATE INDEX "Recording_state_compileLeaseExpiresAt_idx" ON "Recording"("state", "compileLeaseExpiresAt");

-- CreateIndex
CREATE INDEX "SkillRevision_status_leaseExpiresAt_idx" ON "SkillRevision"("status", "leaseExpiresAt");

-- Drain and stop legacy skill producers and consumers before applying this
-- migration. Legacy compiles never recorded a claim, so even a missing job
-- cannot distinguish an unstarted compile from an interrupted paid call.
UPDATE "Recording"
SET "state" = 'FAILED',
    "error" = 'Compilation was interrupted during the upgrade. The model may have been billed. Please retry explicitly.'
WHERE "state" = 'COMPILING';

-- Legacy revisions claimed RUNNING before dispatch. PENDING remains safe.
UPDATE "SkillRevision"
SET "status" = 'FAILED',
    "endedAt" = clock_timestamp() AT TIME ZONE 'UTC',
    "error" = 'Revision was interrupted during the upgrade. The model may have been billed. Please retry explicitly.'
WHERE "status" = 'RUNNING';
