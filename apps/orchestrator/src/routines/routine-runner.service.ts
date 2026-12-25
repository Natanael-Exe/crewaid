import { Inject, Injectable, Optional } from '@nestjs/common';
import type { RoutineRunSource, RunStatus, TurnStatus } from '@prisma/client';
import { RunSkillBodySchema, type RunSkillBody } from '@crewaid/shared';

import { TanStackTurns } from '../agent/tanstack-turns.js';
import { TurnEventBus } from '../agent/turn-event.bus.js';
import { StructuredLogger } from '../logging/structured-logger.js';
import { MessagesService } from '../messages/messages.service.js';
import { ModelResolutionService } from '../models/model-resolution.service.js';
import { runUtilityPreCheck } from '../models/utility-text.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SkillRunService } from '../skills/skill-run.service.js';
import { ROUTINE_SCHEDULER, type RoutineScheduler } from './routine.queue.js';
import { dateInZone } from './routine-schedule.js';

/** How one firing ended, for the processor's log line and the tests. */
export type RoutineRunOutcome =
  | { readonly kind: 'ran'; readonly status: RunStatus; readonly silent?: boolean }
  | { readonly kind: 'gone' }
  | { readonly kind: 'disabled' }
  | { readonly kind: 'expired' }
  /** Not the runner's: the processor skipped a firing that overlapped. */
  | { readonly kind: 'skipped'; readonly heldByJobId: string | null };

/**
 * What a routine DOES when it fires.
 *
 * A prompt routine is a message from the operator
 *
 * The prompt is posted as an ordinary USER message and answered by an
 * ordinary turn, through the same two calls `MessagesController.send` makes.
 * That is deliberate rather than provisional: a routine is the operator
 * asking the same thing on a schedule, and every property of a turn the
 * operator started — approvals, limits, memory, waking the computer on demand
 * — is one a scheduled turn needs too. A parallel "routine turn" would be a
 * second copy of all of it. What the row does not yet say is that a schedule
 * sent it; that is the provenance, and it lands with the task that
 * defines it rather than as a guess here.
 *
 * The job waits for the work
 *
 * `startTurn` resolves when the turn does, and `runToCompletion` when the
 * skill run does, so a firing's job is active for exactly as long as its work
 * is. That is what lets `lastStatus` be an outcome rather than "accepted",
 * and it is the span overlap suppression will be judged against.
 *
 * Authority is read from the row, at run time
 *
 * The job carries only a routine id. The owner is the routine's bot's user,
 * resolved when the firing runs, and every write after that is scoped by it:
 * a job is not a capability, and a routine deleted or disabled since it was
 * scheduled must not run as it was.
 */
@Injectable()
export class RoutineRunnerService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(MessagesService) private readonly messages: MessagesService,
    @Inject(TanStackTurns) private readonly turns: TanStackTurns,
    @Inject(TurnEventBus) private readonly events: TurnEventBus,
    @Inject(SkillRunService) private readonly skillRuns: SkillRunService,
    @Inject(ROUTINE_SCHEDULER) private readonly scheduler: RoutineScheduler,
    @Inject(StructuredLogger) private readonly logger: StructuredLogger,
    @Optional() @Inject(ModelResolutionService) private readonly models?: ModelResolutionService,
  ) {}

  async run(
    routineId: string,
    job?: { readonly jobId: string; readonly source: RoutineRunSource },
  ): Promise<RoutineRunOutcome> {
    const routine = await this.prisma.routine.findUnique({
      where: { id: routineId },
      include: { bot: { select: { userId: true } } },
    });

    // A scheduler whose row is gone fires forever unless something removes
    // it, and nothing else will: the delete that should have did not reach
    // Redis. The firing that notices is the one place left to do it.
    if (routine === null) {
      this.logger.info('routine.run.dropped', { routineId, reason: 'gone' });
      await this.scheduler.unschedule(routineId);
      return { kind: 'gone' };
    }

    const context = this.logger.child({ botId: routine.botId });
    if (!routine.enabled) {
      context.info('routine.run.dropped', { routineId, reason: 'disabled' });
      await this.scheduler.unschedule(routineId);
      return { kind: 'disabled' };
    }
    if (routine.endsOn !== null && dateInZone(new Date(), routine.timezone) > routine.endsOn) {
      context.info('routine.run.dropped', { routineId, reason: 'expired' });
      await this.scheduler.unschedule(routineId);
      return { kind: 'expired' };
    }

    const userId = routine.bot.userId;
    const startedAt = new Date();
    await this.record(routineId, userId, { lastRunAt: startedAt, lastStatus: 'RUNNING' });
    const runKey = job === undefined ? null : { routineId, jobId: job.jobId };
    let postedMessageId: string | null = null;
    if (runKey !== null && job !== undefined) {
      // BullMQ hands a firing out again when the worker running it died. The
      // message it posted is kept, not cleared: posting the prompt a second
      // time would have the bot do the routine's work twice.
      const history = await this.prisma.routineRun.upsert({
        where: { routineId_jobId: runKey, routine: { bot: { userId } } },
        create: {
          routine: { connect: { id: routineId, bot: { userId } } },
          jobId: job.jobId,
          source: job.source,
          startedAt,
          status: 'RUNNING',
        },
        update: { startedAt, status: 'RUNNING', silent: false },
        select: { messageId: true },
      });
      postedMessageId = history.messageId;
      const expired = await this.prisma.routineRun.findMany({
        where: { routineId, routine: { bot: { userId } } },
        orderBy: [{ startedAt: 'desc' }, { jobId: 'desc' }],
        skip: 20,
        select: { jobId: true },
      });
      if (expired.length > 0) {
        await this.prisma.routineRun.deleteMany({
          where: {
            routineId,
            routine: { bot: { userId } },
            jobId: { in: expired.map((row) => row.jobId) },
          },
        });
      }
    }
    context.info('routine.run.started', { routineId });

    let status: RunStatus;
    let silent = false;
    try {
      if (routine.skillId !== null) {
        status = await this.runSkill(userId, routine.skillId, routine.skillParams);
      } else if (postedMessageId !== null) {
        status = await this.runPosted(userId, routine.botId, postedMessageId);
      } else {
        const result = await this.runPrompt(
          userId,
          routine.botId,
          triggerText(routine),
          {
            id: routine.id,
            name: routine.name,
            timezone: routine.timezone,
            preCheckPrompt: routine.preCheckPrompt,
            silentOnNoAction: routine.silentOnNoAction,
          },
          async (messageId) => {
            await this.updateHistory(runKey, userId, { messageId });
          },
        );
        status = result.status;
        silent = result.silent;
      }
    } catch (error) {
      // Recorded before it is rethrown: the row is what the operator reads,
      // and a failure that only reached the worker's log would leave the
      // panel saying RUNNING for a firing that is long over.
      await this.record(routineId, userId, { lastStatus: 'FAILED' });
      await this.updateHistory(runKey, userId, { status: 'FAILED' });
      context.warn('routine.run.failed', {
        routineId,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      throw error;
    }

    await this.record(routineId, userId, { lastStatus: status });
    await this.updateHistory(runKey, userId, { status, silent });
    context.info('routine.run.settled', { routineId, status, ...(silent ? { silent: true } : {}) });
    return silent ? { kind: 'ran', status, silent: true } : { kind: 'ran', status };
  }

  /**
   * Lazy, silent-capable prompt routine execution (D-249).
   *
   * Does NOT unconditionally cold-boot a sandbox: a text-only or MCP routine
   * runs with zero container startup overhead, while a routine that invokes
   * computer/browser tools wakes its computer on demand through `assembleTurn`.
   *
   * When `preCheckPrompt` is set, evaluates a cheap `utilityModelId` gate first;
   * if `actionNeeded === false` and `silentOnNoAction` is true, records
   * `SUCCEEDED` without inserting any chat or Telegram messages.
   */
  private async runPrompt(
    userId: string,
    botId: string,
    prompt: string,
    routine: {
      readonly id: string;
      readonly name: string;
      readonly timezone: string;
      readonly preCheckPrompt: string | null;
      readonly silentOnNoAction: boolean;
    },
    onMessage: (id: string) => Promise<void>,
  ): Promise<{ readonly status: RunStatus; readonly silent: boolean }> {
    const preCheck = routine.preCheckPrompt?.trim() ?? '';
    if (routine.silentOnNoAction && preCheck !== '' && this.models !== undefined) {
      const verdict = await runUtilityPreCheck(this.models, {
        userId,
        routineName: routine.name,
        prompt,
        preCheckPrompt: preCheck,
        timezone: routine.timezone,
      });
      if (!verdict.actionNeeded) {
        this.logger.info('routine.run.silent_noop', {
          routineId: routine.id,
          botId,
          summary: verdict.summary,
        });
        return { status: 'SUCCEEDED', silent: true };
      }
    }

    // The message says which routine posted it, so what the turn
    // attaches is filed under that routine's goal.
    const created = await this.messages.createUserMessage(
      userId,
      botId,
      { content: prompt },
      { routineId: routine.id },
    );
    // The HTTP route answers its caller with the row; a firing has no
    // caller, so an open client learns of the message the way it learns of
    // any other it did not send.
    this.events.emitCreated(botId, created);
    await onMessage(created.id);
    await this.turns.startStored(userId, botId, {
      id: created.id,
      content: created.content,
      chainId: created.chainId,
      hopCount: 0,
    });
    return { status: runStatusOfTurn(await this.turnStatus(userId, created.id)), silent: false };
  }

  /**
   * The rest of a firing whose prompt is already in the thread. A run that
   * started for it belongs to run recovery, which resumes it, so it is only
   * reported here; a prompt the crash left unanswered is answered now.
   */
  private async runPosted(userId: string, botId: string, messageId: string): Promise<RunStatus> {
    if ((await this.turnStatus(userId, messageId)) === null) {
      const posted = await this.prisma.message.findFirst({
        where: { id: messageId, conversation: { bot: { id: botId, userId } } },
        select: { id: true, content: true, chainId: true },
      });
      if (posted !== null) await this.turns.startStored(userId, botId, { ...posted, hopCount: 0 });
    }
    return runStatusOfTurn(await this.turnStatus(userId, messageId));
  }

  /** Order by newest sequence so multi-run continuation chains report their final status. */
  private async turnStatus(userId: string, messageId: string): Promise<TurnStatus | null> {
    const turn = await this.prisma.agentTurn.findFirst({
      where: { triggerMessageId: messageId, bot: { userId } },
      orderBy: { sequence: 'desc' },
      select: { status: true },
    });
    return turn?.status ?? null;
  }

  private async runSkill(userId: string, skillId: string, params: unknown): Promise<RunStatus> {
    const { status } = await this.skillRuns.runToCompletion(userId, skillId, skillParamsOf(params));
    return status;
  }

  private async updateHistory(
    runKey: { routineId: string; jobId: string } | null,
    userId: string,
    data: { status?: RunStatus; messageId?: string; silent?: boolean },
  ): Promise<void> {
    if (runKey === null) return;
    await this.prisma.routineRun.updateMany({
      where: { ...runKey, routine: { bot: { userId } } },
      data,
    });
  }

  private async record(
    routineId: string,
    userId: string,
    data: { lastRunAt?: Date; lastStatus: RunStatus },
  ): Promise<void> {
    await this.prisma.routine.updateMany({ where: { id: routineId, bot: { userId } }, data });
  }
}

/**
 * A turn's status in the routine's vocabulary.
 *
 * No turn at all means `startTurn` deferred: another turn was running, and
 * the prompt is queued behind it. That is PENDING — the work is
 * owed, not done and not failed. A turn parked on an approval has not
 * finished either, so it reads as RUNNING until the operator answers.
 */
export function runStatusOfTurn(status: TurnStatus | null): RunStatus {
  switch (status) {
    case null:
      return 'PENDING';
    case 'running':
    case 'interrupted':
      return 'RUNNING';
    case 'completed':
      return 'SUCCEEDED';
    case 'aborted':
      return 'CANCELLED';
    case 'failed':
      return 'FAILED';
  }
}

/**
 * `Routine.skillParams` as a skill run's params.
 *
 * Parsed by the shared schema rather than cast: the column is untyped JSON,
 * and a value that is not an object is a routine that cannot run as written —
 * a FAILED firing says so, where running the skill with no params instead
 * would do something the operator did not schedule.
 */
function skillParamsOf(value: unknown): RunSkillBody['params'] {
  if (value === null) return {};
  const parsed = RunSkillBodySchema.shape.params.safeParse(value);
  if (!parsed.success) throw new Error("the routine's skillParams is not a JSON object");
  return parsed.data;
}

/**
 * "exactly one of prompt or skillId". A row with neither was written
 * around the CRUD's validation; posting an empty message for it would start
 * a turn about nothing, so the firing fails and says why.
 */
function promptOf(prompt: string | null): string {
  if (prompt === null || prompt.trim() === '') {
    throw new Error('the routine has neither a prompt nor a skill to run');
  }
  return prompt;
}

/**
 * What a prompt routine posts.
 *
 * The operator's own routine posts its prompt verbatim: it IS the operator
 * asking again. A routine the bot scheduled for itself is labelled as
 * one, because the message lands as a USER row, and a bot's note to its
 * future self rendered as if the operator had typed it would be a false
 * statement in the transcript about who asked.
 */
export function triggerText(routine: {
  readonly name: string;
  readonly prompt: string | null;
  readonly origin: 'OPERATOR' | 'BOT';
}): string {
  const prompt = promptOf(routine.prompt);
  return routine.origin === 'BOT'
    ? `Scheduled follow-up you set for yourself ("${routine.name}"):\n\n${prompt}`
    : prompt;
}
