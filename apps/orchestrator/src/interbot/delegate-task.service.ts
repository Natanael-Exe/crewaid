import { Inject, Injectable, Optional } from '@nestjs/common';
import { JsonSchema, type Json } from '@crewaid/shared';
import { agentInstructionBlocks } from '../agent/agent-instructions.js';
import { AgentBrowserService } from '../agent/agent-browser.service.js';
import { readMemoryBudgetChars } from '../agent/agent-loop.config.js';
import { AgentSessionService } from '../agent/agent-session.service.js';
import {
  DEFAULT_DELEGATE_MAX_STEPS,
  runDelegatedTurn,
  type DelegatedTurnInput,
  type DelegatedTurnResult,
} from '../agent/execution/delegated-turn-runner.js';
import { assessPolicy } from '../agent/policy/policy.js';
import type { ToolDispatchPort } from '../agent/policy/runtime.js';
import { ToolPolicyStateService } from '../agent/policy/state.service.js';
import type { ToolSet } from '../agent/tool-contract.js';
import { ToolRegistry, type ToolContext } from '../agent/tool-registry.js';
import { TURN_BOT_SELECT } from '../agent/turn-assembly.js';
import { createTurnBrowser } from '../agent/turn-browser.js';
import { createTurnComputer } from '../agent/turn-computer.js';
import { buildMemoryBlock, type TurnMemory } from '../agent/turn-memory.js';
import { NO_PLUGIN_TOOLS, TurnPlugins, type BotPluginTools } from '../agent/turn-plugins.js';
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
import {
  effectiveTokenBudget,
  isWithinHopLimit,
  isWithinTokenBudget,
  nextHop,
} from './chain.js';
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

const DELEGATED_SPECIALIST_NOTE =
  'You are executing an isolated delegated task for a coordinator teammate. ' +
  'Complete the objective using your own expertise and allowed tools, and reply with a concise, ' +
  'factual handoff summary containing concrete results, created file paths, and any blocked actions. ' +
  'Do not address the end user directly or invent facts.';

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
    const deliverableMatch = /deliverable(?:Id)?["'\s:=]+([a-z0-9_-]{8,})/i.exec(output);
    if (deliverableMatch?.[1]) {
      deliverableIds.add(deliverableMatch[1]);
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
 */
@Injectable()
export class DelegateTaskService {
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
    @Optional() private readonly executeTurn: DelegatedTurnExecutor = runDelegatedTurn,
  ) {}

  async run(
    context: ToolContext,
    input: DelegateTaskInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<DelegateTaskResult> {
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
        return {
          ok: false,
          reason:
            `This workflow has spent its token budget (${spent.toLocaleString('en-US')} of ` +
            `${tokenBudget.toLocaleString('en-US')}), so ${resolvedPeer.peer.name} was not invoked.`,
        };
      }
    }

    const specialist = await this.prisma.bot.findFirst({
      where: { id: resolvedPeer.peer.id, userId: context.userId },
      select: TURN_BOT_SELECT,
    });
    if (specialist === null) {
      return {
        ok: false,
        reason: `${resolvedPeer.peer.name} is no longer on this team.`,
      };
    }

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
    const browser = createTurnBrowser({
      computer,
      connect: () => this.browsers.connect(specialist.id),
    });

    const files = new Set<string>();
    const deliverableIds = new Set<string>();
    const blockedActions: string[] = [];

    const resolvedToolsHolder: { current?: ReturnType<ToolRegistry['resolveFor']> } = {};
    const specialistPolicy: ToolDispatchPort = {
      execute: async (name, args, _id, action) => {
        const parsedArgs = JsonSchema.parse(args ?? null);
        const projection = resolvedToolsHolder.current?.projectCall(name, parsedArgs) ?? {
          name,
          args: parsedArgs,
          behavior: undefined,
        };
        const projectedArgs = JsonSchema.parse(projection.args ?? null);
        const state = await this.policyState.read(
          context.userId,
          specialist.id,
          {
            name: projection.name,
            args: projectedArgs,
            behavior: projection.behavior,
            ...(projection.validate === undefined ? {} : { validate: projection.validate }),
          },
          false,
        );
        const assessment = assessPolicy({
          name: projection.name,
          args: projectedArgs,
          behavior: projection.behavior,
          snapshot: state.snapshot,
          memory: [],
        });
        if (assessment.decision !== 'allow') {
          const code = assessment.decision === 'ask' ? 'APPROVAL_REQUIRED' : 'POLICY_DENIED';
          const desc = `${projection.name} (${code})`;
          blockedActions.push(desc);
          return (
            `${code}: ${projection.name} cannot run unattended inside a delegated task. ` +
            'Do not retry it; include this blocked action in your handoff summary.'
          );
        }
        const output = await action(parsedArgs);
        recordToolArtifacts(projection.name, parsedArgs, output, files, deliverableIds);
        return output;
      },
      skillPermit: () => () =>
        Promise.reject(new Error('APPROVAL_REQUIRED: skill execution requires operator confirmation.')),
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
        ...(context.runId === undefined ? {} : { runId: context.runId }),
        botModelId: specialist.modelId,
        codingModelId: specialist.codingModelId ?? specialist.user?.settings?.codingModelId ?? null,
        reasoningEffort: readReasoningEffort(specialist.reasoningEffort),
        botName: specialist.name,
        sandboxId: specialist.sandboxId,
        groupId: specialist.group?.id ?? null,
        attachmentHost: context.attachmentHost,
        trigger: {
          id: context.trigger.id,
          chainId: position.chainId,
          hopCount: position.hopCount,
        },
        browser: () => browser.page(),
        session: async () => {
          await computer.ensure();
          return this.sessions.restrictedFor(specialist.id);
        },
        useIdentity: async (identityName: string) => {
          const granted = await this.identities.grant(context.userId, specialist.id, identityName);
          try {
            await this.seats.releaseSeatForBot(specialist.id);
          } finally {
            await browser.reset();
          }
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
        ...(context.runId === undefined ? {} : { parentRunId: context.runId }),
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

      context.reportDelegatedUsage?.(outcome.usage);

      const status: DelegateTaskHandoff['status'] =
        outcome.status === 'failed'
          ? 'failed'
          : blockedActions.length > 0 && outcome.summary === ''
            ? 'blocked'
            : outcome.status;

      return {
        ok: true,
        handoff: {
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
}
