import {
  ConflictException,
  Inject,
  Injectable,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { startBriefClosing, type StartTaskResponse } from '@crewaid/shared';
import { triggerRowColumns } from '../agent/persistence/transcript.js';
import { TanStackTurns } from '../agent/tanstack-turns.js';
import { TurnEventBus } from '../agent/turn-event.bus.js';
import { trackWorkerTask } from '../common/worker-context.js';
import { RedisBusService } from '../common/redis-bus.service.js';
import { OutboxSweeper } from '../common/outbox-sweeper.js';
import {
  WORK_NUDGE_CHANNEL,
  WorkNudgeEventSchema,
  type WorkNudgeEvent,
} from '../common/redis-bus.protocol.js';
import { StructuredLogger } from '../logging/structured-logger.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { writeTaskEvent, USER_ACTOR } from './task-events.js';
import { WorkEvents } from './work-events.js';
import { deliverWorkTrigger } from './work-trigger-delivery.js';
import { triggerEnabled, triggerBrief } from './work-trigger.js';
import { ownedBot, ownedTask } from './work-refs.js';

/**
 * How far back boot recovery looks for a brief that was committed and never
 * dispatched. A Start is something the user just pressed; a day-old brief
 * that never ran is better left for them to press again than answered out of
 * nowhere after a long outage.
 */
const RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1000;

type Claimed = { readonly messageId: string; readonly fresh: boolean };

/**
 * The Start button: the user's convenience for "post this task's
 * brief to its assignee". Recurring tasks use the same claim on opt-in.
 *
 * One owner-scoped transaction claims the TODO row, writes the USER brief with
 * `Message.taskId`, sets IN_PROGRESS and records STARTED with the request's
 * key, so two presses — concurrent or retried — cannot make two briefs. After
 * commit the ordinary turn path dispatches the brief, exactly as it would a
 * message the user typed. A crash between the two leaves one pending brief,
 * which a retry with the same key or the next boot dispatches, keyed by its
 * message id and never twice.
 *
 * The brief is a message, not instructions: nothing here touches a bot's
 * system prompt, so the cached prefix is unchanged by it.
 */
@Injectable()
export class TaskStartService implements OnModuleInit, OnModuleDestroy {
  /** In-process single flight per brief: a dispatch in progress is not repeated. */
  private readonly dispatching = new Map<string, Promise<void>>();
  private stopped = false;
  private readonly recovering = new Set<Promise<void>>();
  private readonly recovery = new OutboxSweeper(() => this.recoverPendingWork());
  private readonly unsubscribers: Array<() => void> = [];

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(TanStackTurns) private readonly turns: TanStackTurns,
    @Inject(TurnEventBus) private readonly bus: TurnEventBus,
    @Inject(WorkEvents) private readonly events: WorkEvents,
    @Inject(StructuredLogger) private readonly logger: StructuredLogger,
    @Optional() @Inject(RedisBusService) private readonly redis?: RedisBusService,
  ) {}

  onModuleInit(): void {
    if (this.events.durable && this.redis) {
      this.unsubscribers.push(
        this.redis.subscribe(WORK_NUDGE_CHANNEL, (raw) => {
          let json: unknown;
          try {
            json = JSON.parse(raw);
          } catch {
            return;
          }
          const nudge = WorkNudgeEventSchema.safeParse(json);
          if (nudge.success) void this.recoverPendingWork(nudge.data);
        }),
      );
      return;
    }
    const unsubSeries = this.events.onSeriesFired?.((event) => {
      if (!event.autoStart || event.assigneeBotId === null) return;
      const startKey = `series:${event.seriesId}:${event.occursAt.toISOString()}`;
      this.followEvent(
        event.taskId,
        this.start(event.userId, event.taskId, startKey, event.assigneeBotId).catch(
          (error: unknown) => {
            this.logger.warn('task.series.autostart.failed', {
              seriesId: event.seriesId,
              taskId: event.taskId,
              detail: error instanceof Error ? error.message : String(error),
            });
          },
        ),
      );
    });
    // A bot is never woken for its own change: it already knows, and a bot
    // that assigns itself work or resumes its own blocked task would otherwise
    // get a second turn about what it just did.
    const unsubAssigned = this.events.onTaskAssigned?.((event) => {
      if (event.actorBotId === event.assigneeBotId) return;
      this.followEvent(
        event.taskId,
        this.wakeForTrigger(
          event.userId,
          event.assigneeBotId,
          event.taskId,
          'onAssigned',
          triggerBrief('onAssigned', event.taskId, event.title),
        ),
      );
    });
    const unsubUnblocked = this.events.onTaskUnblocked?.((event) => {
      if (event.actorBotId === event.assigneeBotId) return;
      this.followEvent(
        event.taskId,
        this.wakeForTrigger(
          event.userId,
          event.assigneeBotId,
          event.taskId,
          'onUnblocked',
          triggerBrief('onUnblocked', event.taskId, event.title, event.note),
        ),
      );
    });
    for (const unsub of [unsubSeries, unsubAssigned, unsubUnblocked]) {
      if (unsub !== undefined) this.unsubscribers.push(unsub);
    }
  }

  /** Local WorkEvents callbacks can still be writing the message when
   * shutdown begins. Wait for those writes as well as Redis recovery. */
  private followEvent(taskId: string, work: Promise<unknown>): void {
    const pending = work.then(() => undefined).finally(() => this.recovering.delete(pending));
    this.recovering.add(pending);
    trackWorkerTask(taskId, pending);
  }

  onModuleDestroy(): Promise<void> {
    return this.stopRecovery();
  }

  async stopRecovery(): Promise<void> {
    this.stopped = true;
    this.recovery.stop();
    for (const unsub of this.unsubscribers.splice(0)) unsub();
    await Promise.all(this.recovering);
    await this.settled();
  }

  /** Called after Nest has bound the turn producer. Boot covers the gap
   * between the last process' commit and its first Redis publication. */
  async startRecovery(): Promise<void> {
    if (this.stopped) return;
    this.recovery.start(60_000);
    await this.recovery.trigger();
  }

  recoverPendingWork(nudge?: WorkNudgeEvent): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const pass = this.drainWork(nudge)
      .catch((error: unknown) =>
        this.logger.warn('task.recovery.failed', {
          errorName: error instanceof Error ? error.name : typeof error,
        }),
      )
      .finally(() => this.recovering.delete(pass));
    this.recovering.add(pass);
    return pass;
  }

  private async drainWork(nudge?: WorkNudgeEvent): Promise<void> {
    if (!nudge) await this.recoverPendingStarts();
    if (nudge?.kind !== 'trigger') await this.recoverSeries(nudge);
    if (nudge?.kind === 'autostart' || this.stopped) return;
    const intents = await this.prisma.pendingWorkTrigger.findMany({
      where: { dispatchedAt: null, ...(nudge && { taskId: nudge.taskId, userId: nudge.userId }) },
      select: { id: true, userId: true },
      orderBy: { createdAt: 'asc' },
    });
    for (const { id, userId } of intents) {
      if (this.stopped) return;
      let pending = this.dispatching.get(id);
      if (!pending) {
        pending = deliverWorkTrigger(this.prisma, this.turns, userId, id)
          .catch((error: unknown) =>
            this.logger.warn('task.work_trigger.failed', {
              intentId: id,
              errorName: error instanceof Error ? error.name : typeof error,
            }),
          )
          .finally(() => this.dispatching.delete(id));
        this.dispatching.set(id, pending);
      }
      await pending;
    }
  }

  private async recoverSeries(nudge?: WorkNudgeEvent): Promise<void> {
    const rows = await this.prisma.task.findMany({
      where: { autoStartPending: true, ...(nudge && { id: nudge.taskId, userId: nudge.userId }) },
      select: {
        id: true,
        userId: true,
        seriesId: true,
        occursAt: true,
        status: true,
        assigneeBotId: true,
      },
      orderBy: { createdAt: 'asc' },
    });
    for (const row of rows) {
      if (this.stopped) return;
      const { id, userId, seriesId, occursAt, assigneeBotId } = row;
      try {
        if (seriesId && occursAt && row.status === 'TODO' && assigneeBotId) {
          await this.start(
            userId,
            id,
            `series:${seriesId}:${occursAt.toISOString()}`,
            assigneeBotId,
          );
        } else {
          await this.prisma.task.updateMany({
            where: {
              id,
              userId,
              autoStartPending: true,
              OR: [
                { status: { not: 'TODO' } },
                { assigneeBotId: null },
                { seriesId: null },
                { occursAt: null },
              ],
            },
            data: { autoStartPending: false },
          });
          this.logger.info('task.series.autostart.ineligible', { taskId: id });
        }
      } catch (error) {
        this.logger.warn('task.series.autostart.failed', {
          taskId: id,
          errorName: error instanceof Error ? error.name : typeof error,
        });
      }
    }
  }

  async start(
    userId: string,
    taskId: string,
    startKey: string,
    seriesAssignee?: string,
  ): Promise<StartTaskResponse> {
    const claimed = await this.prisma.$transaction((tx) =>
      this.claim(tx, userId, taskId, startKey, seriesAssignee),
    );
    if (claimed.fresh) {
      const message = await this.prisma.message.findFirst({
        where: { id: claimed.messageId, conversation: { bot: { userId } } },
        include: { attachments: true, conversation: { select: { botId: true } } },
      });
      if (message !== null) {
        const { conversation, ...row } = message;
        this.bus.emitCreated(conversation.botId, row);
      }
      this.events.task(userId, taskId);
    }
    // A retry is also how a brief left pending by a failed dispatch gets its
    // turn: the dispatch below is a no-op for a brief that already has one.
    this.dispatch(userId, claimed.messageId);
    return { messageId: claimed.messageId };
  }

  /**
   * Boot recovery: every recent brief with no turn that nothing has happened
   * after. "Nothing after" — no turn of that bot started since the brief was
   * written — is what tells a brief that never ran from one whose bot has
   * since moved on, and only the first is owed a turn.
   */
  async recoverPendingStarts(): Promise<number> {
    const since = new Date(Date.now() - RECOVERY_WINDOW_MS);
    const started = await this.prisma.taskEvent.findMany({
      where: { type: 'STARTED', createdAt: { gte: since }, messageId: { not: null } },
      select: {
        userId: true,
        messageId: true,
        message: {
          select: { createdAt: true, conversation: { select: { botId: true } } },
        },
      },
    });
    let recovered = 0;
    for (const event of started) {
      if (this.stopped) break;
      if (event.messageId === null || event.message === null) continue;
      // A later turn counts as well as the brief's own: a brief that arrived
      // while the bot was busy is answered by whichever run settlement folds
      // it into (RunSettlementService), and that run has another trigger.
      // Keying on the brief's own turn alone would run it again on every boot.
      const later = await this.prisma.agentTurn.count({
        where: {
          botId: event.message.conversation.botId,
          bot: { userId: event.userId },
          OR: [
            { triggerMessageId: event.messageId },
            { startedAt: { gte: event.message.createdAt } },
          ],
        },
      });
      if (later > 0) continue;
      this.dispatch(event.userId, event.messageId);
      recovered += 1;
    }
    if (recovered > 0) this.logger.info('task.start.recovered', { count: recovered });
    return recovered;
  }

  /**
   * The claim, inside one transaction. The conditional UPDATE is what makes
   * concurrent presses safe: the second blocks on the row until the first
   * commits, then matches nothing, and reads back the first one's key.
   */
  private async claim(
    tx: Prisma.TransactionClient,
    userId: string,
    taskId: string,
    startKey: string,
    seriesAssignee?: string,
  ): Promise<Claimed> {
    const recorded = await this.recorded(tx, userId, taskId, startKey);
    if (recorded !== null) return recorded;

    const task = await ownedTask(tx, userId, taskId);
    if (
      task.assigneeBotId === null ||
      (seriesAssignee !== undefined && task.assigneeBotId !== seriesAssignee)
    ) {
      throw new ConflictException({
        statusCode: 409,
        code: 'TASK_UNASSIGNED',
        message: 'Assign this task to a bot before starting it.',
      });
    }
    const won = await tx.task.updateMany({
      where: {
        id: taskId,
        userId,
        status: 'TODO',
        assigneeBotId: task.assigneeBotId,
        ...(seriesAssignee !== undefined && {
          autoStartPending: true,
          seriesId: { not: null },
        }),
      },
      data: {
        status: 'IN_PROGRESS',
        autoStartPending: false,
        startedAt: task.startedAt ?? new Date(),
        completedAt: null,
      },
    });
    if (won.count === 0) {
      const raced = await this.recorded(tx, userId, taskId, startKey);
      if (raced !== null) return raced;
      throw new ConflictException({
        statusCode: 409,
        code: 'TASK_NOT_STARTABLE',
        message: 'Only a task in To do can be started. Move it back to To do to run it again.',
      });
    }

    await ownedBot(tx, userId, task.assigneeBotId);
    const conversation =
      (await tx.conversation.findFirst({
        where: { botId: task.assigneeBotId, bot: { userId } },
        select: { id: true },
      })) ??
      (await tx.conversation.create({
        data: { botId: task.assigneeBotId },
        select: { id: true },
      }));
    const message = await tx.message.create({
      data: {
        conversationId: conversation.id,
        // A Start brief is a trigger, so it is written as the model
        // message it is. `taskId` is what files the deliverables the turn
        // produces.
        ...triggerRowColumns(task.assigneeBotId, await this.brief(tx, userId, task)),
        taskId,
      },
    });
    await writeTaskEvent(
      tx,
      userId,
      taskId,
      USER_ACTOR,
      'STARTED',
      {},
      {
        startKey,
        messageId: message.id,
      },
    );
    return { messageId: message.id, fresh: true };
  }

  /** A key this user already used: its brief, or a refusal if it was another task's. */
  private async recorded(
    tx: Prisma.TransactionClient,
    userId: string,
    taskId: string,
    startKey: string,
  ): Promise<Claimed | null> {
    const event = await tx.taskEvent.findFirst({
      where: { userId, startKey },
      select: { taskId: true, messageId: true },
    });
    if (event === null) return null;
    if (event.taskId !== taskId || event.messageId === null) {
      throw new ConflictException({
        statusCode: 409,
        code: 'START_KEY_REUSED',
        message: 'This Start request key was already used for another task.',
      });
    }
    return { messageId: event.messageId, fresh: false };
  }

  /**
   * The brief as PRD-WORK §3.3 writes it, closed by the line naming the
   * task and asking the bot to report back on it:
   *
   * Task: API auth
   * Project: Acme SaaS · Goal: Ship the MVP · Due: 2026-10-03
   *
   * <the brief>
   *
   * Task id: <id>. When you finish, use task_update to move it to Review…
   */
  private async brief(
    tx: Prisma.TransactionClient,
    userId: string,
    task: {
      id: string;
      title: string;
      brief: string | null;
      projectId: string | null;
      goalId: string | null;
      dueOn: string | null;
    },
  ): Promise<string> {
    const [project, goal] = await Promise.all([
      task.projectId === null
        ? null
        : tx.project.findFirst({ where: { id: task.projectId, userId }, select: { name: true } }),
      task.goalId === null
        ? null
        : tx.goal.findFirst({ where: { id: task.goalId, userId }, select: { title: true } }),
    ]);
    const context = [
      project === null ? null : `Project: ${project.name}`,
      goal === null ? null : `Goal: ${goal.title}`,
      task.dueOn === null ? null : `Due: ${task.dueOn}`,
    ].filter((part): part is string => part !== null);
    const head = [`Task: ${task.title}`, ...(context.length > 0 ? [context.join(' · ')] : [])];
    const body = task.brief?.trim() ?? '';
    return [head.join('\n'), ...(body === '' ? [] : [body]), startBriefClosing(task.id)].join(
      '\n\n',
    );
  }

  /**
   * Hands a brief to the ordinary turn path, at most once. A brief that
   * already has a turn — running, settled or deferred behind one — is left
   * alone; a dispatch already in flight for it in this process is not
   * repeated. Not awaited by the request, for the same reason `POST
   * /messages` does not await its turn: the user gets their 202 now.
   */
  private dispatch(userId: string, messageId: string): void {
    if (this.dispatching.has(messageId)) return;
    const run = (async () => {
      const turn = await this.prisma.agentTurn.findFirst({
        where: { triggerMessageId: messageId, bot: { userId } },
        select: { id: true },
      });
      if (turn !== null) return;
      const message = await this.prisma.message.findFirst({
        where: { id: messageId, conversation: { bot: { userId } } },
        select: {
          id: true,
          content: true,
          chainId: true,
          conversation: { select: { botId: true } },
          task: { select: { userId: true, assigneeBotId: true } },
        },
      });
      if (
        message === null ||
        !message.task ||
        message.task.userId !== userId ||
        message.task.assigneeBotId !== message.conversation.botId
      )
        return;
      await this.turns.startStored(userId, message.conversation.botId, {
        id: message.id,
        content: message.content,
        chainId: message.chainId,
        hopCount: 0,
        workIntentId: message.id,
      });
    })()
      .catch((error: unknown) => {
        this.logger.error('task.start.dispatch.failed', {
          messageId,
          errorName: error instanceof Error ? error.name : typeof error,
        });
      })
      .finally(() => this.dispatching.delete(messageId));
    this.dispatching.set(messageId, run);
  }

  /** For tests and shutdown: resolves once every dispatch this process began has settled. */
  async settled(): Promise<void> {
    await Promise.all([...this.dispatching.values()]);
  }

  /** Wakes an assigned bot only when its opt-in `workTriggers` enables the event (D-249). */
  private async wakeForTrigger(
    userId: string,
    botId: string,
    taskId: string,
    trigger: 'onAssigned' | 'onUnblocked',
    text: string,
  ): Promise<void> {
    try {
      const bot = await this.prisma.bot.findFirst({
        where: { id: botId, userId },
        select: { id: true, workTriggers: true, conversation: { select: { id: true } } },
      });
      if (bot === null) return;
      if (!triggerEnabled(bot.workTriggers, trigger)) return;
      const conversationId =
        bot.conversation?.id ??
        (
          await this.prisma.conversation.create({
            data: { botId },
            select: { id: true },
          })
        ).id;
      const message = await this.prisma.message.create({
        data: {
          conversationId,
          ...triggerRowColumns(botId, text),
          taskId,
        },
      });
      this.dispatch(userId, message.id);
    } catch (error) {
      this.logger.warn('task.work_trigger.failed', {
        botId,
        taskId,
        trigger,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
