-- CreateTable
CREATE TABLE "BotVoice" (
    "botId" TEXT NOT NULL,
    "provider" "ProviderKind" NOT NULL,
    "voiceId" TEXT NOT NULL,

    CONSTRAINT "BotVoice_pkey" PRIMARY KEY ("botId","provider")
);

-- AddForeignKey
ALTER TABLE "BotVoice" ADD CONSTRAINT "BotVoice_botId_fkey" FOREIGN KEY ("botId") REFERENCES "Bot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Copy existing ElevenLabs voice picks before dropping Bot.voiceId
INSERT INTO "BotVoice" ("botId","provider","voiceId") SELECT "id",'ELEVENLABS',"voiceId" FROM "Bot" WHERE "voiceId" IS NOT NULL;

-- AlterTable
ALTER TABLE "Bot" DROP COLUMN "voiceId";
