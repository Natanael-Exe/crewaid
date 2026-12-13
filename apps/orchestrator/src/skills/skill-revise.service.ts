import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';

import { QueueOutcomeUnknownError } from '../common/producer-queues.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SKILL_REVISE_QUEUE, type SkillReviseQueue } from './skill-revise.queue.js';
import { withVersionWriteRetry } from './skill-version-write.js';
import {
  ModelResolutionService,
  type ResolvedTextModel,
} from '../models/model-resolution.service.js';
import { answerInstructions } from '../models/structured-answer.js';
import { askModelText } from '../models/text-call.js';

/** What a revision asks: the run engine's adapter for the bot's model. */
type TextModel = Pick<ResolvedTextModel, 'adapter'>;
import { correctedTask, refuseModelFailure, withDeadline } from './skill-model-call.js';
import {
  CompiledSkillSchema,
  SKILL_CONTEXT_SOURCE,
  TIMING_RULE,
} from './skill-compile.contract.js';
import { validateCompiled, type ValidatedSkill, type Verdict } from './skill-validator.js';

/** What a revision row answers on the wire (`SkillRevisionSchema`). */
const REVISION_VIEW = {
  id: true,
  skillId: true,
  status: true,
  resultSkillId: true,
  error: true,
  createdAt: true,
  endedAt: true,
} as const;

/** Compile a plain-language edit into a new, unapproved skill version. */
@Injectable()
export class SkillReviseService {
  private readonly logger = new Logger(SkillReviseService.name);

  /**
   * The same bound as a compile attempt, for the same reason — a wedged
   * provider must not hold a job open forever.
   */
  static readonly DEADLINE_MS = 180_000;

  /**
   * When an unsettled revision is reported FAILED on read (D-252).
   *
   * Give waiting jobs fifteen minutes to start and running jobs fifteen
   * minutes from their claim. Two model attempts can take up to six minutes.
   */
  static readonly STALE_AFTER_MS = 15 * 60_000;

  // Explicit tokens: vitest/esbuild emits no design:paramtypes, so type-based
  // DI resolution silently fails in the integration suite.
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ModelResolutionService) private readonly models: ModelResolutionService,
    /** Null without Redis: the job then runs in this process. */
    @Optional()
    @Inject(SKILL_REVISE_QUEUE)
    private readonly queue: SkillReviseQueue | null = null,
  ) {}

  /**
   * `POST /skills/:id/revise` (D-252): record the revision and hand it to the
   * job, answering at once. The client polls `status` for the outcome.
   */
  async request(userId: string, skillId: string, instruction: string) {
    const skill = await this.prisma.skill.findFirst({
      where: { id: skillId, bot: { userId } },
      select: { id: true, botId: true },
    });
    if (skill === null || skill.botId === null) throw new NotFoundException('Skill not found');

    const revision = await this.prisma.skillRevision.create({
      data: { skillId: skill.id, instruction },
      select: REVISION_VIEW,
    });
    if (this.queue === null) {
      // No Redis: the same job, in this process. `process` settles every
      // outcome on the row and never rejects.
      void this.process(revision.id).catch((error: unknown) => {
        this.logger.error(`skill revision ${revision.id} crashed: ${messageOf(error)}`);
      });
      return revision;
    }
    try {
      await this.queue.enqueue(revision.id);
      return revision;
    } catch (error: unknown) {
      if (error instanceof QueueOutcomeUnknownError) {
        this.logger.warn(`revision ${revision.id} enqueue was not acknowledged`);
        return revision;
      }
      await this.fail(
        { id: revision.id, status: 'PENDING' },
        `the revision could not be queued: ${messageOf(error)}`,
      );
      return this.prisma.skillRevision.findFirstOrThrow({
        where: { id: revision.id, skill: { bot: { userId } } },
        select: REVISION_VIEW,
      });
    }
  }

  /**
   * `GET /skills/:id/revisions/:revisionId`. `skillId` is part of the lookup
   * for the reason `SkillRunService.status` gives: the guard fences the
   * revision by its own id, and this checks it is a revision OF that skill.
   */
  async status(userId: string, skillId: string, revisionId: string) {
    const row = await this.prisma.skillRevision.findFirst({
      where: { id: revisionId, skill: { id: skillId, bot: { userId } } },
      select: { ...REVISION_VIEW, startedAt: true },
    });
    if (row === null) throw new NotFoundException('Revision not found');
    const { startedAt, ...revision } = row;
    const deadline = new Date(Date.now() - SkillReviseService.STALE_AFTER_MS);
    const unsettled = revision.status === 'PENDING' || revision.status === 'RUNNING';
    if (!unsettled || (startedAt ?? revision.createdAt) > deadline) return revision;
    // Recheck the deadline in the write: a worker may have just claimed an old job.
    await this.fail(
      {
        id: revisionId,
        skill: { id: skillId, bot: { userId } },
        OR: [
          { status: 'PENDING', createdAt: { lte: deadline } },
          { status: 'RUNNING', startedAt: { lte: deadline } },
          { status: 'RUNNING', startedAt: null, createdAt: { lte: deadline } },
        ],
      },
      'the revision did not finish — it may not have survived a restart; ask again',
    );
    return this.prisma.skillRevision.findFirstOrThrow({
      where: { id: revisionId, skill: { id: skillId, bot: { userId } } },
      select: REVISION_VIEW,
    });
  }

  /**
   * The job: claim the row, compile the change, settle the row. Never
   * rejects — every outcome, including a refusal the operator must read, is
   * the row's to carry.
   */
  async process(revisionId: string): Promise<void> {
    // The job carries only the id; the owner is read from the row, the way a
    // compile reads it from its recording — a job has no signed-in caller.
    const revision = await this.prisma.skillRevision.findUnique({
      where: { id: revisionId },
      select: {
        status: true,
        skillId: true,
        instruction: true,
        skill: { select: { bot: { select: { userId: true } } } },
      },
    });
    if (revision?.status !== 'PENDING') return;
    const claimed = await this.prisma.skillRevision.updateMany({
      where: { id: revisionId, status: 'PENDING' },
      data: { status: 'RUNNING', startedAt: new Date() },
    });
    if (claimed.count === 0) return;

    const userId = revision.skill.bot?.userId;
    try {
      if (userId === undefined) throw new NotFoundException('Skill not found');
      await this.revise(userId, revision.skillId, revision.instruction, revisionId);
    } catch (error: unknown) {
      await this.fail({ id: revisionId, status: 'RUNNING' }, messageOf(error));
    }
  }

  /** The job machinery failed (a stall, a lost connection): say so on the row. */
  async settleAbandoned(revisionId: string, reason: string): Promise<void> {
    await this.fail(
      { id: revisionId, status: { in: ['PENDING', 'RUNNING'] } },
      `the revision job failed: ${reason}`,
    );
  }

  /** A terminal write, fenced to the states this caller owns. Never rejects. */
  private async fail(
    where: Prisma.SkillRevisionWhereInput & { id: string },
    error: string,
  ): Promise<void> {
    try {
      await this.prisma.skillRevision.updateMany({
        where,
        data: { status: 'FAILED', error, endedAt: new Date() },
      });
    } catch (writeError: unknown) {
      this.logger.error(
        `skill revision ${where.id} failed and that could not be recorded: ${messageOf(writeError)}`,
      );
    }
  }

  /** Compile one sentence of change into the skill's next version. */
  async revise(userId: string, skillId: string, instruction: string, revisionId?: string) {
    const skill = await this.prisma.skill.findFirst({
      where: { id: skillId, bot: { userId } },
      select: {
        id: true,
        botId: true,
        name: true,
        description: true,
        paramsSchema: true,
        steps: true,
        script: true,
      },
    });
    if (skill === null || skill.botId === null) throw new NotFoundException('Skill not found');

    const model = await this.resolveModel(userId, skill.botId);
    const task = describeSkill(skill) + `\n\nWhat to change: ${instruction}`;

    const first = await this.ask(model, task, skill.name);
    let revised = first;
    if (!revised.ok) {
      // The same single corrective retry the compile gives: the
      // defects are sentences addressed to the model, and the change is still
      // in front of it.
      this.logger.warn(
        `skill ${skill.id}: the revision was rejected (${revised.defects.join('; ')}); ` +
          'retrying once with the defects named',
      );
      revised = await this.ask(model, correctedTask(task, revised.defects), skill.name);
    }
    if (!revised.ok) {
      // The operator is waiting on the revision row, so the refusal is its
      // error — a readable sentence about their change rather than a stalled
      // dialog.
      throw new BadRequestException(
        `the compiler could not apply that change: ${revised.defects.join('; ')}`,
      );
    }

    return this.persist(userId, skill.id, revised.skill, revisionId);
  }

  /** Resolve the model from the same owner-scoped bot that owns the skill. */
  private async resolveModel(userId: string, botId: string): Promise<TextModel> {
    const bot = await this.prisma.bot.findFirst({
      where: { id: botId, userId },
      select: { modelId: true },
    });
    if (bot === null) throw new NotFoundException('Skill not found');
    return this.models.resolveText(userId, bot.modelId);
  }

  /**
   * One bounded attempt, judged by the compile's own validator plus the name
   * lock this route adds.
   */
  private async ask(model: TextModel, task: string, lockedName: string): Promise<Verdict> {
    let reply: string;
    try {
      // R3: a resolved model, never an endpoint.
      reply = await withDeadline(SkillReviseService.DEADLINE_MS, (signal) =>
        askModelText(model, {
          system: `${REVISE_SYSTEM_PROMPT}

${answerInstructions(CompiledSkillSchema)}`,
          prompt: task,
          signal,
        }),
      );
    } catch (error: unknown) {
      // The deadline's sentence is written for an operator; a provider's is
      // converted here, where it is still known that a model was involved.
      // 503, not 400: the model or the network failed, and saying "your change
      // was bad" about a provider outage is the same wrong-system sentence
      // The normalizer exists to avoid.
      const refused = refuseModelFailure(error, 'revise', this.logger);
      throw new ServiceUnavailableException(refused.message);
    }

    const verdict = validateCompiled(reply);
    if (!verdict.ok) return verdict;
    if (verdict.skill.name !== lockedName) {
      return {
        ok: false,
        defects: [
          `the name must stay "${lockedName}" — a revision changes the skill, it does not rename it`,
        ],
      };
    }
    return verdict;
  }

  /**
   * Allocate the next version, retrying transaction/write conflicts — the
   * shared Serializable-and-retry every version write now goes through.
   */
  private async persist(
    userId: string,
    skillId: string,
    revised: ValidatedSkill,
    revisionId?: string,
  ) {
    return withVersionWriteRetry(this.prisma, async (tx) => {
      const current = await tx.skill.findFirst({
        where: { id: skillId, bot: { userId } },
      });
      if (current === null) throw new NotFoundException('Skill not found');

      const latest = await tx.skill.findFirst({
        where: { botId: current.botId, name: current.name, bot: { userId } },
        orderBy: { version: 'desc' },
        select: { version: true },
      });

      const written = await tx.skill.create({
        data: {
          botId: current.botId,
          name: current.name,
          description: revised.description,
          paramsSchema: revised.paramsSchema,
          steps: [...revised.steps],
          script: revised.script,
          version: (latest?.version ?? current.version) + 1,
          status: 'DRAFT',
          sourceRecordingId: current.sourceRecordingId,
        },
      });
      if (revisionId !== undefined) {
        // An expired or abandoned job must never leave a draft behind.
        const settled = await tx.skillRevision.updateMany({
          where: { id: revisionId, skill: { id: skillId, bot: { userId } }, status: 'RUNNING' },
          data: {
            status: 'SUCCEEDED',
            resultSkillId: written.id,
            error: null,
            endedAt: new Date(),
          },
        });
        if (settled.count !== 1) throw new ConflictException('The revision is no longer running.');
      }
      return written;
    });
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The revise prompt: the skill as it stands, then the change, then the rules
 * that make the answer an EDIT rather than a fresh composition.
 *
 * `SKILL_CONTEXT_SOURCE` is the same source the compiler writes scripts
 * against, sent for the same reason (the account of asking with what we
 * judge by): a paraphrase of the interface is how a revision emits a method
 * the runtime does not have.
 */
const REVISE_SYSTEM_PROMPT = `You revise an existing recorded skill: a TypeScript module that reproduces a task on a
Linux desktop. The person who recorded the task has said what should change, in their own
words; you return the whole skill again, with that change made.

The module default-exports \`async function run(ctx, params)\`, where \`ctx\` is:

${SKILL_CONTEXT_SOURCE}

Rules:
  - Use only the methods above. There is no other API, no imports, and no
    filesystem or network access.
  - The name is fixed: return exactly the name you were given.
  - This is an edit, not a re-recording. Keep everything the change does not
    ask to touch — the same steps in the same order, the same selectors, the
    same coordinates, the same parameters. Rewrite only what the change makes
    wrong.
  - Update \`description\` and \`steps\` where the change makes the old wording
    untrue, and only there. \`steps\` stays one short sentence per meaningful
    action, in order, in plain language — no coordinates, selectors, variable
    names, or code.
  - Coordinates are absolute, in the screen resolution the skill was recorded
    at; a change never re-measures them.
  - ${TIMING_RULE}
  - \`ctx.log\` each meaningful step, so a failed run says where it stopped.`;

/**
 * The user turn: what the skill is now, machine halves included.
 *
 * The script goes over as source rather than as a description of itself —
 * the revision has to preserve code it cannot see — and `steps` goes with it
 * because the summary is the half the model is asked to keep true.
 */
function describeSkill(skill: {
  readonly name: string;
  readonly description: string;
  readonly paramsSchema: unknown;
  readonly steps: unknown;
  readonly script: string;
}): string {
  const steps = Array.isArray(skill.steps)
    ? skill.steps.filter((step): step is string => typeof step === 'string')
    : [];
  const summary =
    steps.length === 0
      ? '(the person never saw a summary for this skill)'
      : steps.map((step, index) => `  ${index + 1}. ${step}`).join('\n');

  return `The skill as it stands:

name: ${skill.name}
description: ${skill.description}
steps:
${summary}

The parameters it takes (JSON Schema):
${JSON.stringify(skill.paramsSchema, null, 2)}

Its script:

\`\`\`ts
${skill.script}
\`\`\``;
}
