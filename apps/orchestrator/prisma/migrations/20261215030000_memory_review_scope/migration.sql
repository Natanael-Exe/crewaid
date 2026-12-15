BEGIN;
ALTER TABLE "Memory" ADD COLUMN "confirmedAt" TIMESTAMP(3);
ALTER TABLE "MemoryTombstone" ADD COLUMN "groupId" TEXT;
-- Earlier shared suppressions have no reliable group provenance. Keep them
-- effective across shared scopes even if the original author has moved.
ALTER TABLE "MemoryTombstone" ADD COLUMN "legacyShared" BOOLEAN NOT NULL DEFAULT false;
UPDATE "MemoryTombstone" SET "legacyShared" = true WHERE "botId" IS NULL;
ALTER TABLE "MemoryTombstone" ADD CONSTRAINT "MemoryTombstone_single_scope"
  CHECK (num_nonnulls("botId", "groupId") <= 1 AND "botId" IS DISTINCT FROM '' AND "groupId" IS DISTINCT FROM '');
DROP INDEX "MemoryTombstone_scope_claim_key";
CREATE UNIQUE INDEX "MemoryTombstone_scope_claim_key"
  ON "MemoryTombstone" ("userId", COALESCE("botId", ''), COALESCE("groupId", ''), "claimHash");
COMMIT;
