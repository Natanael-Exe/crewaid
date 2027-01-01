import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { toolResultFailed, VOICE_ALLOWANCE_EXHAUSTED_CODE } from '@crewaid/shared';
import {
  agentInstructions,
  VOICE_NOTE_INSTRUCTIONS,
} from '../src/agent/agent-instructions.js';
import { SPOKEN_NOTE } from '../src/agent/execution/provider-context.js';
import type { ToolExecutionOptions } from '../src/agent/tool-contract.js';
import { ToolRegistry, type ToolContext } from '../src/agent/tool-registry.js';
import {
  assembleTurn,
  type TurnAssemblyInput,
  type TurnAssemblyServices,
} from '../src/agent/turn-assembly.js';
import {
  VOICE_NOTE_BEHAVIOR,
  voiceTools,
  type VoiceNoteSender,
} from '../src/agent/voice-tools.js';
import type { TurnEventBus } from '../src/agent/turn-event.bus.js';
import type { AttachmentsService } from '../src/attachments/attachments.service.js';
import { RunSettlementService } from '../src/chat/run-settlement.service.js';
import type { StructuredLogger } from '../src/logging/structured-logger.js';
import type { MessagesService } from '../src/messages/messages.service.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { SpokenReplyService } from '../src/voice/spoken-reply.service.js';
import type { VoiceService } from '../src/voice/voice.service.js';

function stubContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    userId: 'user-1',
    botId: 'bot-1',
    attachmentHost: vi.fn().mockResolvedValue('tr_msg_1'),
    trigger: { id: 'trig-1', chainId: null, hopCount: 0 },
    browser: () => Promise.reject(new Error('not used')),
    session: () => Promise.reject(new Error('not used')),
    useIdentity: () => Promise.reject(new Error('not used')),
    ...overrides,
  };
}

function stubOptions(overrides: Partial<ToolExecutionOptions> = {}): ToolExecutionOptions {
  return {
    toolCallId: 'call-1',
    messages: [],
    abortSignal: new AbortController().signal,
    ...overrides,
  };
}

describe('send_voice_note tool', () => {
  it('synthesizes and attaches a voice note through VoiceNoteSender and reports duration', async () => {
    const sendVoiceNote = vi.fn().mockResolvedValue({
      attachmentId: 'att-voice-1',
      durationMs: 14_400,
    });
    const voiceNotes: VoiceNoteSender = {
      configured: vi.fn().mockResolvedValue(true),
      sendVoiceNote,
    };
    const [entry] = voiceTools({ voiceNotes });
    expect(entry?.name).toBe('send_voice_note');
    expect(entry?.behavior).toEqual(VOICE_NOTE_BEHAVIOR);
    expect(entry?.behavior.forbidSecretResolution).toBe(true);
    expect(entry?.behavior.effect).toBe('read');

    const ctx = stubContext({ announceToolCallId: 'call-announced' });
    const built = entry!.build(ctx);
    const options = stubOptions({ toolCallId: 'call-1' });
    const result = await built.execute?.(
      { text: 'Here is the quick summary of your strategy.' },
      options,
    );

    expect(ctx.attachmentHost).toHaveBeenCalledWith('call-1');
    expect(sendVoiceNote).toHaveBeenCalledWith({
      userId: 'user-1',
      botId: 'bot-1',
      messageId: 'tr_msg_1',
      toolCallId: 'call-announced',
      text: 'Here is the quick summary of your strategy.',
      signal: options.abortSignal,
    });
    expect(result).toContain('Voice note sent (14s, attachmentId=att-voice-1).');
    expect(result).toContain('do not repeat it in text');
  });

  it('formats allowance, missing-key, unreachable, and abort failures and tells the bot to ask before sending text', async () => {
    const runWithError = async (err: unknown) => {
      const voiceNotes: VoiceNoteSender = {
        configured: vi.fn().mockResolvedValue(true),
        sendVoiceNote: vi.fn().mockRejectedValue(err),
      };
      const [entry] = voiceTools({ voiceNotes });
      const built = entry!.build(stubContext());
      return built.execute?.({ text: 'Hello' }, stubOptions());
    };

    const exhausted = await runWithError(
      new HttpException(
        {
          statusCode: 402,
          code: VOICE_ALLOWANCE_EXHAUSTED_CODE,
          usage: 'speak',
          message: 'This period’s spoken-reply minutes are used up.',
        },
        HttpStatus.PAYMENT_REQUIRED,
      ),
    );
    expect(exhausted).toContain('send_voice_note failed: This period’s spoken-reply minutes are used up.');
    expect(exhausted).toContain('ask whether they want you to reply with the text instead');
    expect(toolResultFailed('send_voice_note', exhausted)).toBe(true);

    const missingKey = await runWithError(
      new ConflictException('Voice needs a Fish Audio key: add one under Settings → Models'),
    );
    expect(missingKey).toContain(
      'send_voice_note failed: Voice needs a Fish Audio key: add one under Settings → Models',
    );
    expect(missingKey).toContain('ask whether they want you to reply with the text instead');

    const unreachable = await runWithError(
      new BadGatewayException('The speech service could not be reached. Try again.'),
    );
    expect(unreachable).toContain(
      'send_voice_note failed: The speech service could not be reached. Try again.',
    );
    expect(unreachable).toContain('do not send the full spoken text unless they ask');

    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    const cancelled = await runWithError(abortErr);
    expect(cancelled).toContain('send_voice_note failed: Voice synthesis was cancelled.');
    expect(cancelled).toContain('ask whether they want you to reply with the text instead');
  });

  it('guides voice-triggered replies to use send_voice_note instead of streaming spoken text first', () => {
    expect(SPOKEN_NOTE).toContain('voice message');
    expect(SPOKEN_NOTE).toContain('send_voice_note');
    expect(SPOKEN_NOTE).toContain('ask whether they want the written reply instead');
    expect(VOICE_NOTE_INSTRUCTIONS).toContain('Do not write out the spoken script as chat text');
    expect(VOICE_NOTE_INSTRUCTIONS).toContain('ask whether they want you to reply with the text instead');
  });
});

describe('SpokenReplyService.sendVoiceNote and deduplication', () => {
  function makeService(overrides: {
    botVoiceId?: string | null;
    audio?: Uint8Array;
    claimError?: Error;
    triggerVoiceCount?: number;
    alreadySpokenCount?: number;
  } = {}) {
    const audio = overrides.audio ?? new Uint8Array(32_000); // ~2s at 128 kbps
    let countCall = 0;
    const prisma = {
      botVoice: {
        findFirst: vi
          .fn()
          .mockResolvedValue(
            overrides.botVoiceId === undefined || overrides.botVoiceId === null
              ? null
              : { voiceId: overrides.botVoiceId },
          ),
      },
      attachment: {
        count: vi.fn().mockImplementation(async () => {
          countCall += 1;
          return countCall === 1
            ? (overrides.triggerVoiceCount ?? 1)
            : (overrides.alreadySpokenCount ?? 0);
        }),
      },
    } as unknown as PrismaService;

    const voice = {
      configured: vi.fn().mockResolvedValue(true),
      speakStreamed: vi.fn().mockResolvedValue(audio),
      speak: vi.fn().mockResolvedValue(audio),
    } as unknown as VoiceService;

    const attachments = {
      store: vi.fn().mockResolvedValue({
        id: 'att-stored-1',
        filename: 'voice-note.mp3',
        mimeType: 'audio/mpeg',
        sizeBytes: audio.length,
        storageKey: '2026-12-31/voice-note.mp3',
        kind: 'VOICE_NOTE',
        durationMs: 2000,
      }),
      claimForMessage:
        overrides.claimError === undefined
          ? vi.fn().mockResolvedValue(undefined)
          : vi.fn().mockRejectedValue(overrides.claimError),
      removeUnclaimed: vi.fn().mockResolvedValue(undefined),
    } as unknown as AttachmentsService;

    const events = {
      emitMessageAttachments: vi.fn(),
    } as unknown as TurnEventBus;

    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as unknown as StructuredLogger;

    const service = new SpokenReplyService(
      prisma,
      voice,
      attachments,
      events,
      logger,
      { speech: 'fish', calls: 'fish' },
    );
    return { service, prisma, voice, attachments, events };
  }

  it('synthesizes prose in the bot voice, stores as VOICE_NOTE, claims it, and emits attachment event', async () => {
    const { service, voice, attachments, events } = makeService({ botVoiceId: 'fish-voice-42' });
    const signal = new AbortController().signal;

    const sent = await service.sendVoiceNote({
      userId: 'user-1',
      botId: 'bot-1',
      messageId: 'tr_msg_1',
      toolCallId: 'call-1',
      text: '**Strategy review**: lead with roofing.',
      signal,
    });

    expect(voice.speakStreamed).toHaveBeenCalledWith(
      'user-1',
      'Strategy review: lead with roofing.',
      'fish-voice-42',
      undefined,
      signal,
    );
    expect(attachments.store).toHaveBeenCalledWith(
      { userId: 'user-1' },
      expect.objectContaining({
        originalname: 'voice-note.mp3',
        mimetype: 'audio/mpeg',
      }),
      expect.objectContaining({ kind: 'VOICE_NOTE' }),
    );
    expect(attachments.claimForMessage).toHaveBeenCalledWith(
      'user-1',
      'att-stored-1',
      'tr_msg_1',
    );
    expect(events.emitMessageAttachments).toHaveBeenCalledWith(
      'bot-1',
      'tr_msg_1',
      [
        expect.objectContaining({
          id: 'att-stored-1',
          messageId: 'tr_msg_1',
          kind: 'VOICE_NOTE',
        }),
      ],
      'call-1',
    );
    expect(sent.attachmentId).toBe('att-stored-1');
    expect(sent.durationMs).toBeGreaterThan(0);
  });

  it('cleans up unclaimed attachment when claimForMessage fails', async () => {
    const { service, attachments, events } = makeService({
      claimError: new Error('message gone'),
    });
    await expect(
      service.sendVoiceNote({
        userId: 'user-1',
        botId: 'bot-1',
        messageId: 'tr_missing',
        text: 'Hello there.',
      }),
    ).rejects.toThrow('message gone');

    expect(attachments.removeUnclaimed).toHaveBeenCalledWith(
      'user-1',
      'att-stored-1',
      expect.any(Number),
    );
    expect(events.emitMessageAttachments).not.toHaveBeenCalled();
  });

  it('rejects markup-only input with no speakable words', async () => {
    const { service, voice } = makeService();
    await expect(
      service.sendVoiceNote({
        userId: 'user-1',
        botId: 'bot-1',
        messageId: 'tr_msg_1',
        text: '---\n\n',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(voice.speakStreamed).not.toHaveBeenCalled();
  });

  it('skips automatic speakReply when the turn already sent a VOICE_NOTE via send_voice_note', async () => {
    const { service, voice } = makeService({
      triggerVoiceCount: 1,
      alreadySpokenCount: 1,
    });
    const result = await service.speakReply({
      userId: 'user-1',
      botId: 'bot-1',
      threadId: 'thread-1',
      runId: 'run-1',
      triggerMessageId: 'trig-1',
    });
    expect(result).toBeNull();
    expect(voice.speakStreamed).not.toHaveBeenCalled();
  });
});

describe('RunSettlementService voiceNoteOffered gating', () => {
  it('does not trigger detached post-settlement replyAloud when send_voice_note was offered on the turn', async () => {
    const replyAloud = vi.fn();
    const settlement = new RunSettlementService(
      {
        $queryRaw: vi.fn().mockResolvedValue([]),
        agentTurn: {
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([]),
        },
        message: {
          findFirst: vi.fn().mockResolvedValue({ sequence: 5, content: 'Could not generate voice note.' }),
          findMany: vi
            .fn()
            .mockResolvedValueOnce([{ id: 'msg_voice_1' }])
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([]),
        },
        $transaction: vi.fn(async () => new Set(['run_1'])),
      } as unknown as PrismaService,
      { emitRunSettled: vi.fn(), emitCreated: vi.fn() } as unknown as TurnEventBus,
      { createSystemMessage: vi.fn() } as unknown as MessagesService,
      { replyAloud } as unknown as SpokenReplyService,
    );

    await settlement.settle(
      {
        userId: 'user-1',
        botId: 'bot-1',
        threadId: 'conv-1',
        runId: 'run-1',
        workerId: 'w1',
        epoch: 1,
      },
      { id: 'bot-1', name: 'Roman' } as never,
      { triggerMessageId: 'msg_voice_1', triggerContent: 'voice msg', chainId: null, hopCount: 0 },
      { status: 'completed', voiceNoteOffered: true },
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as StructuredLogger,
      vi.fn().mockResolvedValue(null),
    );

    expect(replyAloud).not.toHaveBeenCalled();
  });
});

describe('assembleTurn voice tool wiring', () => {
  function makeServices(voiceNotes?: VoiceNoteSender): TurnAssemblyServices {
    return {
      prisma: {
        bot: { findMany: vi.fn().mockResolvedValue([]) },
      } as unknown as PrismaService,
      tools: new ToolRegistry(),
      plugins: {
        toolsForBot: vi.fn().mockResolvedValue({
          tools: [],
          servers: [],
          unavailable: [],
          lazyNames: new Set(),
        }),
      } as unknown as TurnAssemblyServices['plugins'],
      voiceNotes,
      computers: {
        ensureReady: vi.fn(),
        prewarm: vi.fn(),
      } as unknown as TurnAssemblyServices['computers'],
      browsers: { connect: vi.fn() } as unknown as TurnAssemblyServices['browsers'],
      sessions: { restrictedFor: vi.fn() } as unknown as TurnAssemblyServices['sessions'],
      identities: { grant: vi.fn() } as unknown as TurnAssemblyServices['identities'],
      seats: { releaseSeatForBot: vi.fn() } as unknown as TurnAssemblyServices['seats'],
      policyState: { read: vi.fn() } as unknown as TurnAssemblyServices['policyState'],
      approvalHub: { register: vi.fn() } as unknown as TurnAssemblyServices['approvalHub'],
    };
  }

  function makeInput(warn = vi.fn()): TurnAssemblyInput {
    return {
      userId: 'user-1',
      bot: {
        id: 'bot-1',
        kind: 'STANDARD',
        name: 'Roman',
        role: 'Advisor',
        modelId: 'default',
        systemPrompt: '',
        autoReviewRules: null,
        approvalMode: 'ASK',
        sandboxId: null,
        group: null,
      },
      threadId: 'conv-1',
      runId: 'run-1',
      trigger: { id: 'msg-1', chainId: null, hopCount: 0 },
      attachmentHost: vi.fn().mockResolvedValue('tr_msg_1'),
      logger: { info: vi.fn(), warn, error: vi.fn() } as unknown as StructuredLogger,
      signal: new AbortController().signal,
      deferTools: true,
    };
  }

  it('registers send_voice_note eagerly and enables VOICE_NOTE_INSTRUCTIONS when voice is configured', async () => {
    const voiceNotes: VoiceNoteSender = {
      configured: vi.fn().mockResolvedValue(true),
      sendVoiceNote: vi.fn(),
    };
    const assembled = await assembleTurn(makeServices(voiceNotes), makeInput());

    expect(assembled.resolvedTools.toolSet['send_voice_note']).toBeDefined();
    expect(assembled.lazyToolNames.has('send_voice_note')).toBe(false);
    expect(assembled.instructions.hasVoiceNote).toBe(true);
    expect(assembled.resolvedTools.behaviorOf('send_voice_note')?.forbidSecretResolution).toBe(
      true,
    );

    const prompt = agentInstructions({
      ...assembled.instructions,
      availableTools: new Set(Object.keys(assembled.resolvedTools.toolSet)),
    });
    expect(prompt).toContain(VOICE_NOTE_INSTRUCTIONS);
  });

  it('omits send_voice_note when voice is not configured', async () => {
    const voiceNotes: VoiceNoteSender = {
      configured: vi.fn().mockResolvedValue(false),
      sendVoiceNote: vi.fn(),
    };
    const assembled = await assembleTurn(makeServices(voiceNotes), makeInput());

    expect(assembled.resolvedTools.toolSet['send_voice_note']).toBeUndefined();
    expect(assembled.instructions.hasVoiceNote).toBeUndefined();
  });

  it('degrades safely to false with a warning when voiceNotes.configured rejects', async () => {
    const warn = vi.fn();
    const voiceNotes: VoiceNoteSender = {
      configured: vi.fn().mockRejectedValue(new Error('db unreachable')),
      sendVoiceNote: vi.fn(),
    };
    const assembled = await assembleTurn(makeServices(voiceNotes), makeInput(warn));

    expect(assembled.resolvedTools.toolSet['send_voice_note']).toBeUndefined();
    expect(assembled.instructions.hasVoiceNote).toBeUndefined();
    expect(warn).toHaveBeenCalledWith('turn.voice.unavailable', {
      detail: 'db unreachable',
    });
  });
});
