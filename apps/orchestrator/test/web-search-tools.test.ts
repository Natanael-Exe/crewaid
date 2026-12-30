import { describe, expect, it, vi } from 'vitest';
import { toolResultFailed, type WebSource } from '@crewaid/shared';
import {
  agentInstructionBlocks,
  agentInstructions,
  WEB_SEARCH_INSTRUCTIONS,
} from '../src/agent/agent-instructions.js';
import {
  EAGER_CORE_TOOLS,
  assembleTurn,
  type TurnAssemblyServices,
  type TurnBot,
} from '../src/agent/turn-assembly.js';
import { NO_PLUGIN_TOOLS } from '../src/agent/turn-plugins.js';
import { ToolRegistry, type ToolContext } from '../src/agent/tool-registry.js';
import { RunExecutionState } from '../src/agent/execution/run-execution-state.js';
import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';
import { webSearchTools } from '../src/agent/web-search-tools.js';
import { WebSearchAllowanceExhaustedError } from '../src/web-search/hosted-web-search.port.js';
import { WebSearchRequestError } from '../src/web-search/web-search-engine.js';
import type { WebSearchService } from '../src/web-search/web-search.service.js';

function stubToolContext(overrides?: Partial<ToolContext>): ToolContext {
  return {
    userId: 'user-1',
    botId: 'bot-1',
    attachmentHost: () => Promise.resolve('msg-1'),
    trigger: { id: 'trigger-1', chainId: null, hopCount: 0 },
    browser: () => Promise.reject(new Error('browser should not be called')),
    session: () => Promise.reject(new Error('session should not be called')),
    useIdentity: () => Promise.reject(new Error('identity should not be called')),
    ...overrides,
  };
}

function stubOptions(signal?: AbortSignal) {
  return {
    toolCallId: 'call-1',
    messages: [],
    ...(signal === undefined ? {} : { abortSignal: signal }),
  };
}

describe('webSearchTools', () => {
  it('declares observing read-only isolated behavior with forbidSecretResolution on both tools', () => {
    const webSearch = {
      isAvailable: vi.fn(),
      search: vi.fn(),
      fetch: vi.fn(),
    } as unknown as WebSearchService;

    const tools = webSearchTools({ webSearch });
    expect(tools.map((entry) => entry.name)).toEqual(['web_search', 'web_fetch']);
    for (const entry of tools) {
      expect(entry.behavior).toEqual({
        origin: { kind: 'builtin' },
        failure: { kind: 'isolate' },
        effect: 'read',
        authority: false,
        forbidSecretResolution: true,
      });
    }
  });

  it('web_search invokes webSearch.search, records sources, and returns normalized results', async () => {
    const sources: WebSource[] = [
      {
        url: 'https://example.com/launch',
        title: 'Crewaid Launch',
        domain: 'example.com',
        publishedDate: '2026-12-20',
      },
    ];
    const search = vi.fn().mockResolvedValue({
      query: 'crewaid launch',
      results: [
        {
          title: 'Crewaid Launch',
          url: 'https://example.com/launch',
          domain: 'example.com',
          publishedDate: '2026-12-20',
          author: 'Jane',
          favicon: 'https://example.com/favicon.ico',
          highlights: ['Crewaid launched web search.'],
        },
        {
          title: 'No Date Page',
          url: 'https://docs.example.com/overview',
          domain: 'docs.example.com',
          highlights: ['Overview highlight.'],
        },
      ],
      sources,
      costMicroUsd: 7_000,
    });
    const recordWebSources = vi.fn();
    const webSearch = {
      search,
      fetch: vi.fn(),
      isAvailable: vi.fn(),
    } as unknown as WebSearchService;

    const [searchTool] = webSearchTools({ webSearch, recordWebSources });
    const built = searchTool!.build(stubToolContext({ userId: 'u-42' }));
    const controller = new AbortController();

    const output = await built.execute?.(
      { query: 'crewaid launch', topic: 'news', depth: 'auto', numResults: 2 },
      stubOptions(controller.signal),
    );

    expect(search).toHaveBeenCalledWith(
      'u-42',
      { query: 'crewaid launch', topic: 'news', depth: 'auto', numResults: 2 },
      controller.signal,
    );
    expect(recordWebSources).toHaveBeenCalledWith(sources);
    expect(output).toEqual({
      query: 'crewaid launch',
      results: [
        {
          title: 'Crewaid Launch',
          url: 'https://example.com/launch',
          domain: 'example.com',
          publishedDate: '2026-12-20',
          highlights: ['Crewaid launched web search.'],
        },
        {
          title: 'No Date Page',
          url: 'https://docs.example.com/overview',
          domain: 'docs.example.com',
          highlights: ['Overview highlight.'],
        },
      ],
    });
  });

  it('web_fetch rejects untrusted schemes and invalid URLs without calling webSearch.fetch', async () => {
    const fetchMock = vi.fn();
    const recordWebSources = vi.fn();
    const webSearch = {
      search: vi.fn(),
      fetch: fetchMock,
      isAvailable: vi.fn(),
    } as unknown as WebSearchService;

    const [, fetchTool] = webSearchTools({ webSearch, recordWebSources });
    const built = fetchTool!.build(stubToolContext());

    const jsResult = await built.execute?.({ urls: ['javascript:alert(1)'] }, stubOptions());
    expect(typeof jsResult).toBe('string');
    expect(jsResult).toMatch(/^web_fetch failed:/);
    expect(toolResultFailed('web_fetch', jsResult)).toBe(true);

    const invalidResult = await built.execute?.(
      { urls: ['https://example.com/ok', 'not-a-valid-url'] },
      stubOptions(),
    );
    expect(typeof invalidResult).toBe('string');
    expect(invalidResult).toMatch(/^web_fetch failed:/);
    expect(toolResultFailed('web_fetch', invalidResult)).toBe(true);

    const privateResult = await built.execute?.(
      { urls: ['https://user:private-password@example.com/'] },
      stubOptions(),
    );
    expect(privateResult).toMatch(/^web_fetch failed:/);
    expect(privateResult).not.toContain('private-password');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(recordWebSources).not.toHaveBeenCalled();
  });

  it('web_fetch caps combined text across 5 URLs to <= 40_000 chars and records only successful pages', async () => {
    const pages = [1, 2, 3, 4].map((index) => ({
      url: `https://example.com/page-${String(index)}`,
      title: `Page ${String(index)}`,
      domain: 'example.com',
      ...(index === 1 ? { publishedDate: '2026-12-21' } : {}),
      text: `P${String(index)} `.repeat(4_000), // 12,000 chars each -> 48,000 combined
    }));
    const failedPage = {
      url: 'https://blocked.example.com/secret',
      title: 'blocked.example.com',
      domain: 'blocked.example.com',
      error: 'CRAWL_TIMEOUT',
    };
    const fetchMock = vi.fn().mockResolvedValue({
      pages: [...pages, failedPage],
      sources: [
        ...pages.map((p) => ({
          url: p.url,
          title: p.title,
          domain: p.domain,
          ...(p.publishedDate === undefined ? {} : { publishedDate: p.publishedDate }),
        })),
        // Even if an engine erroneously included a failed page in sources, tool must exclude it.
        {
          url: failedPage.url,
          title: failedPage.title,
          domain: failedPage.domain,
        },
      ],
      costMicroUsd: 5_000,
    });
    const recordWebSources = vi.fn();
    const webSearch = {
      search: vi.fn(),
      fetch: fetchMock,
      isAvailable: vi.fn(),
    } as unknown as WebSearchService;

    const [, fetchTool] = webSearchTools({ webSearch, recordWebSources });
    const built = fetchTool!.build(stubToolContext());

    const output = (await built.execute?.(
      {
        urls: [
          'https://example.com/page-1',
          'https://example.com/page-2',
          'https://example.com/page-3',
          'https://example.com/page-4',
          'https://blocked.example.com/secret',
        ],
        maxCharacters: 15_000,
      },
      stubOptions(),
    )) as {
      pages: Array<{
        url: string;
        title: string;
        domain: string;
        publishedDate?: string;
        text?: string;
        error?: string;
      }>;
    };

    const totalText = output.pages.reduce((sum, page) => sum + (page.text?.length ?? 0), 0);
    expect(totalText).toBeLessThanOrEqual(40_000);
    expect(totalText).toBeGreaterThan(35_000);
    // Every successful page retains substantial readable text.
    const successfulPages = output.pages.filter((page) => page.error === undefined);
    expect(successfulPages).toHaveLength(4);
    expect(toolResultFailed('web_fetch', output)).toBe(false);
    expect(toolResultFailed('web_fetch', { pages: [failedPage] })).toBe(true);
    for (const page of successfulPages) {
      expect(page.text?.length ?? 0).toBeGreaterThan(1_000);
    }
    const failedOut = output.pages.find((page) => page.url === failedPage.url);
    expect(failedOut).toEqual({
      url: failedPage.url,
      title: failedPage.title,
      domain: failedPage.domain,
      error: 'CRAWL_TIMEOUT',
    });

    expect(recordWebSources).toHaveBeenCalledTimes(1);
    const recorded = recordWebSources.mock.calls[0]?.[0] as WebSource[];
    expect(recorded.map((source) => source.url)).toEqual(pages.map((p) => p.url));
    expect(recorded.some((source) => source.url === failedPage.url)).toBe(false);
  });

  it('shares the byte budget across multibyte pages without losing the last page', async () => {
    const pages = Array.from({ length: 5 }, (_, i) => ({
      url: `https://example.com/${i}`,
      domain: 'example.com',
      title: 'Read',
      text: i === 0 ? '短' : '文📖'.repeat(4_000),
    }));
    const webSearch = {
      fetch: vi.fn().mockResolvedValue({ pages, sources: [] }),
    } as unknown as WebSearchService;
    const [, fetchTool] = webSearchTools({ webSearch });
    const output = (await fetchTool!
      .build(stubToolContext())
      .execute?.({ urls: pages.map((page) => page.url) }, stubOptions())) as {
      pages: Array<{ text: string }>;
    };
    expect(output.pages[0]?.text).toBe('短');
    const texts = output.pages.map((page) => page.text);
    expect(Buffer.byteLength(texts.join(''))).toBeLessThanOrEqual(40_000);
    for (const text of texts.slice(1)) {
      expect(text).toMatch(/^(?:文📖)+文?…$/u);
    }
  });

  it('returns plain recovery messages for allowance exhaustion and request errors without throwing or leaking upstream details', async () => {
    const search = vi
      .fn()
      .mockRejectedValueOnce(new WebSearchAllowanceExhaustedError('exhausted'))
      .mockRejectedValueOnce(new WebSearchAllowanceExhaustedError('no_plan'))
      .mockRejectedValueOnce(
        new WebSearchRequestError(
          'rate_limited',
          'Exa raw upstream body secret-token-123 X-Request-Id: xyz',
        ),
      );
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new WebSearchAllowanceExhaustedError('exhausted'))
      .mockRejectedValueOnce(
        new WebSearchRequestError('timeout', 'upstream socket dump https://internal.exa.local'),
      );
    const webSearch = {
      search,
      fetch: fetchMock,
      isAvailable: vi.fn(),
    } as unknown as WebSearchService;

    const [searchTool, fetchTool] = webSearchTools({ webSearch });
    const builtSearch = searchTool!.build(stubToolContext());
    const builtFetch = fetchTool!.build(stubToolContext());

    const exhaustedMsg = await builtSearch.execute?.({ query: 'latest news' }, stubOptions());
    expect(typeof exhaustedMsg).toBe('string');
    expect(exhaustedMsg).toMatch(/^web_search failed:/);
    expect(exhaustedMsg).toMatch(/monthly/i);
    expect(exhaustedMsg).toMatch(/allowance/i);
    expect(exhaustedMsg).toContain('Settings \u2192 Connections');
    expect(toolResultFailed('web_search', exhaustedMsg)).toBe(true);

    const noPlanMsg = await builtSearch.execute?.({ query: 'latest news' }, stubOptions());
    expect(typeof noPlanMsg).toBe('string');
    expect(noPlanMsg).toMatch(/^web_search failed:/);
    expect(noPlanMsg).toMatch(/active Cloud plan/i);
    expect(noPlanMsg).toContain('Settings \u2192 Connections');
    expect(toolResultFailed('web_search', noPlanMsg)).toBe(true);

    const requestErrMsg = await builtSearch.execute?.({ query: 'latest news' }, stubOptions());
    expect(typeof requestErrMsg).toBe('string');
    expect(requestErrMsg).toMatch(/^web_search failed:/);
    expect(requestErrMsg).not.toContain('secret-token-123');
    expect(requestErrMsg).not.toContain('X-Request-Id');
    expect(toolResultFailed('web_search', requestErrMsg)).toBe(true);

    const fetchExhaustedMsg = await builtFetch.execute?.(
      { urls: ['https://example.com/a'] },
      stubOptions(),
    );
    expect(fetchExhaustedMsg).toMatch(/^web_fetch failed:/);
    expect(fetchExhaustedMsg).toContain('Settings \u2192 Connections');

    const fetchTimeoutMsg = await builtFetch.execute?.(
      { urls: ['https://example.com/a'] },
      stubOptions(),
    );
    expect(fetchTimeoutMsg).toMatch(/^web_fetch failed:/);
    expect(fetchTimeoutMsg).not.toContain('internal.exa.local');
  });
});

describe('agentInstructions web search block', () => {
  it('renders WEB_SEARCH_INSTRUCTIONS in botPrefix when hasWebSearch is true and omits it otherwise', () => {
    const withWeb = agentInstructions({ hasWebSearch: true });
    expect(withWeb).toContain(WEB_SEARCH_INSTRUCTIONS);
    expect(withWeb).toContain('web_search');
    expect(withWeb).toContain('web_fetch');
    expect(withWeb).toContain('[Source Title](url)');
    expect(withWeb).toMatch(/screenshot/i);
    expect(withWeb).toMatch(/sign-in/i);

    const blocks = agentInstructionBlocks({ hasWebSearch: true });
    expect(blocks.botPrefix).toContain(WEB_SEARCH_INSTRUCTIONS);
    expect(blocks.sharedPrefix).not.toContain(WEB_SEARCH_INSTRUCTIONS);

    const withoutWebFalse = agentInstructions({ hasWebSearch: false });
    expect(withoutWebFalse).not.toContain(WEB_SEARCH_INSTRUCTIONS);

    const withoutWebDefault = agentInstructions({});
    expect(withoutWebDefault).not.toContain(WEB_SEARCH_INSTRUCTIONS);
  });
});

describe('assembleTurn web search integration', () => {
  function makeServices(webSearch?: WebSearchService): TurnAssemblyServices {
    const prisma: Record<string, unknown> = {
      bot: { findMany: vi.fn().mockResolvedValue([]) },
      agentTurn: { findFirst: vi.fn().mockResolvedValue({ resumesRunId: null }) },
      runInterrupt: { findMany: vi.fn().mockResolvedValue([]) },
      toolDispatch: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: 'dispatch-1' }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    prisma['$transaction'] = vi.fn(async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma));
    return {
      prisma,
      tools: new ToolRegistry(),
      plugins: {
        toolsForBot: vi.fn().mockResolvedValue(NO_PLUGIN_TOOLS),
      },
      computers: {},
      browsers: {},
      sessions: {},
      identities: {},
      seats: {},
      policyState: {
        read: vi.fn().mockResolvedValue({
          snapshot: {
            mode: 'AUTO',
            rules: [],
            grantRevision: 'a'.repeat(64),
            grantValid: true,
            seat: { identity: null, origin: null },
            resourceRevision: null,
          },
        }),
      },
      approvalHub: {},
      ...(webSearch === undefined ? {} : { webSearch }),
    } as unknown as TurnAssemblyServices;
  }

  function makeInput(loggerWarn = vi.fn(), deferTools = true) {
    return {
      userId: 'user-1',
      bot: {
        id: 'bot-1',
        name: 'Researcher',
        role: 'Analyst',
        modelId: 'default',
        systemPrompt: 'Research accurately.',
        autoReviewRules: [],
        approvalMode: 'AUTO',
        sandboxId: null,
        group: null,
      } as TurnBot,
      threadId: 'conv-1',
      runId: 'run-1',
      trigger: { id: 'msg-1', chainId: null, hopCount: 0 },
      attachmentHost: () => Promise.resolve('msg-1'),
      logger: { warn: loggerWarn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
      signal: new AbortController().signal,
      deferTools,
    };
  }

  it('registers web_search and web_fetch as eager tools and accumulates readWebSources when available', async () => {
    expect(EAGER_CORE_TOOLS.has('web_search')).toBe(true);
    expect(EAGER_CORE_TOOLS.has('web_fetch')).toBe(true);

    const sourceA: WebSource = {
      url: 'https://example.com/report',
      title: 'Market Report',
      domain: 'example.com',
      publishedDate: '2026-12-10',
    };
    const webSearch = {
      isAvailable: vi.fn().mockResolvedValue(true),
      search: vi.fn().mockResolvedValue({
        query: 'market report',
        results: [
          {
            title: sourceA.title,
            url: sourceA.url,
            domain: sourceA.domain,
            publishedDate: sourceA.publishedDate,
            highlights: ['Growth was 22%.'],
          },
        ],
        sources: [sourceA],
        costMicroUsd: 7_000,
      }),
      fetch: vi.fn(),
    } as unknown as WebSearchService;

    const assembled = await assembleTurn(makeServices(webSearch), makeInput());

    expect(assembled.resolvedTools.toolSet['web_search']).toBeDefined();
    expect(assembled.resolvedTools.toolSet['web_fetch']).toBeDefined();
    expect(assembled.lazyToolNames.has('web_search')).toBe(false);
    expect(assembled.lazyToolNames.has('web_fetch')).toBe(false);
    expect(assembled.instructions.hasWebSearch).toBe(true);
    expect(assembled.readWebSources()).toEqual([]);

    // Verify RunExecutionState exposes readWebSources in billingProgress once populated.
    const state = new RunExecutionState({
      model: { userId: 'user-1', modelRef: 'default' },
      botId: 'bot-1',
      threadId: 'conv-1',
      runId: 'run-1',
      triggerMessageId: 'msg-1',
      instructions: assembled.instructions,
      tools: assembled.resolvedTools.toolSet,
      policy: {
        decide: vi.fn(),
        prompt: vi.fn(),
        restore: vi.fn(),
      },
      readWebSources: assembled.readWebSources,
    } as unknown as ExecutionRequest);
    expect(state.billingProgress()).toEqual({});

    // Decide + execute the assembled web_search tool through policy and confirm
    // sources flow into assembled.readWebSources() and state.billingProgress().
    const decision = await assembled.policy.decide({
      toolCall: {
        toolName: 'web_search',
        input: { query: 'market report' },
        toolCallId: 'call-1',
      },
    });
    expect(decision).toBe('not-applicable');
    await assembled.resolvedTools.toolSet['web_search']?.execute?.(
      { query: 'market report' },
      stubOptions(),
    );
    expect(assembled.readWebSources()).toEqual([sourceA]);
    expect(state.billingProgress()).toEqual({ webSources: [sourceA] });

    // Verify secret masking metadata on resolvedTools.
    expect(assembled.resolvedTools.behaviorOf('web_search')?.forbidSecretResolution).toBe(true);
    expect(assembled.resolvedTools.behaviorOf('web_fetch')?.forbidSecretResolution).toBe(true);
  });

  it('omits web_search and web_fetch when webSearch.isAvailable returns false', async () => {
    const webSearch = {
      isAvailable: vi.fn().mockResolvedValue(false),
      search: vi.fn(),
      fetch: vi.fn(),
    } as unknown as WebSearchService;

    const assembled = await assembleTurn(makeServices(webSearch), makeInput());

    expect(assembled.resolvedTools.toolSet['web_search']).toBeUndefined();
    expect(assembled.resolvedTools.toolSet['web_fetch']).toBeUndefined();
    expect(assembled.instructions.hasWebSearch).toBeUndefined();
    expect(assembled.readWebSources()).toEqual([]);
  });

  it('degrades safely to false with a warning when webSearch.isAvailable rejects', async () => {
    const warn = vi.fn();
    const webSearch = {
      isAvailable: vi.fn().mockRejectedValue(new Error('db unreachable')),
      search: vi.fn(),
      fetch: vi.fn(),
    } as unknown as WebSearchService;

    const assembled = await assembleTurn(makeServices(webSearch), makeInput(warn));

    expect(assembled.resolvedTools.toolSet['web_search']).toBeUndefined();
    expect(assembled.resolvedTools.toolSet['web_fetch']).toBeUndefined();
    expect(assembled.instructions.hasWebSearch).toBeUndefined();
    expect(warn).toHaveBeenCalledWith('turn.web_search.unavailable', {
      detail: 'db unreachable',
    });
  });
});
