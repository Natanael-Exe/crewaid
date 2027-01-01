import { trackWorkerTask } from '../common/worker-context.js';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { speakable, VOICE_NOTE_MAX_CHARS } from '@crewaid/shared';
import { AttachmentsService } from '../attachments/attachments.service.js';
import { TurnEventBus } from '../agent/turn-event.bus.js';
import { StructuredLogger } from '../logging/structured-logger.js';
import { spokenDurationMs } from '../models/voice/voice-engine.js';
import { findRequestReply } from '../agent/persistence/request-reply.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { botVoiceId } from './bot-voices.js';
import { VOICE_CONFIG, type VoiceConfig } from './voice.config.js';
import { VoiceService, type SpokenAudioChunk } from './voice.service.js';

/** How old a freshly stored voice note reservation may be when cleaned up after a claim failure. */
const RESERVATION_CLEANUP_MS = 60 * 60 * 1000;

/** The run a spoken reply answers, as the producer that settled it knows it. */
export type SpokenRun = {
  readonly userId: string;
  readonly botId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly triggerMessageId: string;
  /**
   * Every trigger, folded, or soft-steered message ID settled by this turn (D-250).
   * Checked together so a voice note folded or steered mid-run is still answered aloud.
   */
  readonly triggerMessageIds?: readonly string[] | undefined;
  /** Optional streaming callback invoked as each sentence chunk finishes synthesizing. */
  readonly onChunk?: ((chunk: SpokenAudioChunk) => void | Promise<void>) | undefined;
};

/** Input for an explicit `send_voice_note` tool call during a turn. */
export type SendVoiceNoteInput = {
  readonly userId: string;
  readonly botId: string;
  readonly messageId: string;
  readonly toolCallId?: string | undefined;
  readonly text: string;
  readonly signal?: AbortSignal | undefined;
};

export type SentVoiceNote = {
  readonly attachmentId: string;
  readonly durationMs: number;
};

/**
 * A voice message is answered aloud, and bots can also send explicit voice notes.
 *
 * When a run that a person's voice message started completes, the request's
 * stored reply is rewritten for the ear (`speakable`), read in the bot's
 * voice, and attached to that reply as a `VOICE_NOTE`. The written reply is
 * already on screen and stays the record; the clip follows it.
 *
 * Observational, like every announcement: a clip that cannot be made is
 * logged and the conversation goes on. It never fails, reopens or delays the
 * run — the producer hands off to the next trigger without waiting for it.
 */
@Injectable()
export class SpokenReplyService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(VoiceService) private readonly voice: VoiceService,
    @Inject(AttachmentsService) private readonly attachments: AttachmentsService,
    @Inject(TurnEventBus) private readonly events: TurnEventBus,
    @Inject(StructuredLogger) private readonly logger: StructuredLogger,
    @Inject(VOICE_CONFIG) private readonly voiceConfig: VoiceConfig,
  ) {}

  /** Whether TTS is configured for this account (hosted speech key or BYOK speech connection). */
  async configured(userId: string): Promise<boolean> {
    return this.voice.configured(userId);
  }

  /**
   * Synthesizes `input.text` in the bot's configured voice, attaches it to
   * `input.messageId` as a `VOICE_NOTE`, and announces it live in the thread.
   */
  async sendVoiceNote(input: SendVoiceNoteInput): Promise<SentVoiceNote> {
    const text = speakable(input.text, VOICE_NOTE_MAX_CHARS);
    if (text === '') {
      throw new BadRequestException('Voice note text contains no speakable words.');
    }

    const voiceId = await botVoiceId(this.prisma, input.userId, input.botId, this.voiceConfig.speech);
    const audio =
      typeof this.voice.speakStreamed === 'function'
        ? await this.voice.speakStreamed(input.userId, text, voiceId, undefined, input.signal)
        : await this.voice.speak(input.userId, text, voiceId, input.signal);

    const durationMs = spokenDurationMs(audio.length);
    const stored = await this.attachments.store(
      { userId: input.userId },
      {
        originalname: 'voice-note.mp3',
        mimetype: 'audio/mpeg',
        size: audio.length,
        buffer: Buffer.from(audio),
      },
      { kind: 'VOICE_NOTE', durationMs },
    );

    try {
      await this.attachments.claimForMessage(input.userId, stored.id, input.messageId);
    } catch (error) {
      await this.attachments
        .removeUnclaimed(input.userId, stored.id, RESERVATION_CLEANUP_MS)
        .catch(() => undefined);
      throw error;
    }

    this.events.emitMessageAttachments(
      input.botId,
      input.messageId,
      [
        {
          id: stored.id,
          messageId: input.messageId,
          filename: stored.filename,
          mimeType: stored.mimeType,
          sizeBytes: stored.sizeBytes,
          storageKey: stored.storageKey,
          kind: stored.kind,
          durationMs: stored.durationMs,
        },
      ],
      input.toolCallId,
    );

    return { attachmentId: stored.id, durationMs };
  }

  /** Start the clip and return at once. */
  replyAloud(run: SpokenRun): void {
    trackWorkerTask(
      run.runId,
      this.speakReply(run).catch((error: unknown) => {
        this.logger.warn('voice.reply.failed', {
          botId: run.botId,
          runId: run.runId,
          errorName: error instanceof Error ? error.name : typeof error,
        });
      }),
    );
  }

  /** The clip's attachment id, or null when this run is not answered aloud. */
  async speakReply(run: SpokenRun): Promise<string | null> {
    const candidateTriggers = [
      ...new Set([run.triggerMessageId, ...(run.triggerMessageIds ?? [])]),
    ];
    const spoken = await this.prisma.attachment.count({
      where: {
        messageId: { in: candidateTriggers },
        kind: 'VOICE_NOTE',
        message: {
          author: 'USER',
          conversation: { botId: run.botId, bot: { userId: run.userId } },
        },
      },
    });
    if (spoken === 0) return null;

    // If the bot already sent a voice note explicitly during this request (e.g.
    // via `send_voice_note`), avoid synthesizing a duplicate automatic reply.
    const alreadySpoken = await this.prisma.attachment.count({
      where: {
        kind: 'VOICE_NOTE',
        message: {
          conversationId: run.threadId,
          author: { in: ['BOT', 'TOOL'] },
          run: { triggerMessageId: run.triggerMessageId },
          conversation: { botId: run.botId, bot: { userId: run.userId } },
        },
      },
    });
    if (alreadySpoken > 0) return null;

    // D-250: look across all runs answering this trigger (continuations, tool-only
    // final runs, and stall/limit closing runs) so multi-run replies are never dropped.
    // D-259: and read the reply each run stored, so step text is never spoken.
    const reply = await findRequestReply(
      this.prisma,
      { userId: run.userId, botId: run.botId, threadId: run.threadId },
      run.triggerMessageId,
    );
    if (reply === null) return null;
    const text = speakable(reply.content);
    if (text === '') return null;

    const voiceId = await botVoiceId(this.prisma, run.userId, run.botId, this.voiceConfig.speech);
    const audio =
      typeof this.voice.speakStreamed === 'function'
        ? await this.voice.speakStreamed(run.userId, text, voiceId, run.onChunk)
        : await this.voice.speak(run.userId, text, voiceId);

    const stored = await this.attachments.store(
      { userId: run.userId },
      {
        originalname: 'spoken-reply.mp3',
        mimetype: 'audio/mpeg',
        size: audio.length,
        buffer: Buffer.from(audio),
      },
      { kind: 'VOICE_NOTE', durationMs: spokenDurationMs(audio.length) },
    );
    await this.attachments.claimForMessage(run.userId, stored.id, reply.id);
    this.events.emitMessageAttachments(run.botId, reply.id, [
      {
        id: stored.id,
        messageId: reply.id,
        filename: stored.filename,
        mimeType: stored.mimeType,
        sizeBytes: stored.sizeBytes,
        storageKey: stored.storageKey,
        kind: stored.kind,
        durationMs: stored.durationMs,
      },
    ]);
    return stored.id;
  }
}
