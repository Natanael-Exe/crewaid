-- D-250: where a bot with no Telegram delivery cursor starts. Existing
-- connections take this migration's time, so per-bot delivery sends only what
-- is new instead of every other bot's whole history; new connections take
-- their creation time.

-- AlterTable
ALTER TABLE "TelegramConnection" ADD COLUMN "botCursorsSince" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
