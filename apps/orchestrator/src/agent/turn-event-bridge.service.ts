import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { isHiddenOperatorMessage, projectPublicSpeech, type ServerFrame } from '@crewaid/shared';
import type { ProcessPolicy } from '../common/process-policy.js';
import { PROCESS_POLICY } from '../common/queue-core.module.js';
import {
  WS_FRAME_CHANNEL,
  WsFrameBridgeEventSchema,
  type WsFrameBridgeEvent,
} from '../common/redis-bus.protocol.js';
import { RedisBusService } from '../common/redis-bus.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { findRequestReply } from './persistence/request-reply.js';
import { PolicyProposalSchema } from './policy/proposal-store.js';
import { TurnEventBus, type FrameAudience } from './turn-event.bus.js';

/** Project each event explicitly. New socket fields must never implicitly
 * become Redis fields, even when a frame has already passed wire validation. */
function toBridgeEvent(frame: ServerFrame, audience: FrameAudience): WsFrameBridgeEvent | null {
  const base = { v: 1 as const, eventId: frame.id };
  const { ts } = frame;
  if ('userId' in audience) {
    if (frame.type !== 'usage.notice' || frame.botId !== undefined) return null;
    const { kind, level, resetsAt } = frame.payload;
    return {
      ...base,
      kind: frame.type,
      userId: audience.userId,
      ts,
      payload: { kind, level, resetsAt },
    };
  }

  const botId = audience.botId;
  if (frame.botId !== botId || ('botId' in frame.payload && frame.payload.botId !== botId))
    return null;
  switch (frame.type) {
    case 'recording.state': {
      const { recordingId, state } = frame.payload;
      return { ...base, kind: frame.type, botId, ts, payload: { recordingId, state } };
    }
    case 'skill.compiled': {
      const { recordingId, skillId } = frame.payload;
      return { ...base, kind: frame.type, botId, ts, payload: { recordingId, skillId } };
    }
    case 'message.created':
      return { ...base, kind: 'rehydrate-message', botId, messageId: frame.payload.id };
    case 'approval.requested':
      return {
        ...base,
        kind: 'rehydrate-approval',
        botId,
        runId: frame.payload.turnId,
        toolCallId: frame.payload.toolCallId,
      };
    case 'run.settled': {
      const { threadId, runId, outcome, messageIds } = frame.payload;
      return { ...base, kind: 'rehydrate-settled', botId, threadId, runId, outcome, messageIds };
    }
    default:
      return null;
  }
}

type RehydratedFrame = { type: ServerFrame['type']; ts: number; payload: unknown };

@Injectable()
export class TurnEventBridgeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TurnEventBridgeService.name);
  private readonly chains = new Map<string, Promise<void>>();
  private unsubscribe?: () => void;
  private stopped = false;

  constructor(
    @Inject(TurnEventBus) private readonly bus: TurnEventBus,
    @Inject(RedisBusService) private readonly redisBus: RedisBusService,
    @Optional() @Inject(PROCESS_POLICY) private readonly policy: ProcessPolicy | undefined,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (!this.policy?.redisUrl) return;
    if (this.policy.role === 'worker') {
      this.bus.setRemotePublisher((frame, audience) => {
        const event = toBridgeEvent(frame, audience);
        if (event && WsFrameBridgeEventSchema.safeParse(event).success) {
          void this.redisBus.publish(WS_FRAME_CHANNEL, event);
        }
      });
      this.unsubscribe = () => this.bus.setRemotePublisher(null);
      return;
    }
    this.unsubscribe = this.redisBus.subscribe(WS_FRAME_CHANNEL, (raw) => this.receive(raw));
    await this.redisBus.whenSubscribed();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    this.unsubscribe?.();
  }

  private receive(raw: string): void {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      this.logger.warn('Dropped malformed JSON on Redis ws-frame channel');
      return;
    }
    const parsed = WsFrameBridgeEventSchema.safeParse(json);
    if (!parsed.success) {
      this.logger.warn('Dropped invalid Redis ws-frame event');
      return;
    }
    const event = parsed.data;
    // Keep slow ownership or content reads from reordering a bot's frames,
    // without blocking other bots or account-level notices.
    const key = 'botId' in event ? `bot:${event.botId}` : `user:${event.userId}`;
    const previous = this.chains.get(key) ?? Promise.resolve();
    const next = previous
      .then(() => this.processEvent(event))
      .catch(() => this.logger.warn(`Failed to process bridged ${event.kind} event`))
      .finally(() => {
        if (this.chains.get(key) === next) this.chains.delete(key);
      });
    this.chains.set(key, next);
  }

  private async processEvent(event: WsFrameBridgeEvent): Promise<void> {
    const id = event.eventId;
    if (this.stopped || this.bus.hasSeenExternalEvent(id)) return;
    if (event.kind === 'usage.notice') {
      // User-scoped notices have no bot. The socket's live account is the audience.
      this.bus.deliverExternalFrame(
        { id, type: event.kind, ts: event.ts, payload: event.payload },
        { userId: event.userId },
      );
      return;
    }
    const { botId } = event;
    const userId = await this.resolveBotOwner(botId);
    if (!userId || this.stopped) return;
    const frame = await this.rehydrate(userId, event);
    if (frame && !this.stopped) {
      this.bus.deliverExternalFrame({ id, botId, ...frame }, { botId });
    }
  }

  private async resolveBotOwner(botId: string): Promise<string | null> {
    const row = await this.prisma.bot.findUnique({
      where: { id: botId },
      select: { userId: true },
    });
    return row?.userId ?? null;
  }

  private async rehydrate(
    userId: string,
    event: Extract<WsFrameBridgeEvent, { botId: string }>,
  ): Promise<RehydratedFrame | null> {
    const { botId } = event;
    switch (event.kind) {
      case 'recording.state': {
        const recording = await this.prisma.recording.findFirst({
          where: { id: event.payload.recordingId, botId, bot: { userId } },
          select: { id: true },
        });
        return recording && { type: event.kind, ts: event.ts, payload: event.payload };
      }
      case 'skill.compiled': {
        const skill = await this.prisma.skill.findFirst({
          where: {
            id: event.payload.skillId,
            botId,
            sourceRecordingId: event.payload.recordingId,
            bot: { userId },
          },
          select: { name: true },
        });
        return (
          skill && {
            type: event.kind,
            ts: event.ts,
            payload: { ...event.payload, name: skill.name },
          }
        );
      }
      case 'rehydrate-message': {
        const row = await this.prisma.message.findFirst({
          where: { id: event.messageId, conversation: { botId, bot: { userId } } },
          include: { attachments: { where: { ownerId: userId } } },
        });
        if (!row || isHiddenOperatorMessage(row.author, row.content)) return null;
        return { type: 'message.created', ts: row.createdAt.getTime(), payload: row };
      }
      case 'rehydrate-approval': {
        const row = await this.prisma.runInterrupt.findFirst({
          where: {
            id: event.toolCallId,
            runId: event.runId,
            userId,
            status: 'pending',
            run: { botId, bot: { userId } },
          },
          select: { id: true, runId: true, requestedAt: true, payload: true },
        });
        if (!row) return null;
        const proposal = PolicyProposalSchema.safeParse(row.payload);
        if (!proposal.success) return null;
        const { toolName, args, binding } = proposal.data;
        return {
          type: 'approval.requested',
          ts: row.requestedAt.getTime(),
          payload: { botId, turnId: row.runId, toolCallId: row.id, toolName, args, binding },
        };
      }
      case 'rehydrate-settled':
        return this.rehydrateSettled(userId, event);
    }
  }

  private async rehydrateSettled(
    userId: string,
    event: Extract<WsFrameBridgeEvent, { kind: 'rehydrate-settled' }>,
  ): Promise<RehydratedFrame | null> {
    const { botId, threadId, runId, messageIds, outcome } = event;
    const run = await this.prisma.agentTurn.findFirst({
      where: { id: runId, botId, conversationId: threadId, bot: { userId } },
      select: { triggerMessageId: true, endedAt: true },
    });
    if (!run || !messageIds.includes(run.triggerMessageId)) return null;
    const ownedMessages = await this.prisma.message.findMany({
      where: {
        id: { in: messageIds },
        conversationId: threadId,
        conversation: { botId, bot: { userId } },
      },
      select: { id: true },
    });
    if (ownedMessages.length !== messageIds.length) return null;

    const reply = await findRequestReply(
      this.prisma,
      { userId, botId, threadId },
      run.triggerMessageId,
    );
    return {
      type: 'run.settled',
      ts: run.endedAt?.getTime() ?? Date.now(),
      payload: {
        botId,
        threadId,
        runId,
        messageIds,
        outcome,
        reply: reply ? projectPublicSpeech(reply.content) || null : null,
      },
    };
  }
}
