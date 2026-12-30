import { Injectable } from '@nestjs/common';
import { canonicalizeWebSourceUrl, mergeWebSources, type WebSource } from '@crewaid/shared';
import {
  WEB_SEARCH_FALLBACK_MICRO_USD,
  WebSearchRequestError,
  type WebFetchPage,
  type WebFetchQuery,
  type WebFetchResponse,
  type WebSearchDepth,
  type WebSearchEngine,
  type WebSearchQuery,
  type WebSearchResponse,
  type WebSearchResultItem,
} from './web-search-engine.js';

export const DEFAULT_EXA_API_BASE_URL = 'https://api.exa.ai';

const SEARCH_TIMEOUT_MS = 20_000;
const DEEP_SEARCH_TIMEOUT_MS = 45_000;
const FETCH_TIMEOUT_MS = 20_000;
const DEFAULT_NUM_RESULTS = 5;
const MIN_NUM_RESULTS = 1;
const MAX_NUM_RESULTS = 10;
const DEFAULT_HIGHLIGHT_CHARS = 1_200;
const NEWS_MAX_AGE_HOURS = 24;
const DEFAULT_FETCH_MAX_CHARS = 8_000;
const MIN_FETCH_MAX_CHARS = 500;
const MAX_FETCH_MAX_CHARS = 20_000;
const FETCH_LIVECRAWL_TIMEOUT_MS = 10_000;
const MAX_URL_LENGTH = 2_048;
const MAX_TITLE_LENGTH = 300;
const MAX_DOMAIN_LENGTH = 255;
const MAX_DATE_LENGTH = 64;

const EXA_DEPTH_TYPE: Readonly<Record<WebSearchDepth, 'lite' | 'auto' | 'deep'>> = {
  fast: 'lite',
  auto: 'auto',
  deep: 'deep',
};

export interface ExaWebSearchEngineOptions {
  readonly fetchImpl?: typeof globalThis.fetch | undefined;
  readonly baseUrl?: string | undefined;
}

/**
 * Validates `EXA_API_BASE_URL` (or an explicit test override).
 * Defaults to `https://api.exa.ai` when unset/blank, requires `https://` in
 * production, and rejects non-http(s) schemes everywhere.
 */
export function validateExaApiBaseUrl(rawUrl: string, nodeEnv?: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed === '') return DEFAULT_EXA_API_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('EXA_API_BASE_URL must be a valid absolute URL');
  }
  const isProd = (nodeEnv ?? '').trim() === 'production';
  if (parsed.protocol !== 'https:' && (isProd || parsed.protocol !== 'http:')) {
    throw new Error(
      isProd
        ? 'EXA_API_BASE_URL must use https:// in production'
        : 'EXA_API_BASE_URL must use http:// or https://',
    );
  }
  if (parsed.hostname === '') {
    throw new Error('EXA_API_BASE_URL must include a hostname');
  }
  return trimmed.replace(/\/+$/, '');
}

/** Reads and validates `EXA_API_BASE_URL` from the process environment. */
export function readExaApiBaseUrl(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return validateExaApiBaseUrl(env['EXA_API_BASE_URL'] ?? '', env['NODE_ENV']);
}

@Injectable()
export class ExaWebSearchEngine implements WebSearchEngine {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly baseUrl: string;

  constructor(options?: ExaWebSearchEngineOptions) {
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    this.baseUrl =
      options?.baseUrl !== undefined
        ? validateExaApiBaseUrl(options.baseUrl, process.env['NODE_ENV'])
        : readExaApiBaseUrl(process.env);
  }

  async search(
    apiKey: string,
    query: WebSearchQuery,
    signal?: AbortSignal,
  ): Promise<WebSearchResponse> {
    const depth: WebSearchDepth = query.depth ?? 'auto';
    const topic = query.topic ?? 'general';
    const exaType = EXA_DEPTH_TYPE[depth];
    const numResults = clampInt(
      query.numResults ?? DEFAULT_NUM_RESULTS,
      MIN_NUM_RESULTS,
      MAX_NUM_RESULTS,
    );

    const contents: Record<string, unknown> = {
      highlights: { maxCharacters: DEFAULT_HIGHLIGHT_CHARS },
    };
    // `type: 'lite'` is cache-only and rejects `maxAgeHours`.
    if (exaType !== 'lite' && topic === 'news') {
      contents['maxAgeHours'] = NEWS_MAX_AGE_HOURS;
    }

    const body: Record<string, unknown> = {
      query: query.query,
      type: exaType,
      numResults,
      contents,
    };

    if (topic === 'news') {
      body['category'] = 'news';
    }
    if (query.includeDomains !== undefined && query.includeDomains.length > 0) {
      body['includeDomains'] = [...query.includeDomains];
    }
    if (query.excludeDomains !== undefined && query.excludeDomains.length > 0) {
      body['excludeDomains'] = [...query.excludeDomains];
    }
    const startPublishedDate = toStartPublishedDate(query.publishedAfter);
    if (startPublishedDate !== undefined) {
      body['startPublishedDate'] = startPublishedDate;
    }
    const endPublishedDate = toEndPublishedDate(query.publishedBefore);
    if (endPublishedDate !== undefined) {
      body['endPublishedDate'] = endPublishedDate;
    }

    const timeoutMs = depth === 'deep' ? DEEP_SEARCH_TIMEOUT_MS : SEARCH_TIMEOUT_MS;
    const payload = await this.postJson('/search', apiKey, body, timeoutMs, signal);

    const rawResults = payload['results'];
    if (!Array.isArray(rawResults)) {
      throw new WebSearchRequestError(
        'malformed',
        'Web search provider returned an unreadable response.',
      );
    }

    const results: WebSearchResultItem[] = [];
    const rawSources: WebSource[] = [];

    for (const entry of rawResults) {
      if (results.length >= numResults) break;
      if (!isRecord(entry)) continue;
      const rawUrl = readTrimmedString(entry['url']);
      const normalized = rawUrl !== undefined ? parseValidHttpUrl(rawUrl) : null;
      if (normalized === null) continue;

      const title = readBoundedString(entry['title'], MAX_TITLE_LENGTH) ?? normalized.domain;
      const publishedDate = readBoundedString(entry['publishedDate'], MAX_DATE_LENGTH);
      const author = readTrimmedString(entry['author']);
      const rawFavicon = readTrimmedString(entry['favicon']);
      const favicon =
        rawFavicon !== undefined && parseValidHttpUrl(rawFavicon) !== null ? rawFavicon : undefined;
      const highlights = readHighlights(entry['highlights']);

      results.push({
        title,
        url: normalized.url,
        domain: normalized.domain,
        ...(publishedDate !== undefined ? { publishedDate } : {}),
        ...(author !== undefined ? { author } : {}),
        ...(favicon !== undefined ? { favicon } : {}),
        highlights,
      });

      rawSources.push({
        url: normalized.url,
        title,
        domain: normalized.domain,
        ...(publishedDate !== undefined ? { publishedDate } : {}),
      });
    }

    const costMicroUsd = extractCostMicroUsd(payload) ?? WEB_SEARCH_FALLBACK_MICRO_USD[depth];

    return {
      query: query.query,
      results,
      sources: mergeWebSources([], rawSources),
      costMicroUsd,
    };
  }

  async fetch(
    apiKey: string,
    query: WebFetchQuery,
    signal?: AbortSignal,
  ): Promise<WebFetchResponse> {
    const maxCharacters = clampInt(
      query.maxCharacters ?? DEFAULT_FETCH_MAX_CHARS,
      MIN_FETCH_MAX_CHARS,
      MAX_FETCH_MAX_CHARS,
    );

    const body: Record<string, unknown> = {
      urls: [...query.urls],
      text: { maxCharacters },
      highlights: false,
      livecrawlTimeout: FETCH_LIVECRAWL_TIMEOUT_MS,
    };
    if (query.fresh === true) {
      body['maxAgeHours'] = 0;
    }

    const payload = await this.postJson('/contents', apiKey, body, FETCH_TIMEOUT_MS, signal);

    const rawResults = payload['results'];
    if (!Array.isArray(rawResults)) {
      throw new WebSearchRequestError(
        'malformed',
        'Web search provider returned an unreadable response.',
      );
    }

    // Match exact requests first. Two URLs can share a citation key (e.g.
    // www and non-www hosts) but still have different crawl outcomes.
    const requested = new Set(query.urls);
    const aliases = new Map(query.urls.map((url) => [canonicalizeWebSourceUrl(url), url]));
    const requestFor = (id: string) => {
      if (requested.has(id)) return id;
      const key = canonicalizeWebSourceUrl(id);
      return key === null ? undefined : aliases.get(key);
    };
    const statusErrorMap = new Map<string, string>();
    const rawStatuses = payload['statuses'];
    if (Array.isArray(rawStatuses)) {
      for (const entry of rawStatuses) {
        if (!isRecord(entry)) continue;
        if (entry['status'] !== 'error') continue;
        const id = readTrimmedString(entry['id']);
        if (id === undefined) continue;
        statusErrorMap.set(requestFor(id) ?? id, formatStatusError(entry['error']));
      }
    }

    const pages: WebFetchPage[] = [];
    const rawSources: WebSource[] = [];
    const handled = new Set<string>();
    const unmatched: WebFetchPage[] = [];

    for (const entry of rawResults) {
      if (pages.length >= requested.size) break;
      if (!isRecord(entry)) continue;
      const rawUrl = readTrimmedString(entry['url']) ?? readTrimmedString(entry['id']);
      if (rawUrl === undefined) continue;
      const normalized = parseValidHttpUrl(rawUrl);
      if (normalized === null) continue;

      const rawId = readTrimmedString(entry['id']) ?? normalized.url;
      const original = requestFor(rawId) ?? requestFor(normalized.url);
      if (
        statusErrorMap.has(rawId) ||
        (original !== undefined && (statusErrorMap.has(original) || handled.has(original)))
      )
        continue;

      const text = typeof entry['text'] === 'string' ? entry['text'] : undefined;
      if (text === undefined || text.trim() === '') continue;

      const title = readBoundedString(entry['title'], MAX_TITLE_LENGTH) ?? normalized.domain;
      const publishedDate = readBoundedString(entry['publishedDate'], MAX_DATE_LENGTH);
      const author = readTrimmedString(entry['author']);
      const rawFavicon = readTrimmedString(entry['favicon']);
      const favicon =
        rawFavicon !== undefined && parseValidHttpUrl(rawFavicon) !== null ? rawFavicon : undefined;

      const page = {
        url: normalized.url,
        title,
        domain: normalized.domain,
        ...(publishedDate !== undefined ? { publishedDate } : {}),
        ...(author !== undefined ? { author } : {}),
        ...(favicon !== undefined ? { favicon } : {}),
        text: truncate(text, maxCharacters),
      };
      if (original === undefined) {
        // A redirect can have both a different final URL and an opaque ID.
        if (unmatched.length < requested.size) unmatched.push(page);
      } else {
        handled.add(original);
        pages.push(page);
      }
    }

    // A provider can omit a result or return metadata without extracted text,
    // even alongside a success status. Account for each unread page, using
    // only URLs we requested and keeping explicit crawl errors authoritative.
    for (const url of requested) {
      if (handled.has(url)) continue;
      const error = statusErrorMap.get(url);
      const redirected = error === undefined ? unmatched.shift() : undefined;
      if (redirected !== undefined) {
        pages.push(redirected);
      } else {
        const domain = extractDomain(url);
        pages.push({ url, title: domain, domain, error: error ?? 'NO_CONTENT' });
      }
    }
    for (const { url, title, domain, publishedDate, error } of pages) {
      if (error === undefined) {
        rawSources.push({
          url,
          title,
          domain,
          ...(publishedDate !== undefined ? { publishedDate } : {}),
        });
      }
    }

    const costMicroUsd =
      extractCostMicroUsd(payload) ?? WEB_SEARCH_FALLBACK_MICRO_USD.fetchPerUrl * rawSources.length;

    return {
      pages,
      sources: mergeWebSources([], rawSources),
      costMicroUsd,
    };
  }

  private async postJson(
    path: '/search' | '/contents',
    apiKey: string,
    body: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal =
      signal !== undefined ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'POST',
        // Never forward the custom API key header to a redirect target.
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify(body),
        signal: combinedSignal,
      });
    } catch (error) {
      if (isAbortOrTimeoutError(error, combinedSignal)) {
        throw new WebSearchRequestError('timeout', 'Web search request timed out.');
      }
      throw new WebSearchRequestError('unreachable', 'Could not reach the web search provider.');
    }

    if (!response.ok) {
      // Drain/cancel body without reading or exposing upstream payloads.
      await response.body?.cancel().catch(() => undefined);
      throw mapHttpStatusError(response.status);
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch (error) {
      if (isAbortOrTimeoutError(error, combinedSignal)) {
        throw new WebSearchRequestError('timeout', 'Web search request timed out.');
      }
      throw new WebSearchRequestError(
        'malformed',
        'Web search provider returned an unreadable response.',
      );
    }

    if (!isRecord(parsed)) {
      throw new WebSearchRequestError(
        'malformed',
        'Web search provider returned an unreadable response.',
      );
    }

    return parsed;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbortOrTimeoutError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (error instanceof DOMException || error instanceof Error) {
    return error.name === 'AbortError' || error.name === 'TimeoutError';
  }
  return false;
}

function mapHttpStatusError(status: number): WebSearchRequestError {
  if (status === 401 || status === 403) {
    return new WebSearchRequestError('unauthorized', 'Web search API key was rejected.');
  }
  if (status === 402) {
    return new WebSearchRequestError('quota_exceeded', 'Web search provider quota exceeded.');
  }
  if (status === 429) {
    return new WebSearchRequestError('rate_limited', 'Web search provider rate limit exceeded.');
  }
  if (status === 400 || status === 422) {
    return new WebSearchRequestError('bad_request', 'Web search request was rejected as invalid.');
  }
  return new WebSearchRequestError(
    'unreachable',
    'Web search provider is temporarily unavailable.',
  );
}

function clampInt(value: number, min: number, max: number): number {
  const truncated = Math.trunc(value);
  if (!Number.isFinite(truncated)) return min;
  return Math.min(max, Math.max(min, truncated));
}

function toStartPublishedDate(date: string | undefined): string | undefined {
  if (date === undefined) return undefined;
  const trimmed = date.trim();
  if (trimmed === '') return undefined;
  return trimmed.includes('T') ? trimmed : `${trimmed}T00:00:00.000Z`;
}

function toEndPublishedDate(date: string | undefined): string | undefined {
  if (date === undefined) return undefined;
  const trimmed = date.trim();
  if (trimmed === '') return undefined;
  return trimmed.includes('T') ? trimmed : `${trimmed}T23:59:59.999Z`;
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function truncate(text: string, maxLength: number): string {
  // Slicing through a surrogate pair leaves a value Postgres JSONB rejects.
  return text.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/, '');
}

function readBoundedString(value: unknown, maxLength: number): string | undefined {
  const trimmed = readTrimmedString(value);
  return trimmed === undefined ? undefined : truncate(trimmed, maxLength);
}

function readHighlights(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const items: string[] = [];
  let remaining = DEFAULT_HIGHLIGHT_CHARS;
  for (const entry of value) {
    const excerpt = readBoundedString(entry, remaining);
    if (excerpt === undefined) continue;
    items.push(excerpt);
    remaining -= excerpt.length;
    if (remaining === 0) break;
  }
  return items;
}

function parseValidHttpUrl(
  rawUrl: string,
): { readonly url: string; readonly domain: string } | null {
  if (rawUrl.length > MAX_URL_LENGTH) return null;
  const canonical = canonicalizeWebSourceUrl(rawUrl);
  if (canonical === null) return null;
  const domain = extractDomain(rawUrl);
  if (domain === '') return null;
  return { url: rawUrl, domain };
}

function extractDomain(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.hostname.replace(/^www\./, '').slice(0, MAX_DOMAIN_LENGTH);
  } catch {
    return '';
  }
}

function extractCostMicroUsd(payload: Record<string, unknown>): number | undefined {
  const costDollars = payload['costDollars'];
  if (!isRecord(costDollars)) return undefined;
  const total = costDollars['total'];
  if (typeof total !== 'number' || !Number.isFinite(total)) return undefined;
  return Math.max(0, Math.round(total * 1_000_000));
}

function formatStatusError(rawError: unknown): string {
  if (!isRecord(rawError)) return 'FETCH_ERROR';
  const rawTag = rawError['tag'];
  const tag =
    typeof rawTag === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(rawTag.trim())
      ? rawTag.trim()
      : 'FETCH_ERROR';
  const rawStatus = rawError['httpStatusCode'];
  if (
    typeof rawStatus === 'number' &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 100 &&
    rawStatus <= 599
  ) {
    return `${tag} (HTTP ${rawStatus})`;
  }
  return tag;
}
