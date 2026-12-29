import { NativeToolInputs, canonicalizeWebSourceUrl, type WebSource } from '@crewaid/shared';
import { tool } from './tool-contract.js';
import {
  OBSERVING_BUILTIN,
  type RegisteredTool,
  type ToolBehavior,
  type ToolContext,
} from './tool-registry.js';
import { WebSearchAllowanceExhaustedError } from '../web-search/hosted-web-search.port.js';
import {
  WebSearchRequestError,
  type WebFetchPage,
  type WebSearchErrorCode,
} from '../web-search/web-search-engine.js';
import type { WebSearchService } from '../web-search/web-search.service.js';

/** Shared model-facing descriptions used by both `webSearchTools` and `ToolsController`. */
export const WEB_SEARCH_TOOL_DESCRIPTIONS = {
  web_search:
    'Search the web or recent news and return cited excerpts with titles, URLs, domains, and highlights. ' +
    'Prefer this over the browser for research, lookups, and current events.',
  web_fetch:
    'Read clean extracted text from one to five http(s) URLs without opening the browser. ' +
    'Use after web_search or when you already have specific public page URLs to read.',
} as const;

/**
 * Both tools are read-only built-ins that isolate failures and forbid resolving
 * high-sensitivity vault secrets (`SECRET`, `OTP`, `CARD`, `SSN`) into outbound
 * queries or fetched URLs.
 */
export const WEB_SEARCH_BEHAVIOR: ToolBehavior = {
  ...OBSERVING_BUILTIN,
  forbidSecretResolution: true,
};

/** Combined character ceiling across all pages returned by one `web_fetch` call. */
export const WEB_FETCH_COMBINED_MAX_CHARS = 40_000;

export interface WebSearchToolsDeps {
  readonly webSearch: WebSearchService;
  readonly recordWebSources?: (sources: readonly WebSource[]) => void;
}

/**
 * Per-turn built-in web search and page-reading tools (`web_search`, `web_fetch`).
 * Offered conditionally when the user has a BYOK Exa connection or hosted access.
 */
export function webSearchTools(deps: WebSearchToolsDeps): RegisteredTool[] {
  return [
    {
      name: 'web_search',
      behavior: WEB_SEARCH_BEHAVIOR,
      build: (context: ToolContext) =>
        tool({
          description: WEB_SEARCH_TOOL_DESCRIPTIONS.web_search,
          inputSchema: NativeToolInputs.web_search,
          execute: async (input, options) => {
            try {
              const response = await deps.webSearch.search(
                context.userId,
                input,
                options.abortSignal,
              );
              if (response.sources.length > 0) {
                deps.recordWebSources?.(response.sources);
              }
              return {
                query: input.query,
                results: response.results.map((item) => ({
                  title: item.title,
                  url: item.url,
                  domain: item.domain,
                  ...(item.publishedDate !== undefined
                    ? { publishedDate: item.publishedDate }
                    : {}),
                  highlights: [...item.highlights],
                })),
              };
            } catch (error) {
              return formatWebToolError('web_search', error);
            }
          },
        }),
    },
    {
      name: 'web_fetch',
      behavior: WEB_SEARCH_BEHAVIOR,
      build: (context: ToolContext) =>
        tool({
          description: WEB_SEARCH_TOOL_DESCRIPTIONS.web_fetch,
          inputSchema: NativeToolInputs.web_fetch,
          execute: async (input, options) => {
            const validated = validateFetchUrls(input.urls);
            if (!validated.ok) {
              return `web_fetch failed: ${validated.reason}`;
            }
            try {
              const response = await deps.webSearch.fetch(
                context.userId,
                {
                  urls: validated.urls,
                  ...(input.maxCharacters !== undefined
                    ? { maxCharacters: input.maxCharacters }
                    : {}),
                  ...(input.fresh !== undefined ? { fresh: input.fresh } : {}),
                },
                options.abortSignal,
              );
              const boundedTexts = boundCombinedPageText(
                response.pages,
                WEB_FETCH_COMBINED_MAX_CHARS,
              );
              const successfulSources = filterSuccessfulSources(response.pages, response.sources);
              if (successfulSources.length > 0) {
                deps.recordWebSources?.(successfulSources);
              }
              return {
                pages: response.pages.map((page, index) => {
                  const text = boundedTexts.get(index);
                  return {
                    url: page.url,
                    title: page.title,
                    domain: page.domain,
                    ...(page.publishedDate !== undefined
                      ? { publishedDate: page.publishedDate }
                      : {}),
                    ...(text !== undefined ? { text } : {}),
                    ...(page.error !== undefined ? { error: page.error } : {}),
                  };
                }),
              };
            } catch (error) {
              return formatWebToolError('web_fetch', error);
            }
          },
        }),
    },
  ];
}

function validateFetchUrls(
  rawUrls: readonly string[],
):
  { readonly ok: true; readonly urls: string[] } | { readonly ok: false; readonly reason: string } {
  const urls: string[] = [];
  for (const rawUrl of rawUrls) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return {
        ok: false,
        reason: `${JSON.stringify(rawUrl)} is not a valid absolute URL. Pass http:// or https:// URLs.`,
      };
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname === '') {
      return {
        ok: false,
        reason: `${parsed.protocol} is not a supported URL scheme. Pass http:// or https:// URLs.`,
      };
    }
    urls.push(parsed.toString());
  }
  return { ok: true, urls };
}

/**
 * Water-filling character budget so combined `web_fetch` page text never exceeds
 * `maxTotalChars` while keeping shorter pages intact and splitting remaining
 * capacity evenly across longer pages.
 */
function boundCombinedPageText(
  pages: readonly WebFetchPage[],
  maxTotalChars: number,
): Map<number, string> {
  const result = new Map<number, string>();
  const active: Array<{ readonly index: number; readonly text: string }> = [];
  let total = 0;

  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index];
    if (page === undefined || page.text === undefined) continue;
    result.set(index, page.text);
    if (page.text.length > 0) {
      active.push({ index, text: page.text });
      total += page.text.length;
    }
  }

  if (total <= maxTotalChars || active.length === 0) {
    return result;
  }

  let remainingBudget = maxTotalChars;
  let remaining = active;

  while (remaining.length > 0) {
    const share = Math.floor(remainingBudget / remaining.length);
    const fits: Array<{ readonly index: number; readonly text: string }> = [];
    const exceeds: Array<{ readonly index: number; readonly text: string }> = [];
    for (const entry of remaining) {
      if (entry.text.length <= share) {
        fits.push(entry);
      } else {
        exceeds.push(entry);
      }
    }
    if (fits.length === 0) {
      for (const entry of exceeds) {
        const trimmed =
          share <= 1
            ? entry.text.slice(0, Math.max(0, share))
            : `${entry.text.slice(0, share - 1)}\u2026`;
        result.set(entry.index, trimmed);
      }
      break;
    }
    for (const entry of fits) {
      remainingBudget -= entry.text.length;
    }
    remaining = exceeds;
  }

  return result;
}

function filterSuccessfulSources(
  pages: readonly WebFetchPage[],
  sources: readonly WebSource[],
): WebSource[] {
  const failedUrls = new Set<string>();
  for (const page of pages) {
    if (page.error === undefined) continue;
    failedUrls.add(page.url);
    const canonical = canonicalizeWebSourceUrl(page.url);
    if (canonical !== null) failedUrls.add(canonical);
  }
  return sources.filter((source) => {
    if (failedUrls.has(source.url)) return false;
    const canonical = canonicalizeWebSourceUrl(source.url);
    return canonical !== null && !failedUrls.has(canonical);
  });
}

function formatWebToolError(toolName: 'web_search' | 'web_fetch', error: unknown): string {
  if (error instanceof WebSearchAllowanceExhaustedError) {
    if (error.reason === 'no_plan') {
      return (
        `${toolName} failed: Hosted web search requires an active Cloud plan. ` +
        'Add your own Exa API key in Settings \u2192 Connections, or use the browser instead.'
      );
    }
    return (
      `${toolName} failed: Your monthly hosted web search allowance has been reached. ` +
      'Add your own Exa API key in Settings \u2192 Connections to keep searching, or use the browser instead.'
    );
  }
  if (error instanceof WebSearchRequestError) {
    return `${toolName} failed: ${requestErrorMessage(toolName, error.code)}`;
  }
  return `${toolName} failed: Web search is temporarily unavailable. Retry or use the browser instead.`;
}

function requestErrorMessage(
  toolName: 'web_search' | 'web_fetch',
  code: WebSearchErrorCode,
): string {
  switch (code) {
    case 'unauthorized':
      return 'Web search authentication failed. Check your Exa API key in Settings \u2192 Connections, or use the browser instead.';
    case 'rate_limited':
      return 'The web search service is temporarily rate-limited. Retry shortly or use the browser instead.';
    case 'quota_exceeded':
      return 'Your Exa API quota has been exceeded. Check your Exa account or Settings \u2192 Connections, or use the browser instead.';
    case 'bad_request':
      return toolName === 'web_search'
        ? 'The search parameters were rejected. Rephrase the query or adjust filters and try again.'
        : 'The page fetch request was rejected. Verify the URLs and try again.';
    case 'timeout':
      return 'The request timed out. Retry or use the browser instead.';
    case 'unreachable':
      return 'The web search service could not be reached. Retry shortly or use the browser instead.';
    case 'malformed':
      return 'The web search service returned an unexpected response. Retry or use the browser instead.';
  }
}
