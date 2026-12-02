import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { BotFollowup } from '@prisma/client';

import { TanStackTurns } from '../agent/tanstack-turns.js';
import { TurnEventBus } from '../agent/turn-event.bus.js';
import { StructuredLogger } from '../logging/structured-logger.js';
import { MessagesService } from '../messages/messages.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  ROUTINE_SCHEDULER,
  RoutineQueueUnavailableError,
  type RoutineScheduler,
} from './routine.queue.js';

/** Max concurrent PENDING one-shot follow-up timers per bot (D-249). */
export const MAX_PENDING_FOLLOWUPS = 5;
/**
 * Max follow-ups a bot may schedule in any 24 hours (D-249).
 *
 * The pending cap bounds how many wait at once, not how often they fire: a
 * follow-up's turn can schedule the next one ten seconds out, forever. This
 * bounds that loop to a day's worth of turns. Fired and cancelled rows are
 * kept, so they still count.
 */
export const MAX_FOLLOWUPS_PER_DAY = 24;
const FOLLOWUP_DAY_MS = 24 * 60 * 60 * 1_000;
const MIN_FOLLOWUP_DELAY_MS = 10_000;
const MAX_FOLLOWUP_DELAY_MS = 30 * 24 * 60 * 60 * 1_000;

export type ScheduleFollowupInput = {
  readonly delaySeconds?: number | undefined;
  readonly runAt?: string | undefined;
  readonly prompt: string;
};

export type FollowupFireOutcome =
  | { readonly kind: 'fired'; readonly followupId: string; readonly messageId: string }
  | { readonly kind: 'skipped'; readonly reason: 'gone' | 'not-pending' };

/**
 * One-shot delayed follow-up timers (`schedule_followup` / `cancel_followup`, D-249).
 *
 * Auto-allowed (`CONTAINED_BUILTIN`), capped at `MAX_PENDING_FOLLOWUPS` pending rows
 * per bot, backed by BullMQ delayed jobs on the routine queue, and auto-marked `FIRED`
 * atomically when executed so a timer never double-fires.
 */
@Injectable()
export class FollowupsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(MessagesService) private readonly messages: MessagesService,
    @Inject(TanStackTurns) private readonly turns: TanStackTurns,
    @Inject(TurnEventBus) private readonly events: TurnEventBus,
    @Inject(ROUTINE_SCHEDULER) private readonly scheduler: RoutineScheduler,
    @Inject(StructuredLogger) private readonly logger: StructuredLogger,
  ) {}

  async schedule(
    userId: string,
    botId: string,
    input: ScheduleFollowupInput,
    now: Date = new Date(),
  ): Promise<BotFollowup> {
    const prompt = input.prompt.trim();
    if (prompt === '') throw new BadRequestException('Follow-up prompt cannot be empty.');

    let runAt: Date;
    if (input.delaySeconds !== undefined && input.runAt !== undefined) {
      throw new BadRequestException('Provide either delaySeconds or runAt, not both.');
    } else if (input.delaySeconds !== undefined) {
      runAt = new Date(now.getTime() + input.delaySeconds * 1_000);
    } else if (input.runAt !== undefined) {
      runAt = new Date(input.runAt);
      if (Number.isNaN(runAt.getTime())) {
        throw new BadRequestException('Invalid runAt timestamp.');
      }
    } else {
      throw new BadRequestException('Provide delaySeconds or runAt.');
    }

    const delayMs = runAt.getTime() - now.getTime();
    if (delayMs < MIN_FOLLOWUP_DELAY_MS) {
      throw new BadRequestException('Follow-up must be at least 10 seconds in the future.');
    }
    if (delayMs > MAX_FOLLOWUP_DELAY_MS) {
      throw new BadRequestException('Follow-up cannot be scheduled more than 30 days ahead.');
    }

    const bot = await this.prisma.bot.findFirst({
      where: { id: botId, userId },
      select: { id: true },
    });
    if (bot === null) throw new NotFoundException('Bot not found');

    const pending = await this.prisma.botFollowup.count({
      where: { botId, userId, status: 'PENDING' },
    });
    if (pending >= MAX_PENDING_FOLLOWUPS) {
      throw new ConflictException(
        `This bot already has ${pending} pending follow-ups (limit ${MAX_PENDING_FOLLOWUPS}); cancel one before scheduling another.`,
      );
    }
    const today = await this.prisma.botFollowup.count({
      where: { botId, userId, createdAt: { gte: new Date(now.getTime() - FOLLOWUP_DAY_MS) } },
    });
    if (today >= MAX_FOLLOWUPS_PER_DAY) {
      throw new ConflictException(
        `This bot has scheduled ${today} follow-ups in the last 24 hours (limit ${MAX_FOLLOWUPS_PER_DAY}); use schedule_routine for a recurring check.`,
      );
    }

    const created = await this.prisma.botFollowup.create({
      data: { userId, botId, runAt, prompt, status: 'PENDING' },
    });

    try {
      if (this.scheduler.scheduleFollowup === undefined) {
        throw new RoutineQueueUnavailableError();
      }
      await this.scheduler.scheduleFollowup(created.id, delayMs);
    } catch (error) {
      await this.prisma.botFollowup.deleteMany({ where: { id: created.id, userId } });
      if (error instanceof RoutineQueueUnavailableError) {
        throw new ServiceUnavailableException(error.message);
      }
      throw error;
    }

    return created;
  }

  async cancel(userId: string, botId: string, followupId: string): Promise<boolean> {
    const updated = await this.prisma.botFollowup.updateMany({
      where: { id: followupId, botId, userId, status: 'PENDING' },
      data: { status: 'CANCELLED' },
    });
    await this.scheduler.cancelFollowup?.(followupId).catch(() => undefined);
    return updated.count === 1;
  }

  listPending(userId: string, botId: string): Promise<BotFollowup[]> {
    return this.prisma.botFollowup.findMany({
      where: { botId, userId, status: 'PENDING' },
      orderBy: { runAt: 'asc' },
    });
  }

  async fire(followupId: string): Promise<FollowupFireOutcome> {
    const row = await this.prisma.botFollowup.findUnique({ where: { id: followupId } });
    if (row === null) {
      this.logger.info('followup.fire.dropped', { followupId, reason: 'gone' });
      return { kind: 'skipped', reason: 'gone' };
    }
    if (row.status !== 'PENDING') {
      return { kind: 'skipped', reason: 'not-pending' };
    }
    const claimed = await this.prisma.botFollowup.updateMany({
      where: { id: row.id, userId: row.userId, status: 'PENDING' },
      data: { status: 'FIRED', firedAt: new Date() },
    });
    if (claimed.count !== 1) {
      return { kind: 'skipped', reason: 'not-pending' };
    }
    const content = `Scheduled follow-up you set for yourself:\n\n${row.prompt}`;
    const created = await this.messages.createUserMessage(row.userId, row.botId, { content });
    this.events.emitCreated(row.botId, created);
    await this.turns.startStored(row.userId, row.botId, {
      id: created.id,
      content: created.content,
      chainId: created.chainId,
      hopCount: 0,
    });
    this.logger.info('followup.fired', { followupId: row.id, botId: row.botId });
    return { kind: 'fired', followupId: row.id, messageId: created.id };
  }
}
