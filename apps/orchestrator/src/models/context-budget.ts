import { ModelSetupError } from './model-setup-error.js';

export class ContextBudgetError extends ModelSetupError {
  readonly code = 'CONTEXT_BUDGET_UNKNOWN' as const;

  constructor(readonly contextWindow: number) {
    super({ key: 'contextBudgetUnknown' });
    this.name = 'ContextBudgetError';
  }
}

export function estimateFixedOverhead(
  systemPrompts: readonly unknown[],
  tools: readonly { name: string; description?: string | undefined; inputSchema?: unknown }[],
): number {
  // The server's recursive output validators and executors never go to the provider.
  const schemas = tools.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  }));
  return Math.ceil(JSON.stringify([systemPrompts, schemas]).length / 4);
}

/** The share of a model's context window that triggers compaction. */
const COMPACTION_TRIGGER_SHARE = 0.45;

/**
 * Where compaction lands, as a share of where it fires. The gap is what the
 * cache lives on: the history grows from the target back to the trigger with
 * every byte before the newest message unchanged.
 */
const COMPACTION_TARGET_PERCENT = 58;

/**
 * When a run's history compacts, and how far down it goes.
 *
 * Fires at 45% of the window, leaving the rest for the prompt, tools and the
 * reply — a model also reads a shorter history better — capped at
 * `AGENT_CONTEXT_TRIM_TOKENS`.
 */
export function compactionBudget(
  contextWindow: number,
  trimTokens: number,
  fixedOverheadTokens = 0,
): { readonly maxTokens: number; readonly targetTokens: number } {
  if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0)
    throw new ContextBudgetError(contextWindow);
  // Reserve at least a quarter of the window for output and estimation error.
  const available = Math.floor(contextWindow * 0.75) - Math.max(0, Math.ceil(fixedOverheadTokens));
  const maxTokens = Math.min(
    trimTokens,
    Math.floor(contextWindow * COMPACTION_TRIGGER_SHARE),
    available,
  );
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 2)
    throw new ContextBudgetError(contextWindow);
  return { maxTokens, targetTokens: Math.floor((maxTokens * COMPACTION_TARGET_PERCENT) / 100) };
}
