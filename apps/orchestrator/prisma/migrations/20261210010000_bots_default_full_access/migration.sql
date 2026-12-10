-- New bots start in Full access so they work unattended without stopping for
-- approvals. Existing bots keep the mode they have; only the column default moves.
ALTER TABLE "Bot" ALTER COLUMN "approvalMode" SET DEFAULT 'FULL';
