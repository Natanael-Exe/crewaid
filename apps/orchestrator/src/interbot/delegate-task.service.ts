import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { JsonSchema, type Json } from '@crewaid/shared';
import { agentInstructionBlocks } from '../agent/agent-instructions.js';
import { AgentBrowserService } from '../agent/agent-browser.service.js';
import { readMemoryBudgetChars } from '../agent/agent-loop.config.js';
import { AgentSessionService } from '../agent/agent-session.service.js';
import {
  DEFAULT_DELEGATE_MAX_DURATION_MS,
  DEFAULT_DELEGATE_MAX_STEPS,
  runDelegatedTurn,
  type DelegatedTurnInput,
  type DelegatedTurnResult,
} from '../agent/execution/delegated-turn-runner.js';
import { createDispatchLedger } from '../agent/policy/dispatch-ledger.js';
import { createPolicyProposalStore } from '../agent/policy/proposal-store.js';
import { createPolicyRuntime, type ToolDispatchPort } from '../agent/policy/runtime.js';
import { ToolPolicyStateService } from '../agent/policy/state.service.js';
import { SEAT_TOOL_KINDS } from '../agent/seat-admission.js';
import type { ToolSet } from '../agent/tool-contract.js';
import { SEAT_BUILTIN, ToolRegistry, type ToolContext } from '../agent/tool-registry.js';
import { TanStackTurns } from '../agent/tanstack-turns.js';
import { TurnEventBus } from '../agent/turn-event.bus.js';
import { TURN_BOT_SELECT } from '../agent/turn-assembly.js';
import { createTurnBrowser } from '../agent/turn-browser.js';
import { createTurnFileTracker } from '../agent/turn-file-tracker.js';
import {
  captureCandidates,
  WorkspaceFileCaptureService,
} from '../work/workspace-file-capture.service.js';
import { filingIds } from '../work/file-deliverable.js';
import { createTurnComputer } from '../agent/turn-computer.js';
import { buildMemoryBlock, type TurnMemory } from '../agent/turn-memory.js';
import { NO_PLUGIN_TOOLS, TurnPlugins, type BotPluginTools } from '../agent/turn-plugins.js';
import { recordRunDisplay } from '../agent/persistence/run-display-decision.js';
import { MACHINE_HOME } from '../agent/workspace-paths.js';
import { readEdition } from '../common/edition.config.js';
import { StructuredLogger } from '../logging/structured-logger.js';
import { MemoryService } from '../memory/memory.service.js';
import { ModelResolutionService } from '../models/model-resolution.service.js';
import { readReasoningEffort } from '../models/reasoning-policy.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { languageName, userPreferences } from '../providers/user-preferences.js';
import { IdentityService } from '../sandbox/identity.service.js';
import { SandboxReadinessService } from '../sandbox/sandbox-readiness.service.js';
import { SeatService } from '../sandbox/seat.service.js';
import { SeatControlService } from '../screen/seat-control.service.js';
import { AI_TELEMETRY, type AiTelemetrySink } from '../telemetry/ai-telemetry.js';
import { effectiveTokenBudget, isWithinHopLimit, isWithinTokenBudget, nextHop } from './chain.js';
import { ChainBudgetService } from './chain-budget.service.js';
import { CHAIN_LIMITS, type ChainLimits } from './chain.config.js';
import { PrismaPeerDirectory } from './peer-directory.js';
import { describePeers, resolvePeer } from './send-message.tool.js';
import { WorkflowControlService } from './workflow-control.service.js';

export type DelegateTaskInput = {
  readonly botId: string;
  readonly goal: string;
  readonly inputs?: Record<string, Json> | undefined;
  readonly outputFormat?: string | undefined;
  readonly maxSteps?: number | undefined;
  readonly taskId?: string | undefined;
  readonly goalId?: string | undefined;
};

export type DelegateTaskHandoff = {
  readonly status: 'completed' | 'blocked' | 'max_steps' | 'failed';
  readonly botId: string;
  readonly botName: string;
  readonly summary: string;
  readonly deliverableIds: readonly string[];
  readonly files: readonly string[];
  readonly blockedActions?: readonly string[] | undefined;
  readonly error?: string | undefined;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly steps: number;
  };
};

export type DelegateTaskResult =
  | { readonly ok: true; readonly handoff: DelegateTaskHandoff }
  | { readonly ok: false; readonly reason: string };

/** Tools excluded from synchronous delegated specialists to prevent nested recursion or user-chat spam. */
const EXCLUDED_DELEGATED_TOOLS = new Set(['delegate_task', 'send_message']);

/**
 * A delegated run ends by its own time limit; one still running this long
 * after it started belonged to a process that died, and holds the
 * specialist's active key for nobody.
 */
export const DELEGATED_RUN_ABANDONED_MS = DEFAULT_DELEGATE_MAX_DURATION_MS + 5 * 60_000;
const DELEGATED_RUN_SWEEP_MS = 60_000;

type DelegatedRun = {
  readonly userId: string;
  readonly botId: string;
  readonly runId: string;
  readonly conversationId: string;
  readonly startedAt: Date;
};

type SpecialistClaim =
  ({ readonly kind: 'claimed' } & DelegatedRun) | { readonly kind: 'gone' | 'busy' | 'awaiting' };

const DELEGATED_SPECIALIST_NOTE =
  'You are executing an isolated delegated task for a coordinator teammate. ' +
  'Complete the objective using your own expertise and allowed tools, and reply with a concise, ' +
  'factual handoff summary containing concrete results, created file paths (when relevant), and any blocked actions. ' +
  'Publish a file with attach_file only when the objective asks for a file or produces a standalone user-facing artifact ' +
  '(prefer .md for readable reports/summaries and .csv only for tabular datasets; skip files for action-only tasks or short results that fit in the summary, and keep working logs/scratch notes in the workspace). ' +
  'Include the resulting deliverableIds in your handoff for any published files. Address the coordinator and report only verified results.';

export type DelegatedTurnExecutor = (input: DelegatedTurnInput) => Promise<DelegatedTurnResult>;

function buildDelegationBrief(
  coordinatorName: string | undefined,
  input: DelegateTaskInput,
): string {
  const sections: string[] = [
    `Delegated task from ${coordinatorName?.trim() || 'your coordinator teammate'}:`,
    '',
    `Objective:\n${input.goal.trim()}`,
  ];
  if (input.inputs !== undefined && Object.keys(input.inputs).length > 0) {
    sections.push(`Inputs:\n${JSON.stringify(input.inputs, null, 2)}`);
  }
  if (input.outputFormat !== undefined && input.outputFormat.trim() !== '') {
    sections.push(`Requested output format:\n${input.outputFormat.trim()}`);
  }
  return sections.join('\n\n');
}

function recordToolArtifacts(
  name: string,
  args: Json,
  output: unknown,
  files: Set<string>,
  deliverableIds: Set<string>,
): void {
  if (
    (name === 'fs_write' || name === 'fs_edit' || name === 'attach_file') &&
    typeof args === 'object' &&
    args !== null &&
    !Array.isArray(args)
  ) {
    const path = args['path'];
    if (typeof path === 'string' && path.trim() !== '') {
      files.add(path.trim());
    }
  }
  if (typeof output === 'string') {
    for (const match of output.matchAll(/\bdeliverableId=([a-z0-9_-]{8,})\b/gi)) {
      if (match[1] !== undefined) deliverableIds.add(match[1]);
    }
  } else if (typeof output === 'object' && output !== null && !Array.isArray(output)) {
    const id = (output as Record<string, unknown>)['deliverableId'];
    if (typeof id === 'string' && id.trim() !== '') {
      deliverableIds.add(id.trim());
    }
  }
}

/**
 * Isolated parallel specialist runner backing `delegate_task` (D-250).
 *
 * Runs a target specialist bot in an ephemeral sub-context reusing its persona,
 * memory, tools, and policy without persisting messages into the specialist's
 * user chat. Multiple `delegate_task` calls emitted in one coordinator step run
 * concurrently and return compact structured handoffs while charging token
 * spend back to the parent turn.
 *
 * The specialist acts on its own computer, browser and seat, so a delegation
 * is a run of the specialist like any other: it takes the specialist's active
 * key (a busy specialist is refused, and its chat waits for the delegation),
 * and every tool call goes through the same policy runtime as a chat turn's,
 * with its preflight, dispatch ledger, commit outcomes and seat-identity
 * fence. The run row and its ledger are what the specialist did; what it
 * found is the handoff in the coordinator's chat.
 */
@Injectable()
export class DelegateTaskService implements OnModuleInit, OnModuleDestroy {
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private readonly memoryBudgetChars = readMemoryBudgetChars(
    process.env['AGENT_MEMORY_BUDGET_CHARS'],
  );

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ModelResolutionService) private readonly models: ModelResolutionService,
    @Inject(MemoryService) private readonly memories: MemoryService,
    @Inject(ToolRegistry) private readonly tools: ToolRegistry,
    @Inject(TurnPlugins) private readonly plugins: TurnPlugins,
    @Inject(SandboxReadinessService) private readonly computers: SandboxReadinessService,
    @Inject(AgentBrowserService) private readonly browsers: AgentBrowserService,
    @Inject(AgentSessionService) private readonly sessions: AgentSessionService,
    @Inject(IdentityService) private readonly identities: IdentityService,
    @Inject(SeatService) private readonly seats: SeatService,
    @Inject(ToolPolicyStateService) private readonly policyState: ToolPolicyStateService,
    @Inject(PrismaPeerDirectory) private readonly directory: PrismaPeerDirectory,
    @Inject(ChainBudgetService) private readonly budget: ChainBudgetService,
    @Inject(CHAIN_LIMITS) private readonly limits: ChainLimits,
    @Inject(AI_TELEMETRY) private readonly telemetry: AiTelemetrySink,
    @Inject(StructuredLogger) private readonly logger: StructuredLogger,
    @Optional() @Inject(WorkflowControlService) private readonly workflow?: WorkflowControlService,
    @Optional() @Inject(SeatControlService) private readonly seatControl?: SeatControlService,
    @Optional() @Inject(TurnEventBus) private readonly events?: TurnEventBus,
    @Optional() @Inject(TanStackTurns) private readonly turns?: TanStackTurns,
    @Optional() private readonly executeTurn: DelegatedTurnExecutor = runDelegatedTurn,
    @Optional()
    @Inject(WorkspaceFileCaptureService)
    private readonly fileCapture?: WorkspaceFileCaptureService,
  ) {}

  onModuleInit(): void {
    this.sweepTimer = setInterval(() => {
      void this.sweepAbandonedRuns().catch((error: unknown) => {
        this.logger.warn('interbot.delegate.sweep_failed', {
          detail: error instanceof Error ? error.message : 'unknown',
        });
      });
    }, DELEGATED_RUN_SWEEP_MS);
    this.sweepTimer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
  }

  /**
   * Closes delegated runs whose process died. Chat recovery reclaims only runs
   * with a worker lease and resumes them from their trigger message, which a
   * delegated run has neither of, so without this its specialist would stay
   * busy for good.
   */
  async sweepAbandonedRuns(now = new Date()): Promise<number> {
    const abandoned = await this.prisma.agentTurn.findMany({
      where: {
        status: 'running',
        delegatedByRunId: { not: null },
        startedAt: { lt: new Date(now.getTime() - DELEGATED_RUN_ABANDONED_MS) },
      },
      select: {
        id: true,
        botId: true,
        conversationId: true,
        startedAt: true,
        bot: { select: { userId: true } },
      },
      take: 100,
    });
    let closed = 0;
    for (const run of abandoned) {
      const delegated = {
        userId: run.bot.userId,
        botId: run.botId,
        runId: run.id,
        conversationId: run.conversationId,
        startedAt: run.startedAt,
      };
      if (await this.closeRun(delegated, 'failed', 'WORKER_LOST')) closed += 1;
    }
    return closed;
  }

  /**
   * Takes the specialist's active key for a new run, as a chat run claims it:
   * the bot row is locked first, so a chat claim and this one cannot both find
   * it free. A specialist waiting on a decision is refused too, since the run
   * that answer resumes needs the key.
   */
  private claimSpecialist(
    userId: string,
    botId: string,
    delegatedByRunId: string,
  ): Promise<SpecialistClaim> {
    return this.prisma.$transaction(async (tx) => {
      const bots = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "Bot" WHERE id = ${botId} AND "userId" = ${userId} FOR UPDATE`;
      const conversation = await tx.conversation.findFirst({
        where: { botId, bot: { userId } },
        select: { id: true },
      });
      if (bots.length !== 1 || conversation === null) return { kind: 'gone' };
      const active = await tx.agentTurn.findFirst({
        where: { activeKey: botId, botId, bot: { userId } },
        select: { id: true },
      });
      if (active !== null) return { kind: 'busy' };
      const pending = await tx.runInterrupt.count({
        where: { userId, status: 'pending', run: { botId, bot: { userId } } },
      });
      if (pending > 0) return { kind: 'awaiting' };
      const run = await tx.agentTurn.create({
        data: {
          bot: { connect: { id: botId, userId } },
          conversation: { connect: { id: conversation.id, bot: { userId } } },
          activeKey: botId,
          triggerMessageId: randomUUID(),
          status: 'running',
          delegatedByRunId,
        },
        select: { id: true, startedAt: true },
      });
      await tx.bot.updateMany({ where: { id: botId, userId }, data: { status: 'ACTING' } });
      return {
        kind: 'claimed',
        userId,
        botId,
        runId: run.id,
        conversationId: conversation.id,
        startedAt: run.startedAt,
      };
    });
  }

  /**
   * Ends a delegated run and frees its specialist, then answers what waited on
   * it. False when the run had already ended.
   */
  private async closeRun(
    run: DelegatedRun,
    status: 'completed' | 'failed' | 'aborted',
    errorCode?: string,
  ): Promise<boolean> {
    const { userId, botId, runId } = run;
    const closed = await this.prisma.$transaction(async (tx) => {
      const terminal = await tx.agentTurn.updateMany({
        where: { id: runId, botId, status: 'running', bot: { userId } },
        data: {
          status,
          endedAt: new Date(),
          activeKey: null,
          ...(errorCode === undefined ? {} : { errorCode }),
        },
      });
      if (terminal.count !== 1) return false;
      await recordRunDisplay(tx, { userId, botId, threadId: run.conversationId, runId }, status);
      await tx.bot.updateMany({ where: { id: botId, userId }, data: { status: 'IDLE' } });
      return true;
    });
    if (!closed) return false;
    this.events?.emitBotStatus(botId, 'IDLE');
    await this.answerWaiting(run).catch((error: unknown) => {
      this.logger.warn('interbot.delegate.waiting_failed', {
        botId,
        detail: error instanceof Error ? error.message : 'unknown',
      });
    });
    return true;
  }

  /**
   * What reached the specialist while a delegation held it: a person's message,
   * steered at the delegated run, which never reads one, or a teammate's that
   * expects a reply, left stored for the run holding the key. A chat run's
   * settlement answers these; a delegated run has none, so its close starts
   * one run for the newest, which takes the others in as earlier context.
   */
  private async answerWaiting(run: DelegatedRun): Promise<void> {
    if (this.turns === undefined) return;
    const { userId, botId } = run;
    const waiting = await this.prisma.message.findMany({
      where: {
        conversationId: run.conversationId,
        conversation: { bot: { id: botId, userId } },
        runId: null,
        // A person's message keeps `runId: null` once answered; none was
        // answered after this run took the key, since nothing else could run.
        createdAt: { gte: run.startedAt },
        OR: [
          { author: 'USER', steeredAt: null },
          {
            AND: [
              { author: 'BOT' },
              { expectReply: true },
              { fromBotId: { not: null } },
              { NOT: { fromBotId: botId } },
            ],
          },
        ],
      },
      orderBy: { sequence: 'desc' },
      take: 20,
      select: { id: true, author: true, content: true, chainId: true, hopCount: true },
    });
    const newest = waiting.find((row) => row.author === 'USER') ?? waiting[0];
    if (newest === undefined) return;
    await this.turns.dispatchStored(userId, botId, {
      id: newest.id,
      content: newest.content,
      chainId: newest.chainId,
      hopCount: newest.hopCount,
    });
  }

  async run(
    context: ToolContext,
    input: DelegateTaskInput,
    options?: { readonly signal?: AbortSignal; readonly parentToolCallId?: string },
  ): Promise<DelegateTaskResult> {
    const parentRunId = context.runId;
    if (parentRunId === undefined)
      return { ok: false, reason: 'delegate_task can only be used during a turn.' };
    const peers = await this.directory.peers(context.userId, context.botId);
    const resolvedPeer = resolvePeer(peers, input.botId);
    if (resolvedPeer.kind === 'unknown') {
      return {
        ok: false,
        reason: `There is no teammate called ${JSON.stringify(input.botId)}. ${describePeers(peers)}`,
      };
    }
    if (resolvedPeer.kind === 'ambiguous') {
      const ids = resolvedPeer.candidates.map((peer) => peer.id).join(', ');
      return {
        ok: false,
        reason:
          `More than one teammate is called ${JSON.stringify(input.botId)}. ` +
          `Use one of these ids instead: ${ids}.`,
      };
    }

    const position = nextHop(context.trigger);
    if (this.workflow !== undefined) {
      const decision = await this.workflow.canSend(
        context.userId,
        position.chainId,
        context.botId,
        resolvedPeer.peer.id,
      );
      if (!decision.allowed) {
        return { ok: false, reason: decision.reason };
      }
    }
    if (!isWithinHopLimit(position, this.limits.maxHops)) {
      return {
        ok: false,
        reason:
          `This workflow has reached its limit of ${this.limits.maxHops} delegation hops, ` +
          `so ${resolvedPeer.peer.name} was not invoked. Finish the work yourself or tell the user.`,
      };
    }
    const tokenBudget = effectiveTokenBudget(this.limits.maxTokens, undefined);
    if (tokenBudget > 0) {
      const spent = await this.budget.spentTokens(context.userId, position.chainId);
      if (!isWithinTokenBudget(spent, tokenBudget)) {
        const wrapping = await this.workflow?.startBudgetWrapUp?.(
          context.userId,
          position.chainId,
          spent,
          tokenBudget,
        );
        return {
          ok: false,
          reason:
            `This workflow has spent its token budget (${spent.toLocaleString('en-US')} of ` +
            `${tokenBudget.toLocaleString('en-US')}), so ${resolvedPeer.peer.name} was not invoked.` +
            (wrapping ? ' It is wrapping up. Return your finished work and blockers.' : ''),
        };
      }
    }

    const specialist = await this.findSpecialist(context.userId, resolvedPeer.peer.id);
    if (specialist === null) {
      return {
        ok: false,
        reason: `${resolvedPeer.peer.name} is no longer on this team.`,
      };
    }

    const claim = await this.claimSpecialist(context.userId, specialist.id, parentRunId);
    if (claim.kind !== 'claimed') {
      return {
        ok: false,
        reason:
          claim.kind === 'gone'
            ? `${specialist.name} is no longer on this team.`
            : claim.kind === 'busy'
              ? `${specialist.name} is busy with other work right now, so it was not invoked. ` +
                'Try again once it is free, or use send_message to leave it a request.'
              : `${specialist.name} is waiting for the user to answer an approval, so it was not ` +
                'invoked. Try again after that is answered.',
      };
    }
    let runStatus: 'completed' | 'failed' | 'aborted' = 'failed';
    try {
      const handoff = await this.runClaimed(
        context,
        parentRunId,
        input,
        specialist,
        position,
        claim,
        options,
      );
      runStatus =
        options?.signal?.aborted === true
          ? 'aborted'
          : handoff.status === 'failed'
            ? 'failed'
            : 'completed';
      return { ok: true, handoff };
    } finally {
      await this.closeRun(claim, runStatus).catch((error: unknown) => {
        this.logger.warn('interbot.delegate.close_failed', {
          botId: specialist.id,
          detail: error instanceof Error ? error.message : 'unknown',
        });
      });
    }
  }

  private async runClaimed(
    context: ToolContext,
    parentRunId: string,
    input: DelegateTaskInput,
    specialist: NonNullable<Awaited<ReturnType<DelegateTaskService['findSpecialist']>>>,
    position: ReturnType<typeof nextHop>,
    claim: Extract<SpecialistClaim, { kind: 'claimed' }>,
    options?: { readonly signal?: AbortSignal; readonly parentToolCallId?: string },
  ): Promise<DelegateTaskHandoff> {
    const specialistLogger = this.logger.child({
      botId: specialist.id,
      chainId: position.chainId,
    });

    const [resolvedModel, memory, pluginTools, teammateRows] = await Promise.all([
      this.models.resolveText(context.userId, specialist.modelId),
      buildMemoryBlock(this.memories, this.memoryBudgetChars, {
        userId: context.userId,
        botId: specialist.id,
        groupId: specialist.group?.id ?? null,
        triggerContent: input.goal,
      }).catch((error: unknown): TurnMemory | undefined => {
        specialistLogger.warn('interbot.delegate.memory_unavailable', {
          detail: error instanceof Error ? error.message : 'unknown',
        });
        return undefined;
      }),
      this.plugins
        .toolsForBot(context.userId, specialist.id)
        .then((loaded): BotPluginTools => ({ ...NO_PLUGIN_TOOLS, ...loaded }))
        .catch((): BotPluginTools => NO_PLUGIN_TOOLS),
      this.prisma.bot.findMany({
        where: { userId: context.userId, id: { not: specialist.id } },
        select: { id: true, name: true, role: true, sandboxId: true, groupId: true },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      }),
    ]);

    const computer = createTurnComputer({
      readiness: this.computers,
      userId: context.userId,
      botId: specialist.id,
      logger: specialistLogger,
    });
    const fileTracker = createTurnFileTracker();
    // Nested tools share the coordinator call's reserved result row, including tool events.
    const announceToolCallId = context.announceToolCallId ?? options?.parentToolCallId;
    const attachmentHost = () => context.attachmentHost(options?.parentToolCallId ?? claim.runId);
    const defaultFiling = filingIds(input, context.defaultFiling);
    const session = async () => {
      await computer.ensure();
      return this.sessions.restrictedFor(specialist.id);
    };
    const browser = createTurnBrowser({
      computer,
      connect: () => this.browsers.connect(specialist.id),
    });

    const files = new Set<string>();
    const deliverableIds = new Set<string>();
    const blockedActions: string[] = [];

    const scope = {
      userId: context.userId,
      botId: specialist.id,
      conversationId: claim.conversationId,
      runId: claim.runId,
    };
    let identitySelected = false;
    const resolvedToolsHolder: { current?: ReturnType<ToolRegistry['resolveFor']> } = {};
    const policy = createPolicyRuntime({
      stepCache: true,
      project: (name, args) => {
        const resolved = resolvedToolsHolder.current;
        if (resolved === undefined) throw new Error('POLICY_UNAVAILABLE: tools are not ready.');
        return resolved.projectCall(name, args);
      },
      store: createPolicyProposalStore(this.prisma, scope),
      dispatches: createDispatchLedger(this.prisma, scope),
      read: async (call, prepare) => {
        if (prepare && call.behavior?.effect === 'seat') await computer.ensure();
        return this.policyState.read(context.userId, specialist.id, call, prepare);
      },
      preflight: async (name) => {
        const kind = name === 'run_skill' ? 'targeted' : SEAT_TOOL_KINDS[name];
        if (kind === undefined || kind === 'observation') return null;
        const admitted = await this.seatControl
          ?.portFor(specialist.id)
          .admit(kind, options?.signal);
        if (admitted === undefined) return null;
        if (!admitted.ok) return `${admitted.refusal.code}: ${admitted.refusal.message}`;
        admitted.release();
        return null;
      },
      afterIdentity: async () => {
        if (!identitySelected) return null;
        await computer.ensure();
        await browser.page();
        return this.policyState.read(
          context.userId,
          specialist.id,
          { name: 'browser_click', args: {}, behavior: SEAT_BUILTIN },
          false,
        );
      },
    });
    // Call ids come from the model's provider and are unique only within one
    // run, while the ledger keys them by conversation: the specialist's chat
    // runs share it.
    const callId = (id: string) => `${claim.runId}:${id}`;
    const specialistPolicy: ToolDispatchPort = {
      execute: async (name, args, id, action) => {
        const decision = await policy.decide({
          toolCall: { toolName: name, input: args, toolCallId: callId(id) },
        });
        if (typeof decision === 'object') {
          const code = /^([A-Z_]+):/.exec(decision.reason)?.[1] ?? 'POLICY_DENIED';
          blockedActions.push(`${name} (${code})`);
          return decision.reason;
        }
        if (decision === 'user-approval') {
          // Nobody is there to answer: the proposal is withdrawn, never left
          // pending where it would block the specialist's own chat.
          const prompt = policy.prompt({
            approvalId: callId(id),
            toolCallId: callId(id),
            toolName: name,
            args,
          });
          await policy.cancel(prompt.toolCallId);
          blockedActions.push(`${prompt.toolName} (APPROVAL_REQUIRED)`);
          return (
            `APPROVAL_REQUIRED: ${prompt.toolName} needs the user's approval, which a delegated ` +
            'task cannot ask for. Do not retry it; include this blocked action in your handoff summary.'
          );
        }
        const output = await policy.execute(name, args, callId(id), action);
        const parsed = JsonSchema.safeParse(args ?? null);
        if (parsed.success) recordToolArtifacts(name, parsed.data, output, files, deliverableIds);
        return output;
      },
      skillPermit: (id) => policy.skillPermit(callId(id)),
    };

    const preferences = userPreferences(specialist.user?.settings);
    const resolvedTools = this.tools.resolveFor(
      {
        userId: context.userId,
        language: preferences.language,
        policy: specialistPolicy,
        seat: this.seatControl?.portFor(specialist.id),
        botId: specialist.id,
        botKind: specialist.kind ?? 'STANDARD',
        runId: claim.runId,
        botModelId: specialist.modelId,
        codingModelId: specialist.codingModelId ?? specialist.user?.settings?.codingModelId ?? null,
        reasoningEffort: readReasoningEffort(specialist.reasoningEffort),
        botName: specialist.name,
        sandboxId: specialist.sandboxId,
        groupId: specialist.group?.id ?? null,
        attachmentHost,
        announceToolCallId,
        publisherBotId: specialist.id,
        defaultFiling,
        fileTracker,
        computerWasRequested: () => computer.wasRequested(),
        trigger: {
          id: context.trigger.id,
          chainId: position.chainId,
          hopCount: position.hopCount,
        },
        browser: () => browser.page(),
        session,
        // In the same order as a chat turn's, for the same reasons; the seat
        // released is this run's own, since the run holds the specialist's key.
        useIdentity: async (identityName: string) => {
          identitySelected = false;
          const granted = await this.identities.grant(context.userId, specialist.id, identityName);
          try {
            await this.seats.releaseSeatForBot(specialist.id);
          } finally {
            await browser.reset();
          }
          identitySelected = true;
          return granted;
        },
        ...(context.reportDelegatedUsage === undefined
          ? {}
          : { reportDelegatedUsage: context.reportDelegatedUsage }),
      },
      pluginTools.tools,
    );
    resolvedToolsHolder.current = resolvedTools;

    const filteredToolSet: ToolSet = {};
    for (const [toolName, definition] of Object.entries(resolvedTools.toolSet)) {
      if (EXCLUDED_DELEGATED_TOOLS.has(toolName)) continue;
      filteredToolSet[toolName] = definition;
    }

    const teammates = teammateRows.map((row) => ({
      id: row.id,
      name: row.name,
      role: row.role,
      onThisMachine: specialist.sandboxId !== null && row.sandboxId === specialist.sandboxId,
      groupId: row.groupId,
    }));
    const botGroup = specialist.group ?? null;
    const group =
      botGroup === null
        ? undefined
        : {
            name: botGroup.name,
            instructions: botGroup.instructions,
            folder: `${MACHINE_HOME}/groups/${botGroup.id}`,
            members: teammates
              .filter((mate) => mate.groupId === botGroup.id)
              .map(({ id, name, role, onThisMachine }) => ({ id, name, role, onThisMachine })),
          };

    const blocks = agentInstructionBlocks({
      identity: { name: specialist.name, role: specialist.role },
      mainAssistant: specialist.kind === 'MAIN',
      ...(specialist.kind === 'MAIN' && { edition: readEdition(process.env) }),
      ...(group !== undefined && { group }),
      ...(pluginTools.servers.length > 0 && { plugins: pluginTools.servers }),
      workspace: { home: `${MACHINE_HOME}/agents/${specialist.id}` },
      person: {
        ...(preferences.language !== null && { languageName: languageName(preferences.language) }),
        ...(preferences.timezone !== null && { timezone: preferences.timezone }),
      },
      botPrompt: `${specialist.systemPrompt}\n\n${DELEGATED_SPECIALIST_NOTE}`.trim(),
      ...(memory?.standing == null ? {} : { memory: memory.standing }),
    });

    try {
      const outcome = await this.executeTurn({
        userId: context.userId,
        botId: specialist.id,
        botName: specialist.name,
        chainId: position.chainId,
        parentRunId,
        resolved: resolvedModel,
        reasoningEffort: readReasoningEffort(specialist.reasoningEffort),
        systemPrefix: blocks.prefix,
        systemMemory: blocks.memory,
        triggeredMemory: memory?.triggered ?? null,
        userPrompt: buildDelegationBrief(context.botName, input),
        toolSet: filteredToolSet,
        maxSteps: input.maxSteps ?? DEFAULT_DELEGATE_MAX_STEPS,
        signal: options?.signal,
        logger: specialistLogger,
        telemetry: this.telemetry,
      });

      const capture = this.fileCapture;
      if (outcome.status === 'completed' && computer.wasRequested() && capture !== undefined) {
        try {
          const workspace = { botId: specialist.id, groupId: specialist.group?.id ?? null };
          const candidates = await captureCandidates(
            capture,
            outcome.summary,
            fileTracker,
            workspace,
            session,
            { includeWritten: true, signal: options?.signal },
          );
          const captured = await capture.captureImplicit({
            ...workspace,
            userId: context.userId,
            session,
            candidates,
            tracker: fileTracker,
            computerWasRequested: () => computer.wasRequested(),
            messageId: attachmentHost,
            toolCallId: announceToolCallId,
            signal: options?.signal,
            filing: {
              ...defaultFiling,
              triggerMessageId: context.trigger.id,
              publisherBotId: specialist.id,
            },
          });
          for (const file of captured) {
            if ('error' in file) continue;
            files.add(file.path);
            if (file.deliverableId !== null) deliverableIds.add(file.deliverableId);
          }
        } catch (error) {
          specialistLogger.warn('turn.deliverable_capture.failed', {
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      }
      // The specialist tracked its publishes on its own tracker; without this
      // the coordinator's end-of-turn capture would snapshot a shared file
      // the specialist already filed a second time, credited to itself.
      for (const path of fileTracker.attachedPaths) context.fileTracker?.recordAttached(path);
      context.reportDelegatedUsage?.(outcome.usage);

      const status: DelegateTaskHandoff['status'] =
        outcome.status === 'failed'
          ? 'failed'
          : blockedActions.length > 0 && outcome.summary === ''
            ? 'blocked'
            : outcome.status;

      return {
        status,
        botId: specialist.id,
        botName: specialist.name,
        summary: outcome.summary,
        deliverableIds: [...deliverableIds],
        files: [...files],
        ...(blockedActions.length > 0 ? { blockedActions } : {}),
        ...(outcome.error === undefined ? {} : { error: outcome.error }),
        usage: {
          inputTokens: outcome.usage.inputTokens,
          outputTokens: outcome.usage.outputTokens,
          steps: outcome.steps,
        },
      };
    } finally {
      try {
        await pluginTools.dispose?.().catch(() => undefined);
      } finally {
        try {
          await browser.dispose();
        } finally {
          await computer.dispose();
        }
      }
    }
  }

  private findSpecialist(userId: string, botId: string) {
    return this.prisma.bot.findFirst({
      where: { id: botId, userId },
      select: TURN_BOT_SELECT,
    });
  }
}
