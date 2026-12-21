-- A skill with no bot is available to every account's bots, and deleting a bot
-- used to leave its skills in exactly that state.

-- No code path creates a shared skill on purpose, so any that exist were left
-- behind that way. Their owner can no longer be determined. They are archived,
-- which takes them out of every bot's reach, rather than deleted.
UPDATE "Skill" SET "status" = 'ARCHIVED' WHERE "botId" IS NULL;

ALTER TABLE "Skill" DROP CONSTRAINT "Skill_botId_fkey";
ALTER TABLE "Skill" ADD CONSTRAINT "Skill_botId_fkey"
  FOREIGN KEY ("botId") REFERENCES "Bot"("id") ON DELETE CASCADE ON UPDATE CASCADE;
