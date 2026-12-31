import { Inject, Injectable, Optional } from '@nestjs/common';
import { isHiddenOperatorMessage, type ReasoningEffort } from '@crewaid/shared';
import { readEdition } from '../common/edition.config.js';
import { CredentialService } from '../credentials/credential.service.js';
import type { StructuredLogger } from '../logging/structured-logger.js';
import {
  askDecisionModel,
  type DecisionAnswer,
  type DecisionBooleanAnswer,
  type DecisionChoiceAnswer,
  type DecisionQuestion,
  type DecisionState,
} from '../models/decision-call.js';
import { HOSTED_DECISION_MODEL, type HostedDecisionModel } from '../models/hosted-decision.port.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PrivacyVault } from './execution/privacy-vault.js';

const DEFAULT_DECISION_TIMEOUT_MS = 2_000;
const MAX_HISTORY_MESSAGES = 4;
const MAX_HISTORY_MESSAGE_CHARS = 360;
const MAX_USER_MESSAGE_CHARS = 2_400;
const MAX_TEAMMATES = 12;

/** Confidence / probability thresholds governing how Jev answers steer a turn. */
export const DECISION_THRESHOLDS = {
  /** Minimum choice confidence before overriding reasoning effort. */
  reasoningConfidence: 0.45,
  /** Probability threshold for emitting a fast opening conversational bubble. */
  respondFirst: 0.7,
  /** Below this probability, skip triggered FTS memory search (e.g. "thanks", "ok"). */
  memorySearchSkip: 0.35,
  /** High-confidence `remember` triggers immediate async memory capture. */
  rememberImmediateCapture: 0.8,
  /** Medium-confidence `remember` / `update` emits a turn-tail hint. */
  memoryWriteHint: 0.5,
  /** `forget` is always a turn-tail hint so the main model verifies full context first. */
  memoryForgetHint: 0.55,
  /** High-confidence computer/browser need triggers background sandbox pre-warming. */
  prewarmComputer: 0.85,
  /** Delegation hint threshold when a specialist teammate wins over `self`. */
  delegationHint: 0.65,
  /** Tool focus hint threshold when a specific tool family is clearly indicated. */
  toolFocusHint: 0.6,
} as const;

export type DecisionReasoningChoice = 'off' | 'low' | 'medium' | 'high';
export type DecisionMemoryAction = 'none' | 'remember' | 'forget' | 'update';
export type DecisionToolFocus = 'none' | 'files_code' | 'browser' | 'search_plugins' | 'work_tasks';

export type ResolvedDecisionConfig = {
  readonly model: string;
  readonly apiKey: string;
};

export type DecisionTeammate = {
  readonly id: string;
  readonly name: string;
  readonly role: string;
};

export type TurnDecisionInput = {
  readonly userId: string;
  readonly bot: {
    readonly id: string;
    readonly name: string;
    readonly role: string;
    readonly sandboxId: string | null;
  };
  readonly threadId: string;
  readonly triggerMessageId: string;
  readonly triggerContent: string;
  readonly signal: AbortSignal;
  readonly logger: Pick<StructuredLogger, 'info' | 'warn'>;
};

export type TurnDecision = {
  /** Per-message reasoning effort override, or null to keep the bot's configured/default effort. */
  readonly reasoningEffort: ReasoningEffort | null;
  /** Whether to stream a fast non-reasoning opening sentence before heavy work. */
  readonly respondFirst: boolean;
  /** False when the message is trivial chatter that should skip triggered memory search. */
  readonly needsMemorySearch: boolean;
  /** High-confidence durable preference/fact detected — schedule immediate async capture. */
  readonly triggerImmediateCapture: boolean;
  /** High-confidence sandbox/browser work detected — pre-warm container in background. */
  readonly prewarmComputer: boolean;
  /** Cache-safe routing hints to append in the uncached turn tail (never the cached prefix). */
  readonly tailHints: readonly string[];
  /** Wall-clock milliseconds spent on the decision call. */
  readonly latencyMs: number;
};

export type RawDecisionAnswers = {
  readonly reasoning_effort: DecisionChoiceAnswer<DecisionReasoningChoice>;
  readonly respond_first: DecisionBooleanAnswer;
  readonly needs_memory_search: DecisionBooleanAnswer;
  readonly memory_action: DecisionChoiceAnswer<DecisionMemoryAction>;
  readonly tool_focus: DecisionChoiceAnswer<DecisionToolFocus>;
  readonly needs_computer?: DecisionBooleanAnswer;
  readonly needs_browser?: DecisionBooleanAnswer;
  readonly delegation?: DecisionChoiceAnswer<string>;
};

export type DecisionEvaluator = (input: {
  readonly config: ResolvedDecisionConfig;
  readonly state: DecisionState;
  readonly questions: Readonly<Record<string, DecisionQuestion>>;
  readonly timeoutMs: number;
  readonly abortSignal: AbortSignal;
}) => Promise<Readonly<Record<string, DecisionAnswer>>>;

export function readDecisionTimeoutMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_DECISION_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 100) {
    throw new Error(
      `AGENT_DECISION_TIMEOUT_MS must be a number >= 100, got ${JSON.stringify(raw)}`,
    );
  }
  return Math.round(parsed);
}

function truncate(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1)}…`;
}

function asChoice<TValue extends string>(
  answer: DecisionAnswer | undefined,
  allowed: readonly TValue[],
): DecisionChoiceAnswer<TValue> | undefined {
  if (answer?.type !== 'choice') return undefined;
  return allowed.includes(answer.value as TValue)
    ? (answer as DecisionChoiceAnswer<TValue>)
    : undefined;
}

function asAnyChoice(answer: DecisionAnswer | undefined): DecisionChoiceAnswer<string> | undefined {
  return answer?.type === 'choice' ? answer : undefined;
}

function asBoolean(answer: DecisionAnswer | undefined): DecisionBooleanAnswer | undefined {
  return answer?.type === 'boolean' ? answer : undefined;
}

const REASONING_CHOICES: readonly DecisionReasoningChoice[] = ['off', 'low', 'medium', 'high'];
const MEMORY_ACTIONS: readonly DecisionMemoryAction[] = ['none', 'remember', 'forget', 'update'];
const TOOL_FOCUSES: readonly DecisionToolFocus[] = [
  'none',
  'files_code',
  'browser',
  'search_plugins',
  'work_tasks',
];

/**
 * Translates Jev's calibrated answers into concrete execution directives.
 * Pure so thresholds and routing rules test deterministically without network I/O.
 */
export function interpretDecisionAnswers(
  answers: Readonly<Record<string, DecisionAnswer>>,
  context: {
    readonly teammates: readonly DecisionTeammate[];
    readonly hasSandbox: boolean;
    readonly latencyMs: number;
  },
): TurnDecision {
  const reasoningAnswer = asChoice(answers['reasoning_effort'], REASONING_CHOICES);
  const reasoningEffort: ReasoningEffort | null =
    reasoningAnswer !== undefined &&
    reasoningAnswer.confidence >= DECISION_THRESHOLDS.reasoningConfidence
      ? reasoningAnswer.value
      : null;

  // Wait time is independent of reasoning effort. Research can split the
  // vote between medium and high while still clearly needing an opening.
  const respondFirstAnswer = asBoolean(answers['respond_first']);
  const respondFirst =
    respondFirstAnswer !== undefined &&
    respondFirstAnswer.probability >= DECISION_THRESHOLDS.respondFirst;

  const memorySearchAnswer = asBoolean(answers['needs_memory_search']);
  const needsMemorySearch =
    memorySearchAnswer === undefined ||
    memorySearchAnswer.probability >= DECISION_THRESHOLDS.memorySearchSkip;

  const tailHints: string[] = [];
  let triggerImmediateCapture = false;

  const memAction = asChoice(answers['memory_action'], MEMORY_ACTIONS);
  if (
    memAction !== undefined &&
    memAction.value === 'remember' &&
    memAction.confidence >= DECISION_THRESHOLDS.rememberImmediateCapture
  ) {
    triggerImmediateCapture = true;
  } else if (
    memAction !== undefined &&
    (memAction.value === 'remember' || memAction.value === 'update') &&
    memAction.confidence >= DECISION_THRESHOLDS.memoryWriteHint
  ) {
    tailHints.push(
      'The user may have stated a durable preference, correction, or fact — if it will matter in future turns, save or update it with `remember`.',
    );
  } else if (
    memAction !== undefined &&
    memAction.value === 'forget' &&
    memAction.confidence >= DECISION_THRESHOLDS.memoryForgetHint
  ) {
    tailHints.push(
      'The user may be asking to forget or invalidate a stored memory — verify against conversation context and your memory before calling `forget`.',
    );
  }

  const computerAnswer = asBoolean(answers['needs_computer']);
  const browserAnswer = asBoolean(answers['needs_browser']);
  const prewarmComputer =
    context.hasSandbox &&
    ((computerAnswer?.probability ?? 0) >= DECISION_THRESHOLDS.prewarmComputer ||
      (browserAnswer?.probability ?? 0) >= DECISION_THRESHOLDS.prewarmComputer);

  const delegation = asAnyChoice(answers['delegation']);
  if (
    delegation !== undefined &&
    delegation.value !== 'self' &&
    delegation.confidence >= DECISION_THRESHOLDS.delegationHint
  ) {
    const match = context.teammates.find((mate) => mate.id === delegation.value);
    if (match !== undefined) {
      tailHints.push(
        `This request looks well suited for teammate ${match.name} (${match.role}) — consider delegating with \`delegate_task\` if specialist work helps.`,
      );
    }
  }

  const focus = asChoice(answers['tool_focus'], TOOL_FOCUSES);
  if (
    focus !== undefined &&
    focus.value !== 'none' &&
    focus.confidence >= DECISION_THRESHOLDS.toolFocusHint
  ) {
    const focusLabel: Record<Exclude<DecisionToolFocus, 'none'>, string> = {
      files_code: 'workspace files, shell, or coding tools',
      browser: 'browser navigation/reading tools',
      search_plugins: 'web search, memory search, or connected plugin tools',
      work_tasks: 'Work goals, tasks, or routine tools',
    };
    tailHints.push(`Likely relevant tool area: ${focusLabel[focus.value]}.`);
  }

  return {
    reasoningEffort,
    respondFirst,
    needsMemorySearch,
    triggerImmediateCapture,
    prewarmComputer,
    tailHints,
    latencyMs: context.latencyMs,
  };
}

/**
 * Whether a run opens with a line before its work. A continuation or retry is
 * mid-request, and a system wakeup has no person waiting on a reply: neither
 * gets an "on it".
 */
export function opensWithReply(
  decision: TurnDecision | null,
  trigger: { readonly triggerContent: string; readonly continuation?: string },
): boolean {
  return (
    decision?.respondFirst === true &&
    trigger.continuation === undefined &&
    !isHiddenOperatorMessage('USER', trigger.triggerContent)
  );
}

/** Formats turn-tail routing hints as a compact, uncached block for `promptCacheTail`. */
export function formatDecisionTailHints(hints: readonly string[]): string | undefined {
  if (hints.length === 0) return undefined;
  return `Routing notes for this turn:\n${hints.map((hint) => `- ${hint}`).join('\n')}`;
}

async function defaultEvaluate(input: {
  readonly config: ResolvedDecisionConfig;
  readonly state: DecisionState;
  readonly questions: Readonly<Record<string, DecisionQuestion>>;
  readonly timeoutMs: number;
  readonly abortSignal: AbortSignal;
}): Promise<Readonly<Record<string, DecisionAnswer>>> {
  return askDecisionModel({
    model: input.config.model,
    apiKey: input.config.apiKey,
    state: input.state,
    questions: input.questions,
    timeoutMs: input.timeoutMs,
    abortSignal: input.abortSignal,
  });
}

/**
 * Optional System One decision layer powered by OpenRouter's Decisions API
 * through `askDecisionModel` (`models/decision-call.ts`).
 *
 * Completely bypassed when unconfigured (no hosted `CREWAID_DECISION_MODEL` on
 * cloud, or no `UserSettings.decisionModel` + OpenRouter key on self-hosted).
 * Strictly fail-open: timeouts, refusals, or upstream errors return `null` so
 * chat turns always run uninterrupted.
 */
@Injectable()
export class TurnDecisionService {
  private readonly timeoutMs = readDecisionTimeoutMs(process.env['AGENT_DECISION_TIMEOUT_MS']);
  private evaluateFn: DecisionEvaluator = defaultEvaluate;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CredentialService) private readonly credentials: CredentialService,
    @Optional()
    @Inject(HOSTED_DECISION_MODEL)
    private readonly hostedDecision?: HostedDecisionModel,
  ) {}

  /** Test seam: replace the upstream decision transport without network I/O. */
  setEvaluatorForTests(evaluator: DecisionEvaluator | undefined): void {
    this.evaluateFn = evaluator ?? defaultEvaluate;
  }

  /**
   * Resolves the active decision model & OpenRouter API key for `userId`, or
   * `null` when the decision layer is disabled / unconfigured.
   */
  async resolveConfig(userId: string): Promise<ResolvedDecisionConfig | null> {
    if (this.hostedDecision !== undefined) {
      return { model: this.hostedDecision.model, apiKey: this.hostedDecision.apiKey };
    }
    if (readEdition(process.env) === 'cloud') return null;

    const settings = await this.prisma.userSettings.findFirst({
      where: { userId },
      select: { decisionModel: true },
    });
    const model = settings?.decisionModel?.trim() ?? '';
    if (model === '') return null;

    const dedicatedKey = await this.credentials.decisionCredentialFor(userId);
    if (dedicatedKey !== null) {
      return { model, apiKey: dedicatedKey };
    }

    const openRouterConn = await this.prisma.providerConnection.findFirst({
      where: { userId, kind: 'OPENROUTER', state: 'ACTIVE', credentialSetAt: { not: null } },
      select: { id: true },
    });
    if (openRouterConn === null) return null;

    const connKey = await this.credentials.credentialFor(userId, openRouterConn.id);
    if (connKey === null) return null;

    return { model, apiKey: connKey };
  }

  /**
   * Evaluates one incoming turn in a single parallel System One pass.
   * Returns `null` when bypassed or when the upstream call fails/times out.
   */
  async evaluate(input: TurnDecisionInput): Promise<TurnDecision | null> {
    const trimmedMessage = input.triggerContent.trim();
    if (trimmedMessage === '' || input.signal.aborted) return null;

    let config: ResolvedDecisionConfig | null;
    try {
      config = await this.resolveConfig(input.userId);
    } catch (error: unknown) {
      input.logger.warn('turn.decision.config_unavailable', {
        detail: error instanceof Error ? error.message : 'unknown',
      });
      return null;
    }
    if (config === null) return null;

    const started = performance.now();
    try {
      const [recentRows, teammateRows] = await Promise.all([
        this.prisma.message.findMany({
          where: {
            conversationId: input.threadId,
            conversation: { bot: { userId: input.userId } },
            // Tool-call rows are empty and would fill the window after any
            // working turn; the `/new` divider marks where to stop reading.
            OR: [{ author: { in: ['USER', 'BOT'] }, content: { not: '' } }, { startsTopic: true }],
          },
          orderBy: { sequence: 'desc' },
          take: MAX_HISTORY_MESSAGES + 1,
          select: { id: true, author: true, content: true, startsTopic: true },
        }),
        this.prisma.bot.findMany({
          where: { userId: input.userId, id: { not: input.bot.id } },
          select: { id: true, name: true, role: true },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
          take: MAX_TEAMMATES,
        }),
      ]);

      // Decisions go to a provider too, so they see vault tokens like every
      // other model call. Redaction runs before truncation: a value cut in half
      // would no longer be recognised.
      const vault = process.env['AGENT_PRIVACY_VAULT'] === 'false' ? undefined : new PrivacyVault();
      const redact = (text: string): string => vault?.redactText(text) ?? text;
      const botName = redact(input.bot.name);
      const botRole = redact(input.bot.role);
      const teammates = teammateRows.map((mate) => ({
        id: mate.id,
        name: redact(mate.name),
        role: redact(mate.role),
      }));

      const topicStart = recentRows.findIndex((row) => row.startsTopic);
      const topicRows = topicStart === -1 ? recentRows : recentRows.slice(0, topicStart);
      const recentHistory = topicRows
        .filter(
          (row) =>
            row.id !== input.triggerMessageId &&
            row.content.trim() !== '' &&
            !(row.author === 'USER' && isHiddenOperatorMessage('USER', row.content)),
        )
        .slice(0, MAX_HISTORY_MESSAGES)
        .reverse()
        .map((row) => ({
          role: row.author === 'USER' ? 'user' : 'assistant',
          text: truncate(redact(row.content), MAX_HISTORY_MESSAGE_CHARS),
        }));

      const hasSandbox = input.bot.sandboxId !== null;
      const state: DecisionState = {
        bot: {
          name: botName,
          role: truncate(botRole, 240),
          hasComputerSandbox: hasSandbox,
        },
        ...(teammates.length > 0
          ? {
              teammates: teammates.map((mate) => ({
                id: mate.id,
                name: mate.name,
                role: truncate(mate.role, 160),
              })),
            }
          : {}),
        ...(recentHistory.length > 0 ? { recentHistory } : {}),
        userMessage: truncate(redact(trimmedMessage), MAX_USER_MESSAGE_CHARS),
      };

      const questions: Record<string, DecisionQuestion> = {
        reasoning_effort: {
          kind: 'choice',
          instructions:
            'How much model reasoning effort does the latest userMessage need to answer accurately?',
          options: {
            off: 'Simple greetings, acknowledgements ("ok", "thanks"), trivial phrasing, or direct one-line answers.',
            low: 'Straightforward questions, quick lookups, simple edits, or routine single-step actions.',
            medium: 'Multi-step tasks, moderate analysis, writing/research, or tool orchestration.',
            high: 'Complex debugging, architecture/design, deep research, multi-file refactors, or tricky constraints.',
          },
        },
        respond_first: {
          kind: 'boolean',
          instructions:
            'Will fulfilling userMessage likely take noticeable time (multi-step tool use, browsing, coding, research, or delegating to teammates) such that sending a quick 1-sentence opening acknowledgement first makes the assistant feel responsive?',
          criteria: {
            true: 'Task requires running tools, inspecting files/web/computer, delegating, or multi-step work.',
            false: 'Quick direct reply, greeting, simple question, or brief clarification.',
          },
        },
        needs_memory_search: {
          kind: 'boolean',
          instructions:
            'Could past stored memories, preferences, conventions, or prior facts be relevant to answering userMessage?',
          criteria: {
            true: 'References prior work, preferences, people, projects, or asks a substantive task/question.',
            false:
              'Pure phatic reply, greeting, thanks, or simple confirmation ("ok", "yes", "sounds good").',
          },
        },
        memory_action: {
          kind: 'choice',
          instructions:
            'Does userMessage explicitly state a durable user preference/fact to remember, update an existing fact, or ask to forget/invalidate something previously remembered?',
          options: {
            none: 'No durable preference, fact storage, correction, or forget instruction.',
            remember:
              'Explicitly states a new durable preference, convention, personal fact, or rule to remember.',
            update: 'Corrects or updates a previously established preference, convention, or fact.',
            forget:
              'Asks to forget, stop doing, delete, or invalidate a previously stored memory or preference.',
          },
        },
        tool_focus: {
          kind: 'choice',
          instructions: 'Which high-level tool area is most likely needed for userMessage, if any?',
          options: {
            none: 'No external tools needed; conversational answer only.',
            files_code: 'Reading/editing files, running shell commands, or coding tasks.',
            browser:
              'Opening web pages, clicking/interacting in a live browser, or reading rendered sites.',
            search_plugins: 'Web search, memory lookup, or external MCP/integration plugins.',
            work_tasks: 'Managing Work goals, tasks, deliverables, or scheduled routines.',
          },
        },
      };

      if (hasSandbox) {
        questions['needs_computer'] = {
          kind: 'boolean',
          instructions:
            'Will fulfilling userMessage definitely require using the bot computer sandbox (files, terminal, code execution, or desktop)?',
        };
        questions['needs_browser'] = {
          kind: 'boolean',
          instructions:
            'Will fulfilling userMessage definitely require opening or interacting with a browser in the sandbox?',
        };
      }

      if (teammates.length > 0) {
        const delegationOptions: Record<string, string> = {
          self: `Handle directly as ${botName} (${truncate(botRole, 120)}).`,
        };
        for (const mate of teammates) {
          delegationOptions[mate.id] = `Delegate to ${mate.name}: ${truncate(mate.role, 140)}`;
        }
        questions['delegation'] = {
          kind: 'choice',
          instructions:
            'Should this bot handle userMessage directly, or is a specialist teammate clearly better suited?',
          options: delegationOptions,
        };
      }

      const answers = await this.evaluateFn({
        config,
        state,
        questions,
        timeoutMs: this.timeoutMs,
        abortSignal: input.signal,
      });

      const latencyMs = Math.max(0, Math.round(performance.now() - started));
      return interpretDecisionAnswers(answers, {
        teammates: teammateRows,
        hasSandbox,
        latencyMs,
      });
    } catch (error: unknown) {
      if (!input.signal.aborted) {
        input.logger.warn('turn.decision.failed', {
          model: config.model,
          latencyMs: Math.max(0, Math.round(performance.now() - started)),
          detail: error instanceof Error ? error.message : 'unknown',
        });
      }
      return null;
    }
  }
}
