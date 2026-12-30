import type { WebSource } from '@crewaid/shared';

export type WebSearchTopic = 'general' | 'news';
export type WebSearchDepth = 'fast' | 'auto' | 'deep';

export interface WebSearchQuery {
  readonly query: string;
  readonly topic?: WebSearchTopic | undefined;
  readonly depth?: WebSearchDepth | undefined;
  readonly numResults?: number | undefined;
  readonly publishedAfter?: string | undefined;
  readonly publishedBefore?: string | undefined;
  readonly includeDomains?: readonly string[] | undefined;
  readonly excludeDomains?: readonly string[] | undefined;
}

export interface WebSearchResultItem {
  readonly title: string;
  readonly url: string;
  readonly domain: string;
  readonly publishedDate?: string;
  readonly author?: string;
  readonly favicon?: string;
  readonly highlights: readonly string[];
}

export interface WebSearchResponse {
  readonly query: string;
  readonly results: readonly WebSearchResultItem[];
  readonly sources: readonly WebSource[];
  readonly costMicroUsd: number;
}

export interface WebFetchQuery {
  readonly urls: readonly string[];
  readonly maxCharacters?: number | undefined;
  readonly fresh?: boolean | undefined;
}

export interface WebFetchPage {
  readonly url: string;
  readonly title: string;
  readonly domain: string;
  readonly publishedDate?: string;
  readonly author?: string;
  readonly favicon?: string;
  readonly text?: string;
  readonly error?: string;
}

export interface WebFetchResponse {
  readonly pages: readonly WebFetchPage[];
  readonly sources: readonly WebSource[];
  readonly costMicroUsd: number;
}

export type WebSearchErrorCode =
  | 'unauthorized'
  | 'rate_limited'
  | 'quota_exceeded'
  | 'bad_request'
  | 'timeout'
  | 'unreachable'
  | 'malformed';

export class WebSearchRequestError extends Error {
  constructor(
    readonly code: WebSearchErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WebSearchRequestError';
  }
}

/** Deterministic micro-USD fallback rates when a provider omits `costDollars`. */
export const WEB_SEARCH_FALLBACK_MICRO_USD = {
  fast: 4_000,
  auto: 7_000,
  deep: 12_000,
  fetchPerUrl: 1_000,
} as const;

export const WEB_SEARCH_ENGINE = Symbol('WEB_SEARCH_ENGINE');

export interface WebSearchEngine {
  search(apiKey: string, query: WebSearchQuery, signal?: AbortSignal): Promise<WebSearchResponse>;
  fetch(apiKey: string, query: WebFetchQuery, signal?: AbortSignal): Promise<WebFetchResponse>;
}
