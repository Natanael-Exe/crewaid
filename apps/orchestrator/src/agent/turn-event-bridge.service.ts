import { trackWorkerTask } from '../common/worker-context.js';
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
import { openQuestionBots } from './persistence/open-questions.js';
import { findRequestReply } from './persistence/request-reply.js';
import { PolicyProposalSchema } from './policy/proposal-store.js';
import { TurnEventBus, type FrameAudience } from './turn-event.bus.js';

/** Project each event explicitly. New socket fields must never implicitly
 * become Redis fields, even when a frame has already passed wire validation. */
function toBridgeEvent(frame: ServerFrame, audience: FrameAudience): WsFrameBridgeEvent | null {
  const base = { v: 1 as const, eventId: frame.id };
  const { ts } = frame;
  if ('userId' in audience) {
    if (frame.botId !== undefined) return null;
    const user = { ...base, userId: audience.userId, ts };
    // Series firings only invalidate existing rows. Never send snapshots or
    // accept a delete notification that the receiver cannot owner-check.
    switch (frame.type) {
      case 'task.changed':
        return { ...user, kind: frame.type, payload: { taskId: frame.payload.taskId } };
      case 'goal.changed':
        return { ...user, kind: frame.type, payload: { goalId: frame.payload.goalId } };
      case 'project.changed':
        return { ...user, kind: frame.type, payload: { projectId: frame.payload.projectId } };
    }
    if (frame.type !== 'usage.notice') return null;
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
          trackWorkerTask(event.eventId, this.redisBus.publish(WS_FRAME_CHANNEL, event));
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
    const id = event.eventId;
    if (this.stopped) return;
    if (event.kind === 'usage.notice') {
      // User-scoped notices have no bot. The socket's live account is the audience.
      this.bus.deliverExternalFrame(
        { id, type: event.kind, ts: event.ts, payload: event.payload },
        { userId: event.userId },
      );
      return;
    }
    if ('userId' in event) {
      void this.deliverWork(event).catch(() =>
        this.logger.warn('Could not verify Work event owner'),
      );
      return;
    }
    const { botId } = event;
    this.bus.enqueueExternalBotFrame(botId, id, async (userId) => {
      if (this.stopped) return null;
      const frame = await this.rehydrate(userId, event);
      return frame && !this.stopped ? { id, botId, ...frame } : null;
    });
  }

  private async deliverWork(
    event: Extract<
      WsFrameBridgeEvent,
      { kind: 'task.changed' | 'goal.changed' | 'project.changed' }
    >,
  ): Promise<void> {
    const { userId } = event;
    const owned =
      event.kind === 'task.changed'
        ? await this.prisma.task.findFirst({
            where: { id: event.payload.taskId, userId },
            select: { id: true },
          })
        : event.kind === 'goal.changed'
          ? await this.prisma.goal.findFirst({
              where: { id: event.payload.goalId, userId },
              select: { id: true },
            })
          : await this.prisma.project.findFirst({
              where: { id: event.payload.projectId, userId },
              select: { id: true },
            });
    if (owned && !this.stopped)
      this.bus.deliverExternalFrame(
        { id: event.eventId, type: event.kind, ts: event.ts, payload: event.payload },
        { userId },
      );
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
        openQuestion: (await openQuestionBots(this.prisma, userId, botId)).has(botId),
      },
    };
  }
}
