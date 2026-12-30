import {
  ProviderKindSchema,
  ReasoningEffortSchema,
  type ProviderKind,
  type ReasoningEffort,
} from '@crewaid/shared';

import type { ResolvedTextModel } from '../../src/models/model-resolution.service.js';
import { buildTextAdapter, type BuiltTextAdapter } from '../../src/models/tanstack/text-adapter.js';
import type { AiTelemetryEvent, AiTelemetrySink } from '../../src/telemetry/ai-telemetry.js';
import { aggregateUsage, type UsageSample, type UsageSummary } from './report.js';

/**
 * Shared environment gate and model resolution for live eval runs.
 *
 * Every live eval runner is strictly opt-in behind `CREWAID_EVAL_LIVE=1` so
 * CI, local scripts, and routine test runs never spend tokens or fail for
 * missing provider keys.
 */

export const LIVE_EVAL_ENV_VAR = 'CREWAID_EVAL_LIVE';

export function isLiveEvalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[LIVE_EVAL_ENV_VAR] === '1';
}

export function skipLiveBanner(suite: string, commandHint: string): string {
  return [
    `[eval:${suite}] Skipped live run because ${LIVE_EVAL_ENV_VAR} is not set to "1".`,
    `To run against real models:`,
    `  ${LIVE_EVAL_ENV_VAR}=1 EVAL_MODELS=anthropic:claude-haiku-4-5 EVAL_API_KEY_ANTHROPIC=... ${commandHint}`,
  ].join('\n');
}

export interface EvalModelSpec {
  readonly key: string;
  readonly kind: BuiltTextAdapter['kind'];
  readonly upstreamModelId: string;
  readonly adapter: BuiltTextAdapter['adapter'];
  readonly reasoningEffort?: ReasoningEffort | undefined;
}

function parseReasoningEffort(raw: string | undefined): ReasoningEffort | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = ReasoningEffortSchema.safeParse(raw.trim().toLowerCase());
  if (!parsed.success) {
    throw new Error(
      `Invalid EVAL_REASONING_EFFORT="${raw}". Expected one of: ${ReasoningEffortSchema.options.join(', ')}`,
    );
  }
  return parsed.data;
}

function parseModelKey(
  key: string,
  env: NodeJS.ProcessEnv,
  reasoningEffort: ReasoningEffort | undefined,
): EvalModelSpec {
  const separator = key.indexOf(':');
  const rawKind = separator > 0 ? key.slice(0, separator).trim() : '';
  const upstreamModelId = separator > 0 ? key.slice(separator + 1).trim() : '';
  const kind = ProviderKindSchema.safeParse(rawKind);
  if (separator < 1 || upstreamModelId === '' || !kind.success || kind.data === 'custom') {
    throw new Error(
      `"${key}" is not provider:model with provider anthropic, openai, or openrouter`,
    );
  }

  const upperKind = kind.data.toUpperCase();
  const apiKey = env[`EVAL_API_KEY_${upperKind}`]?.trim();
  if (apiKey === undefined || apiKey === '') {
    throw new Error(`EVAL_API_KEY_${upperKind} is required for model "${key}"`);
  }
  const baseURL = env[`EVAL_BASE_URL_${upperKind}`]?.trim();

  const built = buildTextAdapter(
    {
      kind: kind.data satisfies ProviderKind,
      apiKey,
      endpoint: null,
      upstreamModelId,
    },
    baseURL !== undefined && baseURL !== '' ? { baseURL } : {},
  );

  return {
    key,
    kind: built.kind,
    upstreamModelId,
    adapter: built.adapter,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  };
}

/**
 * Parses `EVAL_MODELS` (comma-separated `provider:model` entries),
 * `EVAL_API_KEY_<KIND>`, and optional `EVAL_REASONING_EFFORT`.
 */
export function parseEvalModels(env: NodeJS.ProcessEnv = process.env): EvalModelSpec[] {
  const raw = env['EVAL_MODELS'] ?? '';
  const keys = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  if (keys.length === 0) {
    throw new Error(
      'EVAL_MODELS is empty. Set e.g. EVAL_MODELS=anthropic:claude-haiku-4-5,openai:gpt-5-mini',
    );
  }
  const reasoningEffort = parseReasoningEffort(env['EVAL_REASONING_EFFORT']);
  return keys.map((key) => parseModelKey(key, env, reasoningEffort));
}

/**
 * Projects an `EvalModelSpec` into the `ResolvedTextModel` contract accepted by
 * real utility-model services (`dreamModelJudge`, `deltaModelExtractor`,
 * `reflectModelJudge`, `ProactiveGateService`).
 */
export function asResolvedTextModel(spec: EvalModelSpec): ResolvedTextModel {
  return {
    modelId: spec.key,
    connectionId: `eval-${spec.kind}`,
    connectionName: `Eval (${spec.kind})`,
    label: spec.upstreamModelId,
    contextWindow: 200_000,
    included: false,
    adapter: spec.adapter,
    kind: spec.kind,
    upstreamModelId: spec.upstreamModelId,
    capabilities: { tools: true, vision: true, reasoning: true },
    ...(spec.reasoningEffort !== undefined ? { forcedReasoningEffort: spec.reasoningEffort } : {}),
  };
}

/** In-memory `AiTelemetrySink` capturing token, cache, latency, and cost per eval case. */
export class EvalTelemetryCollector implements AiTelemetrySink {
  private events: AiTelemetryEvent[] = [];

  record(event: AiTelemetryEvent): void {
    this.events.push(event);
  }

  reset(): void {
    this.events = [];
  }

  snapshot(): readonly AiTelemetryEvent[] {
    return [...this.events];
  }

  summarize(): UsageSummary {
    const samples: UsageSample[] = this.events.map((event) => ({
      inputTokens: event.inputTokens,
      outputTokens: event.outputTokens,
      cachedInputTokens: event.cachedInputTokens,
      cacheCreationTokens: event.cacheCreationTokens,
      latencyMs: event.latencyMs,
      estimatedCostUsd: event.estimatedCostUsd,
    }));
    return aggregateUsage(samples);
  }
}

export interface CommonCliFlags {
  readonly only?: string | undefined;
  readonly baselinePath?: string | undefined;
  readonly updateBaseline: boolean;
  readonly reportDir?: string | undefined;
}

/** Parses common eval CLI flags (`--only`, `--baseline`, `--update-baseline`, `--report-dir`). */
export function parseCommonFlags(argv: readonly string[]): CommonCliFlags {
  let only: string | undefined;
  let baselinePath: string | undefined;
  let updateBaseline = false;
  let reportDir: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--only') {
      only = argv[i + 1];
      i += 1;
    } else if (arg === '--baseline') {
      baselinePath = argv[i + 1];
      i += 1;
    } else if (arg === '--update-baseline') {
      updateBaseline = true;
    } else if (arg === '--report-dir') {
      reportDir = argv[i + 1];
      i += 1;
    }
  }

  return {
    ...(only !== undefined ? { only } : {}),
    ...(baselinePath !== undefined ? { baselinePath } : {}),
    updateBaseline,
    ...(reportDir !== undefined ? { reportDir } : {}),
  };
}
