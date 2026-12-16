-- Wave B4 & B6 additive columns:
-- 1. SkillRun.failureSummary / failureCategory persist redacted expected-vs-observed
--    discrepancies for both FAILED and semantically wrong SUCCEEDED skill runs.
-- 2. Initiative.unmutedAt explicitly records reversed dismissals so Allow again
--    does not trigger a fresh 14-day cooldown.

ALTER TABLE "SkillRun"
  ADD COLUMN IF NOT EXISTS "failureSummary" TEXT,
  ADD COLUMN IF NOT EXISTS "failureCategory" TEXT;

ALTER TABLE "Initiative"
  ADD COLUMN IF NOT EXISTS "unmutedAt" TIMESTAMP(3);
