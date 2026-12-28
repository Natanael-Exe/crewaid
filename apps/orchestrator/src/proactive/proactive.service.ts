import { trackWorkerTask } from '../common/worker-context.js';
import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { Initiative, ProactiveSettings as PrismaProactiveSettings } from '@prisma/client';
import {
  isHiddenOperatorMessage,
  type InitiativeStatus,
  type InitiativeSummary,
  type ProactiveHandoffResponse,
  type ProactiveInitiativesQuery,
  type ProactiveInitiativesResponse,
  type ProactiveRespondBody,
  type ProactiveRespondResponse,
  type ProactiveSettings,
  type ProactiveSettingsResponse,
  type UpdateProactiveSettingsBody,
} from '@crewaid/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { ModelResolutionService } from '../models/model-resolution.service.js';
import { ModelSetupError } from '../models/model-setup-error.js';
import {
  IncludedModelsUnavailableError,
  ModelAllowanceExhaustedError,
} from '../models/included-models.port.js';
import { MessagesService } from '../messages/messages.service.js';
import { MEMORY_FACT_MAX_CHARS, MemoryService } from '../memory/memory.service.js';
import { TurnEventBus } from '../agent/turn-event.bus.js';
import { TanStackTurns } from '../agent/tanstack-turns.js';
import {
  computeNextDueAt,
  deterministicJitterMinutes,
  effectiveTimezone,
  IMPLICIT_IGNORE_AGE_MS,
  initialNextDueAt,
} from './proactive-schedule.js';

function dismissMemoryDetail(topicKey: string): string {
  return `proactive:dismiss_angle:${topicKey}`;
}

function buildDismissMemoryText(title: string, topicKey: string, note?: string): string {
  const base = `Do not suggest or pursue '${title}' (${topicKey}).`;
  const withNote = note !== undefined && note.trim() !== '' ? `${base} Note: ${note.trim()}` : base;
  if (withNote.length <= MEMORY_FACT_MAX_CHARS) return withNote;
  return `${withNote.slice(0, MEMORY_FACT_MAX_CHARS - 3)}...`;
}

export function serializeProactiveSettings(
  row: PrismaProactiveSettings,
  mutedBotIdsOverride?: readonly string[],
): ProactiveSettings {
  return {
    userId: row.userId,
    enabled: row.enabled,
    cadence: row.cadence,
    customDays: [...row.customDays],
    preferredHour: row.preferredHour,
    quietStartHour: row.quietStartHour,
    quietEndHour: row.quietEndHour,
    mode: row.mode,
    maxPerWeek: row.maxPerWeek,
    pauseAfterIgnored: row.pauseAfterIgnored,
    mutedBotIds: [...(mutedBotIdsOverride ?? row.mutedBotIds)],
    lastEvaluatedAt: row.lastEvaluatedAt,
    lastDeliveredAt: row.lastDeliveredAt,
    nextDueAt: row.nextDueAt,
    pausedByBackoffAt: row.pausedByBackoffAt,
    consecutiveIgnored: row.consecutiveIgnored,
    updatedAt: row.updatedAt,
  };
}

export function serializeInitiativeSummary(
  row: Initiative & { readonly targetBot?: { readonly name: string } | null },
): InitiativeSummary {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    topicKey: row.topicKey,
    title: row.title,
    summary: row.summary,
    rationale: row.rationale,
    targetBotId: row.targetBotId,
    targetBotName: row.targetBot?.name ?? null,
    goalId: row.goalId,
    mainMessageId: row.mainMessageId,
    deliverableIds: [...row.deliverableIds],
    feedbackNote: row.feedbackNote,
    resolvedAt: row.resolvedAt,
    createdAt: row.createdAt,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

/** The green light as posted on MAIN, and what its turn starts from. */
interface AcceptedMessage {
  readonly botId: string;
  readonly trigger: {
    readonly id: string;
    readonly content: string;
    readonly chainId: string | null;
    readonly hopCount: number;
  };
}

@Injectable()
export class ProactiveService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ModelResolutionService) private readonly models: ModelResolutionService,
    @Inject(MessagesService) private readonly messages: MessagesService,
    @Inject(MemoryService) private readonly memories: MemoryService,
    @Inject(TurnEventBus) private readonly events: TurnEventBus,
    @Optional() @Inject(TanStackTurns) private readonly turns?: TanStackTurns,
  ) {}

  async ensureSettings(userId: string): Promise<{
    readonly settings: PrismaProactiveSettings;
    readonly timezone: string;
  }> {
    const [existing, userSettings] = await Promise.all([
      this.prisma.proactiveSettings.findUnique({ where: { userId } }),
      this.prisma.userSettings.findFirst({
        where: { userId },
        select: { timezone: true, systemTimezone: true },
      }),
    ]);
    const timezone = effectiveTimezone(userSettings);
    if (existing !== null) {
      return { settings: existing, timezone };
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { createdAt: true },
    });
    const createdAt = user?.createdAt ?? new Date();
    const nextDueAt = initialNextDueAt(userId, createdAt, timezone);
    try {
      const created = await this.prisma.proactiveSettings.create({
        data: { userId, nextDueAt },
      });
      return { settings: created, timezone };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const raced = await this.prisma.proactiveSettings.findUnique({ where: { userId } });
      if (raced === null) throw error;
      return { settings: raced, timezone };
    }
  }

  private async isUtilityModelReady(userId: string): Promise<boolean> {
    try {
      await this.models.resolveUtility(userId);
      return true;
    } catch (error) {
      if (
        error instanceof ModelSetupError ||
        error instanceof ModelAllowanceExhaustedError ||
        error instanceof IncludedModelsUnavailableError
      ) {
        return false;
      }
      throw error;
    }
  }

  async getSettings(userId: string): Promise<ProactiveSettingsResponse> {
    const [{ settings, timezone }, crew, modelReady] = await Promise.all([
      this.ensureSettings(userId),
      this.prisma.bot.findMany({
        where: { userId, kind: 'STANDARD' },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        select: { id: true, name: true, role: true },
      }),
      this.isUtilityModelReady(userId),
    ]);
    const liveIds = new Set(crew.map((b) => b.id));
    const prunedMuted = settings.mutedBotIds.filter((id) => liveIds.has(id));
    return {
      settings: serializeProactiveSettings(settings, prunedMuted),
      effectiveTimezone: timezone,
      modelReady,
      crew: crew.map(({ id, name, role }) => ({ id, name, role })),
    };
  }

  async updateSettings(
    userId: string,
    body: UpdateProactiveSettingsBody,
  ): Promise<ProactiveSettingsResponse> {
    const [{ settings: current, timezone }, crew, modelReady] = await Promise.all([
      this.ensureSettings(userId),
      this.prisma.bot.findMany({
        where: { userId, kind: 'STANDARD' },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        select: { id: true, name: true, role: true },
      }),
      this.isUtilityModelReady(userId),
    ]);

    const nextCadence = body.cadence ?? current.cadence;
    const nextCustomDays = body.customDays ?? current.customDays;
    if (nextCadence === 'CUSTOM_DAYS' && nextCustomDays.length === 0) {
      throw new BadRequestException('customDays must be non-empty when cadence is CUSTOM_DAYS');
    }

    const liveIds = new Set(crew.map((b) => b.id));
    const rawMuted = body.mutedBotIds ?? current.mutedBotIds;
    const prunedMuted = [...new Set(rawMuted.filter((id) => liveIds.has(id)))];

    const nextEnabled = body.enabled ?? current.enabled;
    const clearingBackoff = body.resumeBackoff === true;
    const nextPausedByBackoffAt = clearingBackoff ? null : current.pausedByBackoffAt;
    const nextConsecutiveIgnored = clearingBackoff ? 0 : current.consecutiveIgnored;
    const nextPreferredHour = body.preferredHour ?? current.preferredHour;
    const nextQuietStartHour = body.quietStartHour ?? current.quietStartHour;
    const nextQuietEndHour = body.quietEndHour ?? current.quietEndHour;

    const scheduleChanged =
      body.cadence !== undefined ||
      body.customDays !== undefined ||
      body.preferredHour !== undefined ||
      body.quietStartHour !== undefined ||
      body.quietEndHour !== undefined ||
      (body.enabled === true && !current.enabled) ||
      clearingBackoff;

    let nextDueAt = current.nextDueAt;
    if (nextEnabled && nextPausedByBackoffAt === null && (scheduleChanged || nextDueAt === null)) {
      nextDueAt = computeNextDueAt({
        now: new Date(),
        timezone,
        cadence: nextCadence,
        customDays: nextCustomDays,
        preferredHour: nextPreferredHour,
        quietStartHour: nextQuietStartHour,
        quietEndHour: nextQuietEndHour,
        jitterMinutes: deterministicJitterMinutes(userId),
      });
    }

    const updated = await this.prisma.proactiveSettings.update({
      where: { userId },
      data: {
        ...(body.enabled !== undefined && { enabled: body.enabled }),
        ...(body.cadence !== undefined && { cadence: body.cadence }),
        ...(body.customDays !== undefined && { customDays: body.customDays }),
        ...(body.preferredHour !== undefined && { preferredHour: body.preferredHour }),
        ...(body.quietStartHour !== undefined && { quietStartHour: body.quietStartHour }),
        ...(body.quietEndHour !== undefined && { quietEndHour: body.quietEndHour }),
        ...(body.mode !== undefined && { mode: body.mode }),
        ...(body.maxPerWeek !== undefined && { maxPerWeek: body.maxPerWeek }),
        ...(body.pauseAfterIgnored !== undefined && { pauseAfterIgnored: body.pauseAfterIgnored }),
        mutedBotIds: prunedMuted,
        ...(clearingBackoff && {
          pausedByBackoffAt: null,
          consecutiveIgnored: nextConsecutiveIgnored,
        }),
        nextDueAt,
      },
    });

    this.events.emitProactiveUpdated(userId, { reason: 'settings' });
    return {
      settings: serializeProactiveSettings(updated, prunedMuted),
      effectiveTimezone: timezone,
      modelReady,
      crew: crew.map(({ id, name, role }) => ({ id, name, role })),
    };
  }

  async listInitiatives(
    userId: string,
    query: ProactiveInitiativesQuery,
  ): Promise<ProactiveInitiativesResponse> {
    const rows = await this.prisma.initiative.findMany({
      where: {
        userId,
        ...(query.status !== undefined && { status: query.status }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit ?? 20,
      include: {
        targetBot: { select: { name: true } },
      },
    });
    return {
      initiatives: rows.map(serializeInitiativeSummary),
    };
  }

  async respond(
    userId: string,
    initiativeId: string,
    body: ProactiveRespondBody,
  ): Promise<ProactiveRespondResponse> {
    const initiative = await this.prisma.initiative.findFirst({
      where: { id: initiativeId, userId },
      include: { targetBot: { select: { id: true, name: true } } },
    });
    if (initiative === null) {
      throw new NotFoundException('Initiative not found');
    }

    const now = new Date();
    if (body.action === 'undismiss') {
      if (initiative.status === 'SKIPPED') {
        return { ok: true, status: 'SKIPPED', idempotent: true };
      }
      if (initiative.status !== 'DISMISSED_ANGLE') {
        throw new ConflictException('Only muted angles can be allowed again');
      }
      const transitioned = await this.prisma.$transaction(async (tx) => {
        const updated = await tx.initiative.updateMany({
          where: { id: initiative.id, userId, status: 'DISMISSED_ANGLE' },
          data: { status: 'SKIPPED', unmutedAt: now },
        });
        if (updated.count === 0) return 0;
        await tx.memory.updateMany({
          where: {
            userId,
            kind: 'PREFERENCE',
            status: 'ACTIVE',
            detail: dismissMemoryDetail(initiative.topicKey),
          },
          data: { status: 'FORGOTTEN', supersededAt: now },
        });
        return updated.count;
      });
      if (transitioned === 0) {
        return { ok: true, status: 'SKIPPED', idempotent: true };
      }
      this.events.emitProactiveUpdated(userId, {
        initiativeId: initiative.id,
        reason: 'resolved',
      });
      return { ok: true, status: 'SKIPPED', idempotent: false };
    }

    if (initiative.status !== 'PROPOSED') {
      return { ok: true, status: initiative.status, idempotent: true };
    }

    const nextStatus: InitiativeStatus =
      body.action === 'accept'
        ? 'ACCEPTED'
        : body.action === 'skip'
          ? 'SKIPPED'
          : 'DISMISSED_ANGLE';

    const claimed = await this.prisma.initiative.updateMany({
      where: { id: initiative.id, userId, status: 'PROPOSED' },
      data: {
        status: nextStatus,
        resolvedAt: now,
        ...(body.note !== undefined && { feedbackNote: body.note }),
      },
    });
    if (claimed.count === 0) {
      const latest = await this.prisma.initiative.findFirst({
        where: { id: initiative.id, userId },
        select: { status: true },
      });
      return {
        ok: true,
        status: latest?.status ?? initiative.status,
        idempotent: true,
      };
    }

    let accepted: AcceptedMessage | null = null;
    try {
      await this.resetBackoffAndAdvanceOnSkip(userId, body.action === 'skip', now);
      if (body.action === 'dismiss_angle') {
        await this.memories.write({
          userId,
          botId: initiative.targetBotId ?? null,
          kind: 'PREFERENCE',
          text: buildDismissMemoryText(initiative.title, initiative.topicKey, body.note),
          detail: dismissMemoryDetail(initiative.topicKey),
        });
      } else if (body.action === 'accept') {
        accepted = await this.postAcceptedMessage(userId, initiative);
      }
    } catch (error) {
      // The answer was claimed before its work so two taps cannot both do it.
      // A claim whose work never happened has to be given back, or the retry
      // reads as already handled and the green light is silently lost.
      await this.reopen(userId, initiative, nextStatus).catch(() => undefined);
      throw error;
    }
    // Past here the message is in the thread: a turn that fails to start is
    // owed by the thread itself, and reopening would post a second message.
    if (accepted !== null) await this.startAcceptedTurn(userId, accepted);

    this.events.emitProactiveUpdated(userId, {
      initiativeId: initiative.id,
      reason: 'resolved',
    });
    return { ok: true, status: nextStatus, idempotent: false };
  }

  async handoffToSpecialist(
    userId: string,
    initiativeId: string,
  ): Promise<ProactiveHandoffResponse> {
    const initiative = await this.prisma.initiative.findFirst({
      where: { id: initiativeId, userId },
    });
    if (initiative === null || initiative.targetBotId === null) {
      throw new NotFoundException('Specialist handoff not available');
    }

    const [mainBot, targetBot, deliverables] = await Promise.all([
      this.prisma.bot.findFirst({
        where: { userId, kind: 'MAIN' },
        select: { id: true, name: true },
      }),
      this.prisma.bot.findFirst({
        where: { id: initiative.targetBotId, userId },
        select: { id: true, name: true },
      }),
      initiative.deliverableIds.length > 0
        ? this.prisma.deliverable.findMany({
            where: { userId, id: { in: initiative.deliverableIds } },
            select: { id: true, title: true },
          })
        : Promise.resolve([]),
    ]);

    if (targetBot === null) {
      throw new NotFoundException('Target specialist no longer exists');
    }
    const fromBotId = mainBot?.id ?? targetBot.id;
    const deliverableLines =
      deliverables.length > 0
        ? `\n\nPrepared deliverables:\n${deliverables.map((d) => `- ${d.title} (${d.id})`).join('\n')}`
        : '';
    const bridgeContent =
      `[Context from Crewaid — Chief of Staff]\n` +
      `The user wants to continue this initiative directly with you:\n\n` +
      `Title: ${initiative.title}\n` +
      `Summary: ${initiative.summary}` +
      deliverableLines;

    const bridged = await this.messages.createInboundBotMessage({
      toBotId: targetBot.id,
      fromBotId,
      content: bridgeContent,
      chainId: randomUUID(),
      hopCount: 0,
      expectReply: false,
      deliveryKey: `proactive:handoff:${initiative.id}:${targetBot.id}`,
      goalId: initiative.goalId,
      initiativeId: initiative.id,
    });
    if (!bridged.deduplicated) {
      this.events.emitCreated(targetBot.id, bridged);
    }

    const now = new Date();
    const moved = await this.prisma.initiative.updateMany({
      where: { id: initiative.id, userId, status: 'PROPOSED' },
      data: { status: 'ACCEPTED', resolvedAt: now },
    });
    await this.resetBackoffAndAdvanceOnSkip(userId, false, now);
    if (moved.count > 0) {
      this.events.emitProactiveUpdated(userId, {
        initiativeId: initiative.id,
        reason: 'resolved',
      });
    }

    return {
      botId: targetBot.id,
      threadId: bridged.conversationId,
      messageId: bridged.id,
    };
  }

  /**
   * Reconciles `PROPOSED` initiatives older than 24h without touching an LLM:
   * non-hidden USER messages on MAIN mark `ENGAGED`, otherwise `IGNORED` and
   * potentially pause further proactive runs once `pauseAfterIgnored` is hit.
   */
  async reconcilePendingInitiatives(
    userId: string,
    now: Date = new Date(),
  ): Promise<{ readonly backoffPaused: boolean }> {
    const cutoff = new Date(now.getTime() - IMPLICIT_IGNORE_AGE_MS);
    const pending = await this.prisma.initiative.findMany({
      where: {
        userId,
        status: 'PROPOSED',
        createdAt: { lte: cutoff },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    if (pending.length === 0) {
      return { backoffPaused: false };
    }

    const [{ settings }, mainBot] = await Promise.all([
      this.ensureSettings(userId),
      this.prisma.bot.findFirst({
        where: { userId, kind: 'MAIN' },
        select: { id: true, conversation: { select: { id: true } } },
      }),
    ]);

    const earliest = pending[0]!;
    const mainMessages =
      mainBot?.conversation == null
        ? []
        : await this.prisma.message.findMany({
            where: {
              conversationId: mainBot.conversation.id,
              conversation: { bot: { userId } },
              author: 'USER',
              createdAt: { gt: earliest.createdAt },
            },
            orderBy: { createdAt: 'asc' },
            select: { author: true, content: true, createdAt: true },
          });
    const visibleReplyTimes = mainMessages
      .filter((m) => !isHiddenOperatorMessage(m.author, m.content))
      .map((m) => m.createdAt.getTime());

    let consecutiveIgnored = settings.consecutiveIgnored;
    let pausedByBackoffAt: Date | null = settings.pausedByBackoffAt;
    let backoffPaused = false;
    let changed = false;

    for (const item of pending) {
      const engaged = visibleReplyTimes.some((ts) => ts > item.createdAt.getTime());
      if (engaged) {
        const updated = await this.prisma.initiative.updateMany({
          where: { id: item.id, userId, status: 'PROPOSED' },
          data: { status: 'ENGAGED', resolvedAt: now },
        });
        if (updated.count === 0) continue;
        consecutiveIgnored = 0;
        pausedByBackoffAt = null;
        changed = true;
      } else {
        const updated = await this.prisma.initiative.updateMany({
          where: { id: item.id, userId, status: 'PROPOSED' },
          data: { status: 'IGNORED', resolvedAt: now },
        });
        if (updated.count === 0) continue;
        consecutiveIgnored += 1;
        changed = true;
        if (settings.pauseAfterIgnored > 0 && consecutiveIgnored >= settings.pauseAfterIgnored) {
          pausedByBackoffAt = now;
          backoffPaused = true;
          break;
        }
      }
    }

    if (changed) {
      await this.prisma.proactiveSettings.update({
        where: { userId },
        data: {
          consecutiveIgnored,
          pausedByBackoffAt,
        },
      });
      this.events.emitProactiveUpdated(userId, { reason: 'resolved' });
    }

    return { backoffPaused };
  }

  /**
   * Called asynchronously when the user sends a real message to the Main Bot:
   * marks open proposals `ENGAGED`, clears backoff, and pushes the next check-in
   * forward by at least one cadence slot so the bot stays out of the way.
   */
  async noteUserReplyToMain(userId: string, now: Date = new Date()): Promise<void> {
    const engaged = await this.prisma.initiative.updateMany({
      where: { userId, status: 'PROPOSED' },
      data: { status: 'ENGAGED', resolvedAt: now },
    });

    const settings = await this.prisma.proactiveSettings.findUnique({ where: { userId } });
    if (settings === null) return;

    const needsUpdate =
      engaged.count > 0 ||
      settings.consecutiveIgnored > 0 ||
      settings.pausedByBackoffAt !== null;

    if (!needsUpdate) return;

    const userSettings = await this.prisma.userSettings.findFirst({
      where: { userId },
      select: { timezone: true, systemTimezone: true },
    });
    const tz = effectiveTimezone(userSettings);
    const cadenceNext = computeNextDueAt({
      now,
      timezone: tz,
      cadence: settings.cadence,
      customDays: settings.customDays,
      preferredHour: settings.preferredHour,
      quietStartHour: settings.quietStartHour,
      quietEndHour: settings.quietEndHour,
      jitterMinutes: deterministicJitterMinutes(userId),
    });
    const nextDueAt =
      settings.nextDueAt !== null && settings.nextDueAt > cadenceNext
        ? settings.nextDueAt
        : cadenceNext;

    await this.prisma.proactiveSettings.update({
      where: { userId },
      data: {
        consecutiveIgnored: 0,
        pausedByBackoffAt: null,
        nextDueAt,
      },
    });

    this.events.emitProactiveUpdated(userId, {
      reason: engaged.count > 0 ? 'resolved' : 'settings',
    });
  }

  private async resetBackoffAndAdvanceOnSkip(
    userId: string,
    isSkip: boolean,
    now: Date,
  ): Promise<void> {
    const existing = await this.prisma.proactiveSettings.findUnique({ where: { userId } });
    if (existing === null) return;

    let nextDueAt = existing.nextDueAt;
    if (isSkip) {
      const userSettings = await this.prisma.userSettings.findFirst({
        where: { userId },
        select: { timezone: true, systemTimezone: true },
      });
      const candidate = computeNextDueAt({
        now,
        timezone: effectiveTimezone(userSettings),
        cadence: existing.cadence,
        customDays: existing.customDays,
        preferredHour: existing.preferredHour,
        quietStartHour: existing.quietStartHour,
        quietEndHour: existing.quietEndHour,
        jitterMinutes: deterministicJitterMinutes(userId),
      });
      if (nextDueAt === null || nextDueAt < candidate) {
        nextDueAt = candidate;
      }
    }

    await this.prisma.proactiveSettings.update({
      where: { userId },
      data: {
        consecutiveIgnored: 0,
        pausedByBackoffAt: null,
        ...(isSkip && { nextDueAt }),
      },
    });
  }

  private async reopen(
    userId: string,
    initiative: Pick<Initiative, 'id' | 'resolvedAt' | 'feedbackNote'>,
    from: InitiativeStatus,
  ): Promise<void> {
    await this.prisma.initiative.updateMany({
      where: { id: initiative.id, userId, status: from },
      data: {
        status: 'PROPOSED',
        resolvedAt: initiative.resolvedAt,
        feedbackNote: initiative.feedbackNote,
      },
    });
  }

  private async postAcceptedMessage(
    userId: string,
    initiative: Initiative & { readonly targetBot?: { readonly id: string; readonly name: string } | null },
  ): Promise<AcceptedMessage | null> {
    const mainBot = await this.prisma.bot.findFirst({
      where: { userId, kind: 'MAIN' },
      select: { id: true },
    });
    if (mainBot === null) return null;

    const specialistHint =
      initiative.targetBot?.name !== undefined
        ? ` Coordinate with ${initiative.targetBot.name} as needed,`
        : ' Delegate or queue tasks as needed,';
    const content =
      `Green-lit: ${initiative.title}. Go ahead with this plan —${specialistHint}` +
      ` and ask before any external send.`;

    const created = await this.messages.createUserMessage(
      userId,
      mainBot.id,
      { content },
      {
        ...(initiative.goalId !== null && { goalId: initiative.goalId }),
        initiativeId: initiative.id,
      },
    );
    this.events.emitCreated(mainBot.id, created);
    return {
      botId: mainBot.id,
      trigger: {
        id: created.id,
        content: created.content,
        chainId: created.chainId,
        hopCount: 0,
      },
    };
  }

  private async startAcceptedTurn(
    userId: string,
    { botId, trigger }: AcceptedMessage,
  ): Promise<void> {
    if (this.turns === undefined) return;
    if (typeof this.turns.dispatchStored === 'function') {
      await this.turns.dispatchStored(userId, botId, trigger);
    } else {
      trackWorkerTask(
        trigger.id,
        this.turns.startStored(userId, botId, trigger).catch(() => undefined),
      );
    }
  }
}
