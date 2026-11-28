import { NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { VOICE_KIND, type VoiceProviderId } from '../models/voice/voice-provider.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * Read a bot's voice for `provider`, scoped by `bot.userId`. Returns `null`
 * when no row exists so callers fall back to that provider's house voice.
 */
export async function botVoiceId(
  tx: PrismaService | Prisma.TransactionClient,
  userId: string,
  botId: string,
  provider: VoiceProviderId,
): Promise<string | null> {
  const row = await tx.botVoice.findFirst({
    where: { botId, provider: VOICE_KIND[provider], bot: { userId } },
    select: { voiceId: true },
  });
  return row?.voiceId ?? null;
}

/**
 * Store or clear (`null`) a bot's voice for `provider`, scoped by `bot.userId`.
 */
export async function setBotVoiceId(
  tx: PrismaService | Prisma.TransactionClient,
  userId: string,
  botId: string,
  provider: VoiceProviderId,
  voiceId: string | null,
): Promise<void> {
  const kind = VOICE_KIND[provider];
  if (voiceId === null) {
    await tx.botVoice.deleteMany({
      where: { botId, provider: kind, bot: { userId } },
    });
    return;
  }
  const owned = await tx.bot.findFirst({
    where: { id: botId, userId },
    select: { id: true },
  });
  if (owned === null) {
    throw new NotFoundException('Bot not found');
  }
  await tx.botVoice.upsert({
    where: { botId_provider: { botId: owned.id, provider: kind } },
    create: { botId: owned.id, provider: kind, voiceId },
    update: { voiceId },
  });
}
