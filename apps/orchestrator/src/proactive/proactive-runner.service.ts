import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { ProactiveRunOutcome, ProactiveRunResponse } from '@crewaid/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { ModelResolutionService } from '../models/model-resolution.service.js';
import { ModelSetupError } from '../models/model-setup-error.js';
import {
  IncludedModelsUnavailableError,
  ModelAllowanceExhaustedError,
} from '../models/included-models.port.js';
import { MessagesService } from '../messages/messages.service.js';
import { TurnEventBus } from '../agent/turn-event.bus.js';
import { TanStackTurns } from '../agent/tanstack-turns.js';
import { AgentAttachmentService } from '../agent/agent-attachment.service.js';
import { DelegateTaskService, type BackgroundPrepResult } from '../interbot/delegate-task.service.js';
import type { StagedPrepAttachment } from '../interbot/prep-policy.js';
import {
  readProactivePrepMaxSteps,
  readProactivePrepTimeoutMs,
} from './proactive.config.js';
import {
  computeNextDueAt,
  deterministicJitterMinutes,
  isWithinQuietHours,
  nextQuietEndAt,
} from './proactive-schedule.js';
import { ProactiveService, serializeInitiativeSummary } from './proactive.service.js';
import { CrewDigestService } from './crew-digest.service.js';
import { ProactiveGateService, type GateDecisionOutcome } from './proactive-gate.service.js';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function isModelUnavailableError(error: unknown): boolean {
  return (
    error instanceof ModelSetupError ||
    error instanceof ModelAllowanceExhaustedError ||
    error instanceof IncludedModelsUnavailableError
  );
}

function buildDeliveryPrompt(
  decision: GateDecisionOutcome,
  prep: BackgroundPrepResult | undefined,
  mainBotName: string,
): string {
  const prefix =
    decision.decision === 'CHECK_IN'
      ? '[System Event] Proactive check-in:'
      : '[System Event] Proactive initiative:';
  const lines: string[] = [
    `${prefix} "${decision.title}"`,
    '',
    `You are ${mainBotName}, the user's Chief of Staff reaching out proactively.`,
    'Write directly like a thoughtful teammate — NEVER say "As a proactive system event" or mention system prompts.',
    'Keep the message concise, natural, and focused on ONE clear next question or recommendation.',
    'NEVER claim external actions were sent or executed; always ask the user before any external send or mutation.',
    '',
    `Pitch / Question: ${decision.questionOrPitch}`,
  ];
  if (prep !== undefined) {
    lines.push('', `Background prep summary (${prep.botName}):`, prep.summary.trim());
    if (prep.stagedAttachments.length > 0) {
      lines.push(
        '',
        'Staged attachments attached automatically to your reply (use present_visual if a visual/handoff summary helps):',
        ...prep.stagedAttachments.map(
          (a) => `- ${a.filename} (attachmentId=${a.attachmentId}${a.summary ? `: ${a.summary}` : ''})`,
        ),
      );
    }
  }
  return lines.join('\n');
}

/**
 * Orchestrates the end-to-end Chief of Staff pass for one account:
 * zero-token pre-filters -> Stage 1 utility gate -> optional bounded Stage 2
 * background prep -> Main Bot delivery turn with fail-silent rollback.
 */
@Injectable()
export class ProactiveRunnerService {
  private readonly logger = new Logger(ProactiveRunnerService.name);
  private readonly prepMaxSteps = readProactivePrepMaxSteps(process.env['PROACTIVE_PREP_MAX_STEPS']);
  private readonly prepTimeoutMs = readProactivePrepTimeoutMs(
    process.env['PROACTIVE_PREP_TIMEOUT_MS'],
  );

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ProactiveService) private readonly proactive: ProactiveService,
    @Inject(CrewDigestService) private readonly digest: CrewDigestService,
    @Inject(ProactiveGateService) private readonly gate: ProactiveGateService,
    @Inject(ModelResolutionService) private readonly models: ModelResolutionService,
    @Inject(MessagesService) private readonly messages: MessagesService,
    @Inject(TurnEventBus) private readonly events: TurnEventBus,
    @Inject(DelegateTaskService) private readonly delegates: DelegateTaskService,
    @Optional() @Inject(AgentAttachmentService) private readonly agentAttachments?: AgentAttachmentService,
    @Optional() @Inject(TanStackTurns) private readonly turns?: TanStackTurns,
  ) {}

  async runForUser(
    userId: string,
    options: { readonly manual?: boolean; readonly now?: Date } = {},
  ): Promise<ProactiveRunResponse> {
    const manual = options.manual === true;
    const now = options.now ?? new Date();
    const { settings, timezone } = await this.proactive.ensureSettings(userId);

    const advanceSchedule = (fromNow: Date, minAt?: Date): Date =>
      computeNextDueAt({
        now: fromNow,
        timezone,
        cadence: settings.cadence,
        customDays: settings.customDays,
        preferredHour: settings.preferredHour,
        quietStartHour: settings.quietStartHour,
        quietEndHour: settings.quietEndHour,
        jitterMinutes: deterministicJitterMinutes(userId),
        ...(minAt !== undefined && { minAt }),
      });

    if (!manual) {
      if (!settings.enabled || settings.pausedByBackoffAt !== null) {
        return { outcome: 'suppressed' };
      }
      if (settings.nextDueAt !== null && now < settings.nextDueAt) {
        return { outcome: 'suppressed' };
      }
      if (isWithinQuietHours(now, timezone, settings.quietStartHour, settings.quietEndHour)) {
        const wakeAt = nextQuietEndAt(now, timezone, settings.quietEndHour);
        const rescheduled = new Date(
          wakeAt.getTime() + deterministicJitterMinutes(userId) * 60_000,
        );
        await this.prisma.proactiveSettings.update({
          where: { userId },
          data: { nextDueAt: rescheduled },
        });
        return { outcome: 'suppressed' };
      }
    }

    const reconciled = await this.proactive.reconcilePendingInitiatives(userId, now);
    if (!manual && reconciled.backoffPaused) {
      return { outcome: 'suppressed' };
    }

    if (!manual) {
      const weekAgo = new Date(now.getTime() - WEEK_MS);
      const deliveredThisWeek = await this.prisma.initiative.count({
        where: { userId, createdAt: { gte: weekAgo } },
      });
      if (deliveredThisWeek >= settings.maxPerWeek) {
        const oldest = await this.prisma.initiative.findMany({
          where: { userId, createdAt: { gte: weekAgo } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: 1,
          select: { createdAt: true },
        });
        const opensAt = oldest[0] !== undefined ? new Date(oldest[0].createdAt.getTime() + WEEK_MS) : now;
        await this.prisma.proactiveSettings.update({
          where: { userId },
          data: { nextDueAt: advanceSchedule(now, opensAt) },
        });
        return { outcome: 'suppressed' };
      }
    }

    const mainBot = await this.findIdleMainBot(userId);
    if (mainBot === null) {
      return { outcome: 'busy' };
    }

    // Quiet skip if no utility model is configured or cloud allowance is spent.
    try {
      await this.models.resolveUtility(userId);
    } catch (error) {
      if (isModelUnavailableError(error)) {
        await this.prisma.proactiveSettings.update({
          where: { userId },
          data: { lastEvaluatedAt: now, nextDueAt: advanceSchedule(now) },
        });
        return { outcome: 'no_model' };
      }
      throw error;
    }

    const crewDigest = await this.digest.build(
      userId,
      { mutedBotIds: settings.mutedBotIds },
      timezone,
      now,
    );

    let gateOutcome;
    try {
      gateOutcome = await this.gate.evaluate(userId, settings.mode, crewDigest);
    } catch (error) {
      await this.prisma.proactiveSettings.update({
        where: { userId },
        data: { lastEvaluatedAt: now, nextDueAt: advanceSchedule(now) },
      });
      if (isModelUnavailableError(error)) {
        return { outcome: 'no_model' };
      }
      this.logger.warn(
        `Stage 1 proactive evaluation failed for ${userId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return { outcome: 'silent' };
    }

    if (gateOutcome.kind === 'silent') {
      await this.prisma.proactiveSettings.update({
        where: { userId },
        data: { lastEvaluatedAt: now, nextDueAt: advanceSchedule(now) },
      });
      return { outcome: 'silent' };
    }

    if (gateOutcome.kind === 'suppressed') {
      await this.prisma.proactiveSettings.update({
        where: { userId },
        data: { lastEvaluatedAt: now, nextDueAt: advanceSchedule(now) },
      });
      return { outcome: 'suppressed' };
    }

    let prep: BackgroundPrepResult | undefined;
    if (gateOutcome.decision === 'PREP_AND_PROPOSE' && settings.mode === 'HYBRID') {
      const targetBotId = gateOutcome.targetBotId ?? mainBot.id;
      try {
        prep = await this.delegates.runBackgroundPrep({
          userId,
          targetBotId,
          goal: gateOutcome.prepObjective ?? gateOutcome.questionOrPitch,
          goalId: gateOutcome.goalId ?? undefined,
          maxSteps: this.prepMaxSteps,
          timeoutMs: this.prepTimeoutMs,
        });
      } catch (error) {
        this.logger.warn(
          `Stage 2 background prep threw for ${userId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        await this.prisma.proactiveSettings.update({
          where: { userId },
          data: { lastEvaluatedAt: now, nextDueAt: advanceSchedule(now) },
        });
        return { outcome: 'prep_empty' };
      }

      const emptyPrep =
        prep.status === 'failed' ||
        (prep.summary.trim() === '' && prep.stagedAttachments.length === 0) ||
        (prep.status === 'blocked' &&
          (prep.summary.trim() === '' || prep.stagedAttachments.length === 0));

      if (emptyPrep) {
        await this.agentAttachments?.discardStaged(userId, prep.stagedAttachments);
        await this.prisma.proactiveSettings.update({
          where: { userId },
          data: { lastEvaluatedAt: now, nextDueAt: advanceSchedule(now) },
        });
        return { outcome: 'prep_empty' };
      }

      // Re-verify the user did not start chatting with MAIN while prep ran.
      const stillIdle = await this.findIdleMainBot(userId);
      if (stillIdle === null) {
        await this.agentAttachments?.discardStaged(userId, prep.stagedAttachments);
        return { outcome: 'busy' };
      }
    }

    const initiativeKind =
      gateOutcome.decision === 'CHECK_IN'
        ? 'CHECK_IN'
        : gateOutcome.decision === 'PREP_AND_PROPOSE'
          ? 'PREPARED_BRIEF'
          : 'SUGGESTION';
    const summaryText =
      prep !== undefined ? prep.summary.trim() || gateOutcome.questionOrPitch : gateOutcome.questionOrPitch;

    const initiative = await this.prisma.initiative.create({
      data: {
        userId,
        kind: initiativeKind,
        status: 'PROPOSED',
        topicKey: gateOutcome.topicKey,
        title: gateOutcome.title,
        summary: summaryText,
        rationale: gateOutcome.rationale,
        targetBotId: gateOutcome.targetBotId,
        goalId: gateOutcome.goalId,
      },
    });

    const triggerContent = buildDeliveryPrompt(gateOutcome, prep, mainBot.name);
    let triggerId: string | null = null;
    const stagedList: readonly StagedPrepAttachment[] = prep?.stagedAttachments ?? [];

    try {
      const trigger = await this.messages.createUserMessage(
        userId,
        mainBot.id,
        { content: triggerContent },
        {
          ...(gateOutcome.goalId !== null && { goalId: gateOutcome.goalId }),
          initiativeId: initiative.id,
        },
      );
      triggerId = trigger.id;

      await this.turns?.startStored(userId, mainBot.id, {
        id: trigger.id,
        content: trigger.content,
        chainId: trigger.chainId,
        hopCount: 0,
        initiativeId: initiative.id,
        proactiveDelivery: true,
        ...(prep !== undefined &&
          stagedList.length > 0 && {
            stagedPrep: {
              publisherBotId: prep.botId,
              ...(gateOutcome.goalId !== null && { goalId: gateOutcome.goalId }),
              attachments: stagedList,
            },
          }),
      });
    } catch (error) {
      this.logger.warn(
        `Main Bot proactive delivery failed for ${userId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      await this.rollbackTentativeDelivery(userId, mainBot.conversationId, initiative.id, triggerId, stagedList);
      await this.prisma.proactiveSettings.update({
        where: { userId },
        data: { lastEvaluatedAt: now, nextDueAt: advanceSchedule(now) },
      });
      return { outcome: prep !== undefined ? 'prep_empty' : 'busy' };
    }

    const [visibleReply, triggerTurn] = await Promise.all([
      this.prisma.message.findFirst({
        where: {
          conversationId: mainBot.conversationId,
          conversation: { bot: { userId } },
          initiativeId: initiative.id,
          author: 'BOT',
          content: { not: '' },
        },
        orderBy: { sequence: 'desc' },
        select: { id: true },
      }),
      triggerId === null
        ? Promise.resolve(null)
        : this.prisma.agentTurn.findFirst({
            where: {
              triggerMessageId: triggerId,
              conversationId: mainBot.conversationId,
              bot: { userId },
            },
            orderBy: { sequence: 'desc' },
            select: { status: true },
          }),
    ]);

    if (visibleReply === null || triggerTurn?.status !== 'completed') {
      await this.rollbackTentativeDelivery(userId, mainBot.conversationId, initiative.id, triggerId, stagedList);
      // A turn that ran and came to nothing has already paid for the gate, the
      // prep and itself. Left due, the next sweep would pay for all three again,
      // and keep doing so for as long as the turn fails. With no turn, the
      // person's own message got there first, and trying again soon is right.
      if (triggerTurn !== null) {
        await this.prisma.proactiveSettings.update({
          where: { userId },
          data: { lastEvaluatedAt: now, nextDueAt: advanceSchedule(now) },
        });
      }
      return { outcome: 'busy' };
    }

    let delivered = await this.prisma.initiative.findFirst({
      where: { id: initiative.id, userId },
      include: { targetBot: { select: { name: true } } },
    });
    if (delivered !== null && delivered.mainMessageId === null) {
      await this.prisma.initiative.updateMany({
        where: { id: initiative.id, userId, mainMessageId: null },
        data: { mainMessageId: visibleReply.id },
      });
      delivered = await this.prisma.initiative.findFirst({
        where: { id: initiative.id, userId },
        include: { targetBot: { select: { name: true } } },
      });
    }

    await this.prisma.proactiveSettings.update({
      where: { userId },
      data: {
        lastEvaluatedAt: now,
        lastDeliveredAt: now,
        nextDueAt: advanceSchedule(now),
      },
    });
    this.events.emitProactiveUpdated(userId, {
      initiativeId: initiative.id,
      reason: 'created',
    });

    const outcome: ProactiveRunOutcome = 'delivered';
    return delivered === null
      ? { outcome }
      : { outcome, initiative: serializeInitiativeSummary(delivered) };
  }

  private async findIdleMainBot(
    userId: string,
  ): Promise<{ readonly id: string; readonly name: string; readonly conversationId: string } | null> {
    const mainBot = await this.prisma.bot.findFirst({
      where: { userId, kind: 'MAIN' },
      select: {
        id: true,
        name: true,
        status: true,
        conversation: { select: { id: true } },
      },
    });
    if (mainBot === null || mainBot.conversation === null || mainBot.status !== 'IDLE') {
      return null;
    }
    const [activeTurn, pendingInterrupts] = await Promise.all([
      this.prisma.agentTurn.findFirst({
        where: { activeKey: mainBot.id, botId: mainBot.id, bot: { userId } },
        select: { id: true },
      }),
      this.prisma.runInterrupt.count({
        where: { userId, status: 'pending', run: { botId: mainBot.id, bot: { userId } } },
      }),
    ]);
    if (activeTurn !== null || pendingInterrupts > 0) {
      return null;
    }
    return {
      id: mainBot.id,
      name: mainBot.name,
      conversationId: mainBot.conversation.id,
    };
  }

  private async rollbackTentativeDelivery(
    userId: string,
    conversationId: string,
    initiativeId: string,
    triggerId: string | null,
    staged: readonly StagedPrepAttachment[],
  ): Promise<void> {
    await Promise.all([
      this.agentAttachments?.discardStaged(userId, staged).catch(() => undefined),
      this.prisma.initiative.deleteMany({ where: { id: initiativeId, userId } }),
      this.prisma.message.deleteMany({
        where: {
          conversationId,
          conversation: { bot: { userId } },
          OR: [{ initiativeId }, ...(triggerId !== null ? [{ id: triggerId }] : [])],
        },
      }),
    ]);
  }
}
