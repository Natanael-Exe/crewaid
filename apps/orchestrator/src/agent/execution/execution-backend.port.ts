import type {
  BotStatus,
  Json,
  Locale,
  ModelErrorCode,
  ReasoningEffort,
  ToolApprovalAnswer,
  WebSource,
} from '@crewaid/shared';
import type { AgentInstructionsInput } from '../agent-instructions.js';
import type { ToolSet } from '../tool-contract.js';
import type { DelegatedUsageReport } from '../tool-registry.js';
import type { PendingToolApproval, ToolApprovalHook } from '../tool-approval.js';
import type { PolicyPrompt } from '../policy/runtime.js';
import type { TurnLimitStop } from '../turn-limits.js';
import type { TurnPlanStep } from '../plan-tool.js';
import type { StallDetail } from './stall-guard.js';

/** no provider client, credential, SDK transcript or caller history crosses this seam. */
export type ExecutionBackendCapabilities = {
  readonly streaming: boolean;
  readonly tools: boolean;
  readonly approvals: boolean;
  readonly background: boolean;
};
export type ExecutionModelRef = { readonly userId: string; readonly modelRef: string };
export type ExecutionResume =
  | {
      readonly interruptId: string;
      readonly status: 'resolved';
      readonly payload: ToolApprovalAnswer;
    }
  | { readonly interruptId: string; readonly status: 'cancelled'; readonly payload?: never };
export type ExecutionPolicy = {
  readonly decide: ToolApprovalHook;
  readonly prompt: (pending: PendingToolApproval) => PolicyPrompt;
  /** Rebuilds a resumed run's plans from the parent's durable proposals. */
  readonly restore: () => Promise<void>;
  /** Clears any per-step policy state cache when a new model step begins. */
  readonly invalidateCache?: () => void;
};

/** The trigger is already admitted once to this owned thread. History is loaded by the backend. */
export type ExecutionRequest = {
  readonly model: ExecutionModelRef;
  readonly botId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly triggerMessageId: string;
  /**
   * The inter-bot chain this run answers, as the start admitted it.
   * The run's transcript rows carry it — the reply is in the chain at the
   * same hop, because nothing was delivered by it — and a run of a thread
   * nobody chained answers `undefined`.
   */
  readonly chain?: { readonly chainId: string | null; readonly hopCount: number };
  readonly initiativeId?: string;
  readonly instructions: AgentInstructionsInput;
  readonly tools: ToolSet;
  /** Server-classified read tools; action acknowledgements do not prove a stall. */
  readonly observationTools?: readonly string[];
  /** Tools whose arguments must resolve high-sensitivity vault tokens as masked placeholders. */
  readonly secretMaskedTools?: readonly string[];
  readonly policy: ExecutionPolicy;
  readonly resume?: readonly ExecutionResume[];
  readonly parentRunId?: string;
  /**
   * why the previous run stopped, when a ceiling stopped it
   * and this run is carrying the work on.
   *
   * A system prompt rather than a stored message, because the operator did
   * not say it, and rather than a rewrite of the trigger's text,
   * because on a TanStack thread the trigger is a row the whole chain of runs
   * shares — the instruction belongs to this run, not to what was asked.
   */
  readonly continuation?: string;
  readonly isFinalContinuation?: true;
  /**
   * D-259: this run closes a request that stopped without a reply. Every tool
   * is refused from its first call, so the model can only write the summary.
   */
  readonly closing?: true;
  readonly maxSteps?: number;
  /** the account's language, which a failed run's sentence is worded in. */
  readonly language?: Locale | null;
  readonly maxTurnTokens?: number;
  readonly maxTurnMs?: number;
  /**
   * Memory this turn's message pulled in. Sent after the history on every
   * call of the run, never in the system prompt and never persisted, so a
   * different hit next turn changes nothing the provider has cached.
   */
  readonly turnContext?: string;
  /** The bot's reasoning effort override; null/absent uses the standard default. */
  readonly reasoningEffort?: ReasoningEffort | null;
  /**
   * Whether `reasoningEffort` came from the user's bot setting (`'user'`) or an
   * internal router such as the decision layer (`'internal'`).
   */
  readonly reasoningOverrideSource?: 'user' | 'internal';
  /**
   * When true, streams a fast non-reasoning opening sentence in the bot's voice
   * before running the main reasoning/tool loop so multi-step work feels immediate.
   */
  readonly respondFirst?: boolean;
  /** Raw user trigger text for fast pre-run opening acknowledgements. */
  readonly triggerContent?: string;
  /** Connects delegated sub-loop tools (e.g. `code_task`) to the parent run's token accounting. */
  readonly bindDelegatedUsage?: (reporter: (usage: DelegatedUsageReport) => void) => void;
  /** Reads the turn's live `update_plan` checklist for the ephemeral `promptCacheTail`. */
  readonly readPlan?: () => readonly TurnPlanStep[] | undefined;
  /** Reads deduplicated web sources consulted during this run for persistence on `AgentTurn`. */
  readonly readWebSources?: () => readonly WebSource[];
  /** Only tools present in this turn's authorized set can be discovered. */
  readonly lazyToolNames?: ReadonlySet<string>;
  /** Per-turn local date/time/zone notice appended in the ephemeral `promptCacheTail`. */
  readonly turnClock?: string | undefined;
  /** Monotonic pre-flight phase timings captured by the producer before backend execution. */
  readonly timings?: {
    readonly assemblyMs?: number | undefined;
    readonly queueWaitMs?: number | undefined;
  };
};
export type ExecutionUsage = {
  readonly modelId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly reportedCalls: number;
  readonly unreportedCalls: number;
};
export type ExecutionCheckpoint = {
  readonly stepIndex: number;
  readonly workingMs: number;
  readonly finishReason: string | null;
  /** Validated canonical bodies for this iteration, without provider-only projection. */
  readonly messages: readonly Json[];
  readonly usage: ExecutionUsage;
};
export type ExecutionOutcome = {
  readonly runId: string;
  readonly status: 'completed' | 'interrupted' | 'aborted' | 'failed';
  readonly workingMs: number;
  readonly finishReason: string | null;
  readonly usage: ExecutionUsage;
  readonly stoppedBy?: TurnLimitStop;
  /**
   * The progress watch stopped this turn's tool work: the model repeated one
   * fruitless call or one failing tool past the point of progress. The run
   * still closes `completed` — the model wrote its way out — but the service
   * must not carry it on the way a ceiling stop does, and the operator is
   * told what happened.
   */
  readonly stall?: StallDetail;
  readonly error?: { readonly code: ModelErrorCode; readonly message: string };
};
export type ExecutionPorts = {
  /** Server-owned cancel intent; a delivery reader's connection does not supply this signal. */
  readonly signal?: AbortSignal;
  /** Awaited native events. The writer must verify/fence this owned run. No legacy frame mapping. */
  readonly appendEvent: (event: Json) => Promise<void>;
  /** Awaited before another model call. A rejected checkpoint prevents continuation. */
  readonly checkpoint: (checkpoint: ExecutionCheckpoint) => Promise<void>;
  /** Park execution/action admission while preserving the approval-bound browser/profile. */
  readonly releaseForApproval: () => Promise<void>;
  readonly persistUsage: (usage: ExecutionUsage) => Promise<void>;
  readonly status: (status: BotStatus) => void | Promise<void>;
  /** The run's opening line is stored: the person can read it before the work ends. */
  readonly openingSaved?: (messageId: string) => void;
};
export type ExecutionBackend = {
  readonly id: string;
  readonly capabilities: ExecutionBackendCapabilities;
  readonly execute: (request: ExecutionRequest, ports: ExecutionPorts) => Promise<ExecutionOutcome>;
};
export const EXECUTION_BACKEND = Symbol('CANONICAL_EXECUTION_BACKEND');
