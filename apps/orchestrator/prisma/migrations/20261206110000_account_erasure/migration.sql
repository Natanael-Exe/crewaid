CREATE TABLE "SandboxDeletion" (
  "sandboxId" TEXT PRIMARY KEY,
  "provider" TEXT,
  "retryAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "attempts" INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX "SandboxDeletion_retryAt_idx" ON "SandboxDeletion"("retryAt");

CREATE TABLE "StripeCustomerDeletion" (
  "customerId" TEXT PRIMARY KEY,
  "retryAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "attempts" INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX "StripeCustomerDeletion_retryAt_idx" ON "StripeCustomerDeletion"("retryAt");

CREATE TYPE "ComposioDeletionKind" AS ENUM ('ACCOUNT', 'SESSION');

CREATE TABLE "ComposioDeletion" (
  "kind" "ComposioDeletionKind" NOT NULL,
  "remoteId" TEXT NOT NULL,
  "retryAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("kind", "remoteId")
);
CREATE INDEX "ComposioDeletion_retryAt_idx" ON "ComposioDeletion"("retryAt");

ALTER TABLE "VoiceCall" ALTER COLUMN "botId" DROP NOT NULL;

CREATE FUNCTION queue_recording_screenshot_deletion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "ArtifactDeletion" ("storageKey")
    VALUES (OLD."screenshotKey") ON CONFLICT DO NOTHING;
  RETURN OLD;
END;
$$;
CREATE TRIGGER recording_screenshot_deletion AFTER DELETE ON "RecordingEvent"
  FOR EACH ROW WHEN (OLD."screenshotKey" IS NOT NULL)
  EXECUTE FUNCTION queue_recording_screenshot_deletion();

CREATE FUNCTION queue_composio_connection_deletion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "ComposioDeletion" ("kind", "remoteId")
  SELECT 'ACCOUNT'::"ComposioDeletionKind", id
  FROM unnest(OLD."cleanupAccounts" || ARRAY[OLD."accountId", OLD."pendingAccountId"]) AS ids(id)
  WHERE id IS NOT NULL
  UNION ALL
  SELECT 'SESSION'::"ComposioDeletionKind", id
  FROM unnest(OLD."cleanupSessions" || ARRAY[OLD."sessionId"]) AS ids(id)
  WHERE id IS NOT NULL
  ON CONFLICT DO NOTHING;
  RETURN OLD;
END;
$$;

CREATE TRIGGER composio_connection_deletion AFTER DELETE ON "ComposioConnection"
  FOR EACH ROW EXECUTE FUNCTION queue_composio_connection_deletion();
