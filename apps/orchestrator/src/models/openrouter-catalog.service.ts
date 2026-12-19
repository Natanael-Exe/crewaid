import { Inject, Injectable, Optional } from '@nestjs/common';
import { REASONING_EFFORT_ORDER, type ReasoningEffort } from '@crewaid/shared';
import type { ModelPriceRates } from '../telemetry/ai-telemetry.js';

export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
export const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const ERROR_RETRY_MS = 60_000;
export const REQUEST_TIMEOUT_MS = 5_000;
export const OPENROUTER_CATALOG_OPTIONS = Symbol('OPENROUTER_CATALOG_OPTIONS');

const ROUTING_SUFFIXES = [':free', ':nitro', ':floor', ':online', ':exacto', ':extended'] as const;
const VALID_EFFORTS = new Set<string>(REASONING_EFFORT_ORDER);
const DEFAULT_MANDATORY_EFFORTS: readonly ReasoningEffort[] = ['minimal', 'low', 'medium', 'high'];
const DEFAULT_OPTIONAL_EFFORTS: readonly ReasoningEffort[] = ['off', 'low', 'medium', 'high'];
const TOKENS_PER_MILLION = 1_000_000;

export type OpenRouterReasoningMeta = {
  readonly mandatory: boolean;
  readonly supportedEfforts: readonly ReasoningEffort[];
  readonly defaultEffort: ReasoningEffort | null;
};

export type OpenRouterModelMeta = {
  readonly id: string;
  readonly reasoning: OpenRouterReasoningMeta | null;
  readonly vision: boolean;
  readonly contextWindow: number | null;
  readonly pricing: ModelPriceRates | null;
};

export type OpenRouterCatalogOptions = {
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly disabled?: boolean;
  readonly ttlMs?: number;
  readonly timeoutMs?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseEffort(raw: unknown): ReasoningEffort | null {
  if (typeof raw !== 'string') return null;
  // OpenRouter labels disabled reasoning 'none'; Crewaid normalizes it to 'off'.
  const normalized = raw === 'none' ? 'off' : raw;
  return VALID_EFFORTS.has(normalized) ? (normalized as ReasoningEffort) : null;
}

function parseReasoning(entry: Record<string, unknown>): OpenRouterReasoningMeta | null {
  const rawReasoning = entry['reasoning'];
  const rawParams = entry['supported_parameters'];
  const hasReasoningParam =
    Array.isArray(rawParams) &&
    rawParams.some((param) => param === 'reasoning' || param === 'reasoning_effort');

  if (!isRecord(rawReasoning) && !hasReasoningParam) return null;

  const mandatory = isRecord(rawReasoning) && rawReasoning['mandatory'] === true;
  const effortSet = new Set<ReasoningEffort>();
  const rawEfforts = isRecord(rawReasoning) ? rawReasoning['supported_efforts'] : undefined;
  if (Array.isArray(rawEfforts)) {
    for (const rawEffort of rawEfforts) {
      const parsed = parseEffort(rawEffort);
      if (parsed !== null) effortSet.add(parsed);
    }
  }

  if (mandatory) {
    effortSet.delete('off');
  } else if (effortSet.size > 0) {
    effortSet.add('off');
  }

  const sorted = REASONING_EFFORT_ORDER.filter((effort) => effortSet.has(effort));
  const supportedEfforts =
    sorted.length > 0 ? sorted : mandatory ? DEFAULT_MANDATORY_EFFORTS : DEFAULT_OPTIONAL_EFFORTS;
  const defaultEffort = isRecord(rawReasoning) ? parseEffort(rawReasoning['default_effort']) : null;

  return { mandatory, supportedEfforts, defaultEffort };
}

function parseVision(entry: Record<string, unknown>): boolean {
  const architecture = entry['architecture'];
  if (!isRecord(architecture)) return false;
  const modalities = architecture['input_modalities'];
  return Array.isArray(modalities) && modalities.includes('image');
}

function parseContextWindow(entry: Record<string, unknown>): number | null {
  const raw = entry['context_length'];
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : null;
}

function parseRatePerMillion(raw: unknown): number | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  if (typeof raw === 'string' && raw.trim().length === 0) return null;
  const value = typeof raw === 'number' ? raw : Number(raw);
  // OpenRouter encodes dynamic/router pricing as negative sentinels (e.g. "-1").
  if (!Number.isFinite(value) || value < 0) return null;
  // Normalize binary float noise such as 0.0000001 * 1e6 === 0.09999999999999999.
  return Number((value * TOKENS_PER_MILLION).toPrecision(12));
}

function parsePricing(raw: unknown): ModelPriceRates | null {
  if (!isRecord(raw)) return null;
  const input = parseRatePerMillion(raw['prompt']);
  const output = parseRatePerMillion(raw['completion']);
  if (input === null || output === null) return null;
  const cacheRead = parseRatePerMillion(raw['input_cache_read']);
  const cacheWrite = parseRatePerMillion(raw['input_cache_write']);
  return {
    input,
    output,
    ...(cacheRead !== null ? { cacheRead } : {}),
    ...(cacheWrite !== null ? { cacheWrite } : {}),
  };
}

function parseCatalogResponse(body: unknown): Map<string, OpenRouterModelMeta> | null {
  if (!isRecord(body)) return null;
  const data = body['data'];
  if (!Array.isArray(data)) return null;

  const map = new Map<string, OpenRouterModelMeta>();
  for (const item of data) {
    if (!isRecord(item)) continue;
    const id = item['id'];
    if (typeof id !== 'string' || id.length === 0) continue;
    map.set(id, {
      id,
      reasoning: parseReasoning(item),
      vision: parseVision(item),
      contextWindow: parseContextWindow(item),
      pricing: parsePricing(item['pricing']),
    });
  }

  // If every entry was malformed, fail the refresh so a stale good cache survives.
  if (data.length > 0 && map.size === 0) return null;
  return map;
}

function resolveFromCatalog(
  catalog: ReadonlyMap<string, OpenRouterModelMeta> | null,
  modelId: string,
): OpenRouterModelMeta | null {
  if (catalog === null || modelId.length === 0) return null;
  const exact = catalog.get(modelId);
  if (exact !== undefined) return exact;

  for (const suffix of ROUTING_SUFFIXES) {
    if (modelId.endsWith(suffix) && modelId.length > suffix.length) {
      const baseId = modelId.slice(0, -suffix.length);
      const base = catalog.get(baseId);
      if (base === undefined) return null;
      return suffix === ':free'
        ? { ...base, id: modelId, pricing: { input: 0, output: 0 } }
        : { ...base, id: modelId };
    }
  }
  return null;
}

/**
 * Cached reader for OpenRouter's public unauthenticated `/api/v1/models` catalog.
 *
 * Never throws to callers, deduplicates concurrent refreshes, serves stale data
 * on refresh failure with a short backoff, and skips network access in tests
 * unless a `fetch` implementation is injected explicitly.
 */
@Injectable()
export class OpenRouterCatalogService {
  private readonly fetchFn: typeof fetch | undefined;
  private readonly now: () => number;
  private readonly disabled: boolean;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;

  private catalog: Map<string, OpenRouterModelMeta> | null = null;
  private fetchedAt: number | null = null;
  private lastFailureAt: number | null = null;
  private inFlight: Promise<void> | null = null;

  // Explicit @Optional() @Inject() avoids relying on design:paramtypes metadata,
  // which vitest/esbuild strips when constructing Nest modules in tests.
  constructor(@Optional() @Inject(OPENROUTER_CATALOG_OPTIONS) options?: OpenRouterCatalogOptions) {
    const hasInjectedFetch = options?.fetch !== undefined;
    this.fetchFn = options?.fetch ?? globalThis.fetch;
    this.now = options?.now ?? Date.now;
    this.disabled = options?.disabled ?? (!hasInjectedFetch && process.env['NODE_ENV'] === 'test');
    this.ttlMs = options?.ttlMs ?? CACHE_TTL_MS;
    this.timeoutMs = options?.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  async lookup(modelId: string): Promise<OpenRouterModelMeta | null> {
    if (this.disabled || modelId.length === 0) return null;

    if (this.inFlight !== null) {
      await this.inFlight;
    } else {
      const now = this.now();
      if (!this.isFresh(now) && !this.inErrorBackoff(now)) {
        await this.startRefresh();
      }
    }

    return resolveFromCatalog(this.catalog, modelId);
  }

  peek(modelId: string): OpenRouterModelMeta | null {
    if (this.disabled || modelId.length === 0) return null;

    const now = this.now();
    if (!this.isFresh(now) && !this.inErrorBackoff(now) && this.inFlight === null) {
      void this.startRefresh();
    }

    return resolveFromCatalog(this.catalog, modelId);
  }

  private isFresh(now: number): boolean {
    return this.fetchedAt !== null && now - this.fetchedAt < this.ttlMs;
  }

  private inErrorBackoff(now: number): boolean {
    return this.lastFailureAt !== null && now - this.lastFailureAt < ERROR_RETRY_MS;
  }

  private startRefresh(): Promise<void> {
    if (this.inFlight !== null) return this.inFlight;
    const task = this.doRefresh().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = task;
    return task;
  }

  private async doRefresh(): Promise<void> {
    const fetchFn = this.fetchFn;
    if (typeof fetchFn !== 'function') {
      this.lastFailureAt = this.now();
      return;
    }

    try {
      const response = await fetchFn(OPENROUTER_MODELS_URL, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        this.lastFailureAt = this.now();
        return;
      }

      const body: unknown = await response.json();
      const parsed = parseCatalogResponse(body);
      if (parsed === null) {
        this.lastFailureAt = this.now();
        return;
      }

      this.catalog = parsed;
      this.fetchedAt = this.now();
      this.lastFailureAt = null;
    } catch {
      this.lastFailureAt = this.now();
    }
  }
}
