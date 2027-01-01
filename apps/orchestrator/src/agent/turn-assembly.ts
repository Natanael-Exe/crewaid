import type { Bot } from '@prisma/client';
import { mergeWebSources, type Locale, type WebSource } from '@crewaid/shared';
import { readReasoningEffort } from '../models/reasoning-policy.js';
import { readEdition } from '../common/edition.config.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { StructuredLogger } from '../logging/structured-logger.js';
import type { WebSearchService } from '../web-search/web-search.service.js';
import type { AgentBrowserService } from './agent-browser.service.js';
import type { AgentSessionService } from './agent-session.service.js';
import type { IdentityService } from '../sandbox/identity.service.js';
import type { SeatService } from '../sandbox/seat.service.js';
import type { SandboxReadinessService } from '../sandbox/sandbox-readiness.service.js';
import type { SeatControlService } from '../screen/seat-control.service.js';
import type { ToolPolicyStateService } from './policy/state.service.js';
import type { ToolApprovalHub } from './policy/approval-hub.js';
import { createDispatchLedger } from './policy/dispatch-ledger.js';
import { createPolicyProposalStore } from './policy/proposal-store.js';
import {
  createPolicyRuntime,
  type PolicyRuntime,
  type ToolDispatchPort,
} from './policy/runtime.js';
import {
  SEAT_BUILTIN,
  type DelegatedUsageReport,
  type ResolvedTools,
  type ToolContext,
  type ToolRegistry,
} from './tool-registry.js';
import { createRecallTool, RECALL_TOOL_NAME } from './tool-output-recall.js';
import { SEAT_TOOL_KINDS } from './seat-admission.js';
import { createTurnFileTracker, type TurnFileTracker } from './turn-file-tracker.js';
import { createTurnComputer, type TurnComputer } from './turn-computer.js';
import { createTurnBrowser, type TurnBrowser } from './turn-browser.js';
import {
  NO_CONNECTOR_TOOLS,
  type TurnConnectors,
  type TurnConnectorTools,
} from './turn-connectors.js';
import { NO_PLUGIN_TOOLS, type BotPluginTools, type TurnPlugins } from './turn-plugins.js';
import { MACHINE_HOME } from './workspace-paths.js';
import type { TurnPlanStep } from './plan-tool.js';
import type { AgentInstructionsInput } from './agent-instructions.js';
import { webSearchTools } from './web-search-tools.js';
import { voiceTools, type VoiceNoteSender } from './voice-tools.js';
import {
  languageName,
  USER_PREFERENCES_SELECT,
  userPreferences,
  type UserPreferencesRow,
} from '../providers/user-preferences.js';

// Keep high-frequency tools available on the first call, even with deferral enabled.
export const EAGER_CORE_TOOLS: ReadonlySet<string> = new Set([
  'task_list',
  'task_read',
  'update_plan',
  'ask_user',
  'delegate_task',
  'send_message',
  'memory_search',
  RECALL_TOOL_NAME,
  'remember',
  'web_search',
  'web_fetch',
  'browser_navigate',
  'browser_read',
  'browser_click',
  'fs_read',
  'fs_grep',
  'attach_file',
  'send_voice_note',
  'copy_file_to_computer',
  'list_skills',
]);

/** The row a run reads before assembling anything. Selected once, reused whole. */
export const TURN_BOT_SELECT = {
  id: true,
  kind: true,
  name: true,
  role: true,
  modelId: true,
  codingModelId: true,
  reasoningEffort: true,
  systemPrompt: true,
  autoReviewRules: true,
  approvalMode: true,
  sandboxId: true,
  group: { select: { id: true, name: true, instructions: true } },
  conversation: { select: { id: true } },
  // The person's language, zone, and optional account coding model ride on
  // the bot's own read, so the turn learns them without a query of its own.
  user: {
    select: {
      settings: { select: { ...USER_PREFERENCES_SELECT, codingModelId: true } },
    },
  },
} as const;

export type TurnBot = Pick<
  Bot,
  'id' | 'name' | 'role' | 'modelId' | 'systemPrompt' | 'autoReviewRules' | 'approvalMode'
> & {
  readonly kind?: string;
  readonly codingModelId?: string | null;
  readonly reasoningEffort?: string | null;
  readonly sandboxId: string | null;
  readonly group: { id: string; name: string; instructions: string } | null;
  readonly user?: {
    readonly settings: (UserPreferencesRow & { readonly codingModelId?: string | null }) | null;
  };
};

export type TurnAssemblyServices = {
  readonly prisma: PrismaService;
  readonly tools: ToolRegistry;
  readonly plugins: TurnPlugins;
  readonly connectors?: TurnConnectors | undefined;
  readonly webSearch?: WebSearchService | undefined;
  readonly voiceNotes?: VoiceNoteSender | undefined;
  readonly computers: SandboxReadinessService;
  readonly browsers: AgentBrowserService;
  readonly sessions: AgentSessionService;
  readonly identities: IdentityService;
  readonly seats: SeatService;
  readonly policyState: ToolPolicyStateService;
  readonly approvalHub: ToolApprovalHub;
  readonly seatControl?: SeatControlService | undefined;
};

export type TurnAssemblyInput = {
  readonly fileTracker?: TurnFileTracker | undefined;
  readonly userId: string;
  readonly bot: TurnBot;
  readonly threadId: string;
  /** The run the policy proposals belong to: its AgentTurn row. */
  readonly runId: string;
  readonly trigger: {
    readonly id: string;
    readonly chainId: string | null;
    readonly hopCount: number;
  };
  /** Resolves the canonical tool-result message ID an attachment claims. */
  readonly attachmentHost: (toolCallId: string) => Promise<string>;
  /** Already selected and budgeted by the caller; absent when the read failed. */
  readonly memory?: string | undefined;
  readonly logger: StructuredLogger;
  readonly signal: AbortSignal;
  /** The run's lease, when it has one: it fences the dispatch ledger. */
  readonly lease?: { readonly workerId: string; readonly epoch: number };
  /** A pending call must survive a restart even if its discovery result was compacted. */
  readonly resumeToolNames?: ReadonlySet<string>;
  /** Defer non-core built-ins on ordinary turns. */
  readonly deferTools?: boolean | undefined;
};

export type AssembledTurn = {
  readonly instructions: AgentInstructionsInput;
  /** The account's language, for the words the server writes for the person. */
  readonly language: Locale | null;
  readonly resolvedTools: ResolvedTools;
  readonly lazyToolNames: ReadonlySet<string>;
  readonly policy: PolicyRuntime;
  readonly computer: TurnComputer;
  readonly fileTracker: TurnFileTracker;
  readonly bindDelegatedUsage: (reporter: (usage: DelegatedUsageReport) => void) => void;
  readonly readPlan: () => readonly TurnPlanStep[] | undefined;
  readonly readWebSources: () => readonly WebSource[];
  readonly browser: TurnBrowser;
  readonly pluginTools: BotPluginTools;
  /** Tools withheld from this turn, for the log: a name this build cannot use, a spent budget. */
  readonly withheld: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
  /** Releases the browser and the computer, in that order. Safe to call once per assembly. */
  readonly dispose: () => Promise<void>;
};

/**
 * One turn, assembled in one place.
 *
 * What a bot is told and what it may do must have one answer, whichever
 * trigger started the run. So the roster, the group block, the plugin tools,
 * the registry resolution, the policy runtime and the lazy computer and
 * browser live here, and the backend keeps only what is genuinely its own —
 * its lease, durable log and library persistence.
 *
 * Assembling starts nothing. Every handle below defers its work to the first
 * tool call that needs it, which is what lets a text-only turn resolve four
 * browser tools and still wake no desktop.
 */
export async function assembleTurn(
  services: TurnAssemblyServices,
  input: TurnAssemblyInput,
): Promise<AssembledTurn> {
  // Bound to a local named `prisma` deliberately: R7's allowlist test keys
  // call sites on a receiver spelled `prisma` or `tx`, so a query reached
  // through a deps object (`services.prisma.bot.…`) would be invisible to the
  // audit that is supposed to prove every call is scoped.
  const { userId, bot, logger } = input;
  const prisma = services.prisma;
  // Run independent pre-flight reads concurrently (teammates, plugins, connectors, web search)
  // so turn startup pays the max latency instead of their sum (D-247).
  const [teammateRows, pluginTools, connectorTools, hasWebSearch, hasVoiceNote] = await Promise.all([
    prisma.bot.findMany({
      where: { userId, id: { not: bot.id } },
      select: { id: true, name: true, role: true, sandboxId: true, groupId: true },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    }),
    // M6-BE-07, non-fatal for the reason §6/M6 states first: one broken plugin
    // must never fail a turn, and a database this cannot reach is a worse
    // version of the same event. Spread over the empty value so a source that
    // answers with fewer fields than this build reads cannot take the turn down.
    services.plugins
      .toolsForBot(userId, bot.id)
      .then((loaded): BotPluginTools => ({ ...NO_PLUGIN_TOOLS, ...loaded }))
      .catch((error: unknown): BotPluginTools => {
        logger.warn('turn.plugins.unavailable', {
          detail: error instanceof Error ? error.message : 'unknown',
        });
        return NO_PLUGIN_TOOLS;
      }),
    services.connectors === undefined
      ? Promise.resolve<TurnConnectorTools>(NO_CONNECTOR_TOOLS)
      : services.connectors
          .toolsForTurn(userId, bot.id, bot.name)
          .then((loaded): TurnConnectorTools => ({ ...NO_CONNECTOR_TOOLS, ...loaded }))
          .catch((error: unknown): TurnConnectorTools => {
            logger.warn('turn.connectors.unavailable', {
              detail: error instanceof Error ? error.message : 'unknown',
            });
            return NO_CONNECTOR_TOOLS;
          }),
    services.webSearch === undefined
      ? Promise.resolve(false)
      : services.webSearch.isAvailable(userId).catch((error: unknown): boolean => {
          logger.warn('turn.web_search.unavailable', {
            detail: error instanceof Error ? error.message : 'unknown',
          });
          return false;
        }),
    services.voiceNotes === undefined
      ? Promise.resolve(false)
      : services.voiceNotes.configured(userId).catch((error: unknown): boolean => {
          logger.warn('turn.voice.unavailable', {
            detail: error instanceof Error ? error.message : 'unknown',
          });
          return false;
        }),
  ]);
  const teammates = teammateRows.map((row) => ({
    id: row.id,
    name: row.name,
    role: row.role,
    onThisMachine: bot.sandboxId !== null && row.sandboxId === bot.sandboxId,
    groupId: row.groupId,
  }));
  const botGroup = bot.group ?? null;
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

  // Created here and disposed by `dispose`, so completion,
  // cancellation, a refusal and a failure all release the same way.
  const fileTracker = input.fileTracker ?? createTurnFileTracker();
  const computer = createTurnComputer({
    readiness: services.computers,
    userId,
    botId: bot.id,
    logger,
  });
  const browser = createTurnBrowser({
    computer,
    connect: () => services.browsers.connect(bot.id),
  });

  const scope = { userId, botId: bot.id, conversationId: input.threadId, runId: input.runId };
  const dispatch: ToolDispatchPort = {
    execute: (...args) => policy.execute(...args),
    skillPermit: (id) => policy.skillPermit(id),
  };
  let identitySelected = false;
  let delegatedUsageReporter: ((usage: DelegatedUsageReport) => void) | undefined;
  let activePlan: readonly TurnPlanStep[] | undefined;
  let webSources: WebSource[] = [];
  const recordWebSources = (incoming: readonly WebSource[]): void => {
    webSources = mergeWebSources(webSources, incoming);
  };
  const preferences = userPreferences(bot.user?.settings);
  const toolContext: ToolContext = {
    userId,
    language: preferences.language,
    reportDelegatedUsage: (usage) => delegatedUsageReporter?.(usage),
    reportWebSources: recordWebSources,
    updatePlan: (steps) => {
      activePlan = steps;
    },
    policy: dispatch,
    seat: services.seatControl?.portFor(bot.id),
    botId: bot.id,
    botKind: bot.kind ?? 'STANDARD',
    runId: input.runId,
    botModelId: bot.modelId,
    codingModelId: bot.codingModelId ?? bot.user?.settings?.codingModelId ?? null,
    reasoningEffort: readReasoningEffort(bot.reasoningEffort),
    botName: bot.name,
    sandboxId: bot.sandboxId,
    groupId: botGroup?.id ?? null,
    attachmentHost: input.attachmentHost,
    fileTracker,
    computerWasRequested: () => computer.wasRequested(),
    trigger: input.trigger,
    browser: () => browser.page(),
    // Lazy, and it WAKES the computer first: `attachSession` reattaches
    // without starting anything, so a session taken straight from it would
    // exec against a container that is not running. `ensure` is memoised,
    // so this costs nothing after the first call.
    session: async () => {
      await computer.ensure();
      return services.sessions.restrictedFor(bot.id);
    },
    // M5-BE-27. The order is the whole thing: the grant is written first, so
    // a crash between the steps leaves a bot that will open on the identity
    // next time rather than one that lost its window for nothing; the seat
    // goes second, because a seat's profile is fixed at creation and the
    // machine refuses to hand back a window on the wrong one; the turn's
    // page goes last, because it is attached to the target the release just
    // closed and every later browser_* call would act on it.
    useIdentity: async (name: string) => {
      identitySelected = false;
      const granted = await services.identities.grant(userId, bot.id, name);
      try {
        await services.seats.releaseSeatForBot(bot.id);
      } finally {
        // Even a failed closer cannot keep a memoized client authorized for
        // the profile selection that was just superseded.
        await browser.reset();
      }
      identitySelected = true;
      return granted;
    },
  };
  const resolvedTools: ResolvedTools = services.tools.resolveFor(toolContext, [
    createRecallTool({ ...scope, prisma, logger, tools: () => resolvedTools.toolSet }),
    ...(hasWebSearch && services.webSearch !== undefined
      ? webSearchTools({ webSearch: services.webSearch, recordWebSources })
      : []),
    ...(hasVoiceNote && services.voiceNotes !== undefined
      ? voiceTools({ voiceNotes: services.voiceNotes })
      : []),
    ...pluginTools.tools,
    ...connectorTools.tools,
  ]);
  // The resumed batch executes before another model call. Its authorized
  // definitions must be available even if history no longer contains search.
  const lazyToolNames = new Set(
    Object.keys(resolvedTools.toolSet).filter(
      (name) =>
        !input.resumeToolNames?.has(name) &&
        (pluginTools.lazyNames.has(name) ||
          (input.deferTools === true && !EAGER_CORE_TOOLS.has(name))),
    ),
  );
  const policy = createPolicyRuntime({
    stepCache: true,
    project: (name, args) => resolvedTools.projectCall(name, args),
    onProposal: (id) => services.approvalHub.register(scope, id, policy.answer, policy.cancel),
    store: createPolicyProposalStore(prisma, scope),
    dispatches: createDispatchLedger(
      prisma,
      { userId, conversationId: input.threadId, runId: input.runId },
      input.lease,
    ),
    read: async (call, prepare) => {
      if (prepare && call.behavior?.effect === 'seat') await computer.ensure();
      return services.policyState.read(userId, bot.id, call, prepare);
    },
    preflight: async (name) => {
      const kind = name === 'run_skill' ? 'targeted' : SEAT_TOOL_KINDS[name];
      if (kind === undefined || kind === 'observation') return null;
      const admitted = await services.seatControl?.portFor(bot.id).admit(kind, input.signal);
      if (admitted === undefined) return null;
      if (!admitted.ok) return `${admitted.refusal.code}: ${admitted.refusal.message}`;
      admitted.release();
      return null;
    },
    afterIdentity: async () => {
      if (!identitySelected) return null;
      await computer.ensure();
      await browser.page();
      return services.policyState.read(
        userId,
        bot.id,
        { name: 'browser_click', args: {}, behavior: SEAT_BUILTIN },
        false,
      );
    },
  });

  let released = false;
  return {
    language: preferences.language,
    instructions: {
      identity: { name: bot.name, role: bot.role },
      mainAssistant: bot.kind === 'MAIN',
      ...(bot.kind === 'MAIN' && { edition: readEdition(process.env) }),
      // A solo bot gets no team block: a roster about nobody would be a
      // promise of people who are not there.
      ...(teammates.length > 0 && {
        team: teammates.map(({ id, name, role, onThisMachine }) => ({
          id,
          name,
          role,
          onThisMachine,
        })),
      }),
      ...(group !== undefined && { group }),
      // The plugins this turn RESOLVED, not the ones enabled. A bot
      // told it has a server it cannot reach is told something false.
      ...(pluginTools.servers.length > 0 && {
        plugins: pluginTools.servers,
      }),
      ...(hasWebSearch && { hasWebSearch: true }),
      ...(hasVoiceNote && { hasVoiceNote: true }),
      ...(connectorTools.hasConnectors && { hasLocalConnectors: true }),
      workspace: { home: `${MACHINE_HOME}/agents/${bot.id}` },
      person: {
        ...(preferences.language !== null && { languageName: languageName(preferences.language) }),
        ...(preferences.timezone !== null && { timezone: preferences.timezone }),
      },
      botPrompt: bot.systemPrompt,
      ...(input.memory !== undefined && { memory: input.memory }),
    },
    resolvedTools,
    lazyToolNames,
    policy,
    computer,
    fileTracker,
    bindDelegatedUsage: (reporter) => {
      delegatedUsageReporter = reporter;
    },
    readPlan: () => activePlan,
    readWebSources: () => webSources,
    browser,
    pluginTools,
    withheld: [...pluginTools.refusals, ...resolvedTools.refusals],
    dispose: async () => {
      if (released) return;
      released = true;
      // Close pooled MCP connections and the browser before tearing down the computer.
      try {
        await pluginTools.dispose?.().catch(() => undefined);
      } finally {
        try {
          await browser.dispose();
        } finally {
          await computer.dispose();
        }
      }
    },
  };
}
