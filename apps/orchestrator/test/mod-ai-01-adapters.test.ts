/**
 * MOD-AI-01 (D-167) — each provider's TanStack adapter, built the way the
 * product builds it, against its API's own wire format on a loopback stub.
 *
 * One table of cases runs for OpenAI (Responses), Anthropic (Messages),
 * OpenRouter and an OpenAI-compatible custom endpoint: text, a tool round,
 * reasoning, an image, a cancel, and the provider errors a person is told
 * about. What is not supported is said in the table, not skipped silently.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  chat,
  toSpecTokenUsage,
  toolDefinition,
  type ModelMessage,
  type StreamChunk,
} from '@tanstack/ai';
import { z } from 'zod';
import { providerCompaction } from '../src/agent/execution/context-compaction.js';
import { ToolCallIds } from '../src/agent/execution/tool-call-ids.js';
import {
  promptCacheOption,
  promptCacheTail,
  EPHEMERAL_CACHE,
  sendsCacheBreakpoints,
} from '../src/agent/execution/prompt-cache.js';
import { normalizeRunError } from '../src/models/normalize-error.js';
import { reasoningChatOptions, type ReasoningConstraints } from '../src/models/reasoning-policy.js';
import { buildTextAdapter, type TextAdapterDeps } from '../src/models/tanstack/text-adapter.js';
import { normalizeUsage, type NormalizedUsage } from '../src/models/tanstack/usage.js';
import type { ProviderBinding } from '../src/models/provider-factory.js';
import { startProviderStub, type ProviderStub } from './fixtures/mod-ai-01/provider-stub.js';
import {
  anthropicMessages,
  chatCompletions,
  openaiResponses,
  type Usage,
  type Wire,
} from './fixtures/mod-ai-01/wire.js';

const KEY = 'sk-test-0123456789abcdef-NEVER-LEAK';
const USAGE: Usage = { fresh: 100, cacheWrite: 200, cacheRead: 300, output: 5 };
/** A 1×1 PNG. */
const PIXEL =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PUBLIC_IP = async () => ['93.184.216.34'];

type Kind = 'openai' | 'anthropic' | 'openrouter' | 'custom';

type Case = {
  readonly kind: Kind;
  readonly wire: Wire;
  /** Where the adapter sends a chat request. */
  readonly path: string;
  readonly model: string;
  /** What D-009(3) says this usage is: all input, with the cache as parts of it. */
  readonly usage: NormalizedUsage;
  /** How the key reaches the provider. */
  readonly auth: (headers: Record<string, unknown>) => unknown;
  /** The provider's own error body for a status. */
  readonly errorBody: (status: number) => unknown;
};

const CASES: readonly Case[] = [
  {
    kind: 'openai',
    wire: openaiResponses,
    path: '/v1/responses',
    model: 'gpt-4.1-mini',
    // OpenAI has no cache writes; a cached read is inside its input count.
    usage: { inputTokens: 400, outputTokens: 5, cachedInputTokens: 300, cacheCreationTokens: 0 },
    auth: (h) => h['authorization'],
    errorBody: (status) => ({
      error: { message: `vendor says ${status}`, type: 'requests', code: null },
    }),
  },
  {
    kind: 'anthropic',
    wire: anthropicMessages,
    // The adapter calls the SDK's beta Messages client.
    path: '/v1/messages?beta=true',
    model: 'claude-sonnet-4-5',
    // fresh 100 + written 200 + read 300 is 600 input, not Anthropic's 100.
    usage: { inputTokens: 600, outputTokens: 5, cachedInputTokens: 300, cacheCreationTokens: 200 },
    auth: (h) => h['x-api-key'],
    errorBody: (status) => ({
      type: 'error',
      error: {
        type: status === 429 ? 'rate_limit_error' : 'authentication_error',
        message: `vendor says ${status}`,
      },
    }),
  },
  {
    kind: 'openrouter',
    wire: chatCompletions,
    path: '/api/v1/chat/completions',
    model: 'z-ai/glm-5.3-flash',
    usage: { inputTokens: 600, outputTokens: 5, cachedInputTokens: 300, cacheCreationTokens: 200 },
    auth: (h) => h['authorization'],
    errorBody: (status) => ({ error: { code: status, message: `vendor says ${status}` } }),
  },
  {
    kind: 'custom',
    wire: chatCompletions,
    path: '/v1/chat/completions',
    model: 'local-model',
    usage: { inputTokens: 600, outputTokens: 5, cachedInputTokens: 300, cacheCreationTokens: 200 },
    auth: (h) => h['authorization'],
    errorBody: (status) => ({ error: { message: `vendor says ${status}`, type: 'server' } }),
  },
];

let stub: ProviderStub;

beforeAll(async () => {
  stub = await startProviderStub();
});
afterEach(() => {
  stub.requests.length = 0;
});
afterAll(async () => {
  await stub.close();
});

function build(c: Case, overrides: Partial<ProviderBinding> = {}, deps: TextAdapterDeps = {}) {
  const binding: ProviderBinding = {
    kind: c.kind,
    apiKey: KEY,
    endpoint: c.kind === 'custom' ? 'https://custom.test/v1' : null,
    upstreamModelId: c.model,
    ...overrides,
  };
  const transport: TextAdapterDeps =
    c.kind === 'custom'
      ? {
          resolve: PUBLIC_IP,
          // The guard checks the name the user configured; the stub stands in
          // for the server it resolves to.
          fetch: (input, init) =>
            fetch(
              String(input instanceof Request ? input.url : input).replace(
                'https://custom.test',
                stub.origin,
              ),
              init,
            ),
        }
      : {
          baseURL:
            c.kind === 'openrouter'
              ? `${stub.origin}/api/v1`
              : c.kind === 'openai'
                ? `${stub.origin}/v1`
                : stub.origin,
        };
  return buildTextAdapter(binding, { ...transport, ...deps });
}

async function run(
  c: Case,
  messages: ModelMessage[],
  options: {
    tools?: Parameters<typeof chat>[0]['tools'];
    abortOn?: (chunk: StreamChunk) => boolean;
    build?: ReturnType<typeof build>;
  } = {},
): Promise<StreamChunk[]> {
  const built = options.build ?? build(c);
  const abort = new AbortController();
  const chunks: StreamChunk[] = [];
  for await (const chunk of chat({
    adapter: built.adapter,
    messages,
    threadId: 'thread',
    runId: 'run',
    ...(options.tools === undefined ? {} : { tools: options.tools }),
    abortController: abort,
  })) {
    chunks.push(chunk);
    if (options.abortOn?.(chunk) === true) abort.abort();
  }
  return chunks;
}

const text = (chunks: StreamChunk[]) =>
  chunks.flatMap((c) => (c.type === 'TEXT_MESSAGE_CONTENT' ? [c.delta] : [])).join('');

const finished = (chunks: StreamChunk[]) =>
  chunks.filter(
    (c): c is Extract<StreamChunk, { type: 'RUN_FINISHED' }> => c.type === 'RUN_FINISHED',
  );

const errors = (chunks: StreamChunk[]) =>
  chunks.filter((c): c is Extract<StreamChunk, { type: 'RUN_ERROR' }> => c.type === 'RUN_ERROR');

const ask = (content: ModelMessage['content']): ModelMessage[] => [{ role: 'user', content }];

describe.each(CASES)('MOD-AI-01 $kind adapter', (c) => {
  it('streams text, and reads its usage as all input with the cache as parts', async () => {
    stub.answer({ kind: 'sse', frames: c.wire.text(['Hel', 'lo'], USAGE) });
    const chunks = await run(c, ask('Say hello.'));

    expect(errors(chunks)).toEqual([]);
    expect(text(chunks)).toBe('Hello');
    expect(normalizeUsage(finished(chunks).at(-1)?.usage)).toEqual(c.usage);
    const request = stub.requests[0];
    expect(request?.path).toBe(c.path);
    expect(JSON.stringify(c.auth(request?.headers ?? {}))).toContain(KEY);
    expect(request?.body).toMatchObject({ model: c.model, stream: true });
    // The key reaches the provider and nothing else.
    expect(JSON.stringify(chunks)).not.toContain(KEY);
  });

  it('runs a tool round: the call, its result sent back, and the answer', async () => {
    const calls: unknown[] = [];
    const weather = toolDefinition({
      name: 'get_weather',
      description: 'The weather in a city.',
      inputSchema: z.object({ city: z.string() }),
    }).server((args) => {
      calls.push(args);
      return Promise.resolve({ sky: 'sunny-and-mild' });
    });
    stub.answer(
      { kind: 'sse', frames: c.wire.toolCall('get_weather', '{"city":"Paris"}', USAGE) },
      { kind: 'sse', frames: c.wire.text(['Sunny.'], USAGE) },
    );

    const chunks = await run(c, ask('Weather in Paris?'), { tools: [weather] });

    expect(errors(chunks)).toEqual([]);
    expect(calls).toEqual([{ city: 'Paris' }]);
    expect(text(chunks)).toBe('Sunny.');
    expect(stub.requests).toHaveLength(2);
    // The first request offered the tool; the second carried its result back.
    expect(JSON.stringify(stub.requests[0]?.body)).toContain('get_weather');
    expect(JSON.stringify(stub.requests[1]?.body)).toContain('sunny-and-mild');
  });

  it('streams reasoning apart from the answer', async () => {
    stub.answer({ kind: 'sse', frames: c.wire.reasoning('Paris is in France.', 'France.', USAGE) });
    const chunks = await run(c, ask('Where is Paris?'));

    expect(errors(chunks)).toEqual([]);
    expect(text(chunks)).toBe('France.');
    const reasoning = chunks
      .flatMap((chunk) =>
        chunk.type === 'REASONING_MESSAGE_CONTENT' || chunk.type === 'STEP_FINISHED'
          ? [JSON.stringify(chunk)]
          : [],
      )
      .join('');
    expect(reasoning).toContain('Paris is in France.');
  });

  it('sends an image the user attached', async () => {
    stub.answer({ kind: 'sse', frames: c.wire.text(['A pixel.'], USAGE) });
    const chunks = await run(
      c,
      ask([
        { type: 'text', content: 'What is this?' },
        { type: 'image', source: { type: 'data', value: PIXEL, mimeType: 'image/png' } },
      ]),
    );

    expect(errors(chunks)).toEqual([]);
    expect(JSON.stringify(stub.requests[0]?.body)).toContain(PIXEL);
  });

  it('stops the request when the turn is cancelled', async () => {
    const frames = c.wire.text(['Once ', 'upon'], USAGE);
    // Everything up to the first text delta, then the connection is held.
    const firstText = frames.findIndex((f) => f.includes('Once'));
    stub.answer({ kind: 'hang', frames: frames.slice(0, firstText + 1) });

    const chunks = await run(c, ask('Tell me a long story.'), {
      abortOn: (chunk) => chunk.type === 'TEXT_MESSAGE_CONTENT',
    });

    await expect(
      Promise.race([
        stub.closed.then(() => 'closed'),
        new Promise((resolve) => setTimeout(() => resolve('still open'), 2_000)),
      ]),
    ).resolves.toBe('closed');
    expect(text(chunks)).toBe('Once ');
    expect(stub.requests).toHaveLength(1);
  });

  it.each([
    [429, 'RATE_LIMITED'],
    [401, 'AUTH_FAILED'],
  ] as const)('reports a %i as %s, with no vendor text and no key', async (status, code) => {
    stub.answer({ kind: 'error', status, body: c.errorBody(status) });
    const chunks = await run(c, ask('hello'), {
      build: build(c, {}, {}),
    });

    const failure = errors(chunks)[0];
    expect(failure).toBeDefined();
    const normalized = normalizeRunError({ message: failure?.message, code: failure?.code });
    expect(normalized.code).toBe(code);
    expect(normalized.message).not.toContain('vendor says');
    expect(JSON.stringify(chunks)).not.toContain(KEY);
  });
});

describe.each(CASES.filter((c) => c.kind === 'openrouter' || c.kind === 'custom'))(
  'MOD-AI-01 $kind runs a call DeepSeek wrote as text',
  (c) => {
    it('runs it, shows none of the markup, and sends the model a call and its result', async () => {
      const calls: unknown[] = [];
      const update = toolDefinition({
        name: 'task_update',
        description: 'Update a task.',
        inputSchema: z.object({ taskId: z.string(), status: z.string() }),
      }).server((args) => {
        calls.push(args);
        return Promise.resolve({ updated: 'task-row-updated' });
      });
      const markup =
        '<｜DSML｜ invoke name="task_update">\n' +
        '<｜DSML｜ parameter name="taskId" string="true">cmx123</｜DSML｜ parameter>\n' +
        '<｜DSML｜ parameter name="status" string="true">DONE</｜DSML｜ parameter>\n' +
        '</｜DSML｜ invoke>';
      const pieces = ['Marking it done. ', ...(markup.match(/[\s\S]{1,7}/g) ?? [])];
      stub.answer(
        { kind: 'sse', frames: c.wire.text(pieces, USAGE) },
        { kind: 'sse', frames: c.wire.text(['Done.'], USAGE) },
      );

      const chunks = await run(c, ask('Mark cmx123 done.'), { tools: [update] });

      expect(errors(chunks)).toEqual([]);
      expect(calls).toEqual([{ taskId: 'cmx123', status: 'DONE' }]);
      expect(text(chunks)).toBe('Marking it done. Done.');
      expect(JSON.stringify(chunks)).not.toContain('DSML');
      expect(stub.requests).toHaveLength(2);
      // The model's own history holds a call and its result, not the markup it wrote.
      const second = stub.requests[1]?.body as { messages?: unknown[] } | undefined;
      expect(JSON.stringify(second)).not.toContain('DSML');
      const history = second?.messages ?? [];
      const call = history.find(
        (
          m,
        ): m is {
          tool_calls: Array<{ id: string; function: { name: string; arguments: string } }>;
        } => typeof m === 'object' && m !== null && 'tool_calls' in m,
      );
      expect(
        call?.tool_calls.map((t) => [t.function.name, JSON.parse(t.function.arguments)]),
      ).toEqual([['task_update', { taskId: 'cmx123', status: 'DONE' }]]);
      expect(history).toContainEqual(
        expect.objectContaining({
          role: 'tool',
          tool_call_id: call?.tool_calls[0]?.id,
          content: expect.stringContaining('task-row-updated'),
        }),
      );
    });

    it('leaves markup alone when the request declared no tools', async () => {
      const markup = '<｜DSML｜ invoke name="task_update"></｜DSML｜ invoke>';
      stub.answer({ kind: 'sse', frames: c.wire.text([markup], USAGE) });
      const chunks = await run(c, ask('hello'));
      expect(text(chunks)).toBe(markup);
      expect(stub.requests).toHaveLength(1);
    });
  },
);

describe('MOD-AI-01 an OpenRouter failure keeps its status', () => {
  const openrouter = CASES.find((c) => c.kind === 'openrouter');
  if (openrouter === undefined) throw new Error('fixture');

  // OpenRouter's wording when the upstream it routed to refused: the status
  // is the only part of the answer that says what happened.
  it('reports an upstream 429 as RATE_LIMITED, not UNKNOWN', async () => {
    stub.answer({
      kind: 'error',
      status: 429,
      body: {
        error: {
          code: 429,
          message: 'Provider returned error',
          metadata: { provider_name: 'Google', raw: 'temporarily rate-limited upstream' },
        },
      },
    });
    const chunks = await run(openrouter, ask('hello'));
    const failure = errors(chunks)[0];
    expect(failure?.code).toBe('429');
    // What the run's error hook is given: the message and the code, nothing else.
    expect(normalizeRunError({ message: failure?.message, code: failure?.code }).code).toBe(
      'RATE_LIMITED',
    );
  });
});

describe('MOD-AI-01 a custom endpoint is guarded (D-085)', () => {
  const custom = CASES.find((c) => c.kind === 'custom');
  if (custom === undefined) throw new Error('fixture');

  it('refuses an endpoint that resolves to a private address, before any request', async () => {
    const chunks = await run(custom, ask('hello'), {
      build: build(custom, {}, { resolve: async () => ['10.0.0.5'] }),
    });
    expect(errors(chunks)).toHaveLength(1);
    expect(stub.requests).toHaveLength(0);
  });

  it('refuses a plaintext endpoint, so the key never crosses the wire in the clear', async () => {
    const chunks = await run(custom, ask('hello'), {
      build: build(custom, { endpoint: 'http://custom.test/v1' }),
    });
    expect(errors(chunks)).toHaveLength(1);
    expect(stub.requests).toHaveLength(0);
  });

  it('does not follow a redirect', async () => {
    stub.answer({ kind: 'redirect', status: 307, location: '/elsewhere' });
    const chunks = await run(custom, ask('hello'));
    expect(errors(chunks)).toHaveLength(1);
    expect(stub.requests.length).toBeGreaterThan(0);
    expect(stub.requests.every((request) => request.path === '/v1/chat/completions')).toBe(true);
  });

  it('refuses a binding with no endpoint rather than defaulting to OpenAI', () => {
    expect(() => build(custom, { endpoint: null })).toThrow(/needs an endpoint/);
  });
});

describe('MOD-AI-01 a dynamic model id is checked at runtime', () => {
  const openrouter = CASES.find((c) => c.kind === 'openrouter');
  if (openrouter === undefined) throw new Error('fixture');

  it('accepts a model the adapter package has never heard of', () => {
    expect(() =>
      build(openrouter, { upstreamModelId: 'vendor/model-from-next-week' }),
    ).not.toThrow();
  });

  it.each(['', 'model with spaces', 'a'.repeat(201), 'x\ny'])('refuses %j', (id) => {
    expect(() => build(openrouter, { upstreamModelId: id })).toThrow(/not a model id/);
  });

  it('refuses an included model, which only the billing module builds', () => {
    expect(() => build(openrouter, { kind: 'crewaid' })).toThrow(/IncludedModels/);
  });

  it('refuses a Fish Audio speech key, which is not a model provider', () => {
    expect(() => build(openrouter, { kind: 'fish' })).toThrow(/voice key, not a model provider/);
  });

  it('refuses an Exa web search key, which is not a model provider', () => {
    expect(() => build(openrouter, { kind: 'exa' })).toThrow(
      /web search key, not a model provider/,
    );
  });
});

describe.each(CASES.filter((c) => c.wire === chatCompletions))('$kind tool history', (c) => {
  it('sends one contiguous batch of real results even when summarization times out', async () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'Start' },
      {
        id: 'step',
        role: 'assistant',
        content: 'Checking',
        toolCalls: [
          { type: 'function', id: 'interrupted', function: { name: 'shell', arguments: '{}' } },
        ],
      },
      {
        id: 'step-segment-1',
        role: 'assistant',
        content: null,
        toolCalls: ['first', 'second'].map((id) => ({
          type: 'function',
          id,
          function: { name: 'shell', arguments: '{}' },
        })),
      },
      { role: 'tool', toolCallId: 'first', content: 'A'.repeat(20_000) },
      { role: 'user', content: 'A teammate sent an update' },
      { role: 'tool', toolCallId: 'second', content: 'Actual result' },
      { role: 'tool', toolCallId: 'unknown', content: 'Unmatched result' },
      { role: 'user', content: 'Status?' },
    ];
    const summarize = vi.fn().mockRejectedValue(new Error('summary call timed out'));
    stub.answer({ kind: 'sse', frames: c.wire.text(['Done'], USAGE) });
    for await (const chunk of chat({
      adapter: new ToolCallIds().wrap(build(c).adapter),
      messages,
      threadId: 'thread',
      middleware: [
        providerCompaction({ maxTokens: 1_000, summarize }),
        promptCacheTail({
          target: { kind: c.kind, upstreamModelId: c.model },
          readTail: () => ['Turn notice'],
        }),
      ],
    })) {
      expect(chunk.type).not.toBe('RUN_ERROR');
    }
    expect(summarize).toHaveBeenCalledOnce();
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]?.body).toMatchObject({
      messages: [
        { role: 'user', content: 'Start' },
        { role: 'assistant', tool_calls: [{ id: 'interrupted' }] },
        { role: 'tool', tool_call_id: 'interrupted', content: 'No result provided' },
        { role: 'assistant', tool_calls: [{ id: 'first' }, { id: 'second' }] },
        { role: 'tool', tool_call_id: 'first', content: expect.stringContaining('shortened') },
        { role: 'tool', tool_call_id: 'second', content: 'Actual result' },
        { role: 'user', content: 'A teammate sent an update' },
        { role: 'user', content: 'Status?' },
        { role: 'user', content: 'Turn notice' },
      ],
    });
  });
});

describe('prompt cache wire format', () => {
  async function cachedRequest(kind: Kind, key = 'bot_1', model?: string) {
    const c = CASES.find((entry) => entry.kind === kind)!;
    const target = { kind, upstreamModelId: model ?? c.model };
    stub.answer({ kind: 'sse', frames: c.wire.text(['ok'], USAGE) });
    // The SDK only sends a short-retention key to an OpenAI host. Route
    // that host to the loopback fixture below the adapter's host check.
    const transport = globalThis.fetch;
    const redirect =
      kind === 'openai'
        ? vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
            const url = new URL(input instanceof Request ? input.url : input);
            return transport(new URL(url.pathname, stub.origin), init);
          })
        : undefined;
    try {
      const built = build(
        { ...c, model: target.upstreamModelId },
        {},
        kind === 'openai' ? { baseURL: 'https://api.openai.com/v1' } : {},
      );
      for await (const chunk of chat({
        adapter: built.adapter,
        messages: ask('Stable history'),
        threadId: 'different-thread',
        systemPrompts: sendsCacheBreakpoints(target)
          ? [{ content: 'Stable prefix', metadata: { cache_control: EPHEMERAL_CACHE } }]
          : [],
        promptCache: promptCacheOption(key),
        middleware: [promptCacheTail({ target, readTail: () => ['Volatile tail'] })],
      })) {
        expect(chunk.type).not.toBe('RUN_ERROR');
      }
      return stub.requests.at(-1)?.body as Record<string, unknown>;
    } finally {
      redirect?.mockRestore();
    }
  }

  it('routes OpenAI requests by bot and leaves custom endpoints alone', async () => {
    expect(await cachedRequest('openai')).toMatchObject({ prompt_cache_key: 'bot_1' });
    const custom = await cachedRequest('custom');
    expect(custom).not.toHaveProperty('prompt_cache_key');
    expect(custom).not.toHaveProperty('session_id');
  });

  it('sends OpenRouter a bot session key bounded to 256 characters', async () => {
    expect(await cachedRequest('openrouter')).toMatchObject({ session_id: 'bot_1' });
    expect(await cachedRequest('openrouter', 'b'.repeat(300))).toMatchObject({
      session_id: 'b'.repeat(256),
    });
  });

  it.each([
    ['anthropic', 'claude-sonnet-4-5'],
    ['openrouter', 'anthropic/claude-sonnet-4.5'],
    ['openrouter', 'google/gemini-2.5-pro'],
  ] as const)(
    'keeps the prefix and rolling markers ahead of the tail on %s %s',
    async (kind, model) => {
      const body = await cachedRequest(kind, 'bot_1', model);
      const serialized = JSON.stringify(body);
      expect(serialized.match(/"cache_control"/g)).toHaveLength(2);
      const messages = body['messages'] as { content: unknown }[];
      // Anthropic coalesces adjacent user messages into one array of blocks.
      const blocks = messages.flatMap(({ content }) =>
        Array.isArray(content) ? content : [content],
      );
      expect(JSON.stringify(blocks.at(-2))).toContain('Stable history');
      expect(JSON.stringify(blocks.at(-2))).toContain('cache_control');
      expect(JSON.stringify(blocks.at(-1))).toContain('Volatile tail');
      expect(JSON.stringify(blocks.at(-1))).not.toContain('cache_control');
    },
  );
});

/**
 * D-245's reasoning effort, as each provider receives it. What the policy
 * returns is not enough: an adapter may drop an option it no longer reads
 * (the Anthropic adapter ignores `modelOptions.thinking` since 1.x), so the
 * request body the stub saw is what is checked.
 */
describe('MOD-AI-01 reasoning reaches the provider', () => {
  const thinking = { tools: true, vision: false, reasoning: true };

  async function requestBody(
    c: Case,
    turnKind: 'standard' | 'coding' | 'utility',
    override?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max',
    reasoningConstraints?: ReasoningConstraints,
  ): Promise<Record<string, unknown>> {
    stub.answer({ kind: 'sse', frames: c.wire.text(['ok'], USAGE) });
    const built = build(c);
    for await (const chunk of chat({
      adapter: built.adapter,
      messages: ask('Think, then answer.'),
      threadId: 'thread',
      ...reasoningChatOptions(
        {
          kind: built.kind,
          capabilities: thinking,
          ...(reasoningConstraints === undefined ? {} : { reasoningConstraints }),
        },
        turnKind,
        override,
      ),
    })) {
      void chunk;
    }
    return stub.requests.at(-1)?.body as Record<string, unknown>;
  }

  const byKind = (kind: Kind) => CASES.find((c) => c.kind === kind)!;

  it('sends Claude a thinking budget for budget models, adaptive thinking for effort models, and nothing when off', async () => {
    const claude = byKind('anthropic');
    expect((await requestBody(claude, 'standard'))['thinking']).toMatchObject({
      type: 'enabled',
      budget_tokens: 4_096,
    });
    expect((await requestBody(claude, 'coding'))['thinking']).toMatchObject({
      type: 'enabled',
      budget_tokens: 16_384,
    });
    expect((await requestBody(claude, 'standard', 'off'))['thinking']).toBeUndefined();

    // Desktop-suggested 5.5 models use adaptive thinking + effort rather than a token budget.
    const adaptive = { ...claude, model: 'claude-sonnet-5-5' };
    const adaptiveBody = await requestBody(adaptive, 'coding');
    expect(adaptiveBody['thinking']).toMatchObject({
      type: 'adaptive',
      display: 'omitted',
    });
    expect(adaptiveBody['output_config']).toEqual({ effort: 'high' });
  });

  it('sends OpenAI an effort, and keeps its default when it is off', async () => {
    const openai = byKind('openai');
    expect((await requestBody(openai, 'coding'))['reasoning']).toEqual({ effort: 'high' });
    expect((await requestBody(openai, 'standard', 'off'))['reasoning']).toBeUndefined();
  });

  it('sends OpenRouter an effort, and switches it off explicitly', async () => {
    const openrouter = byKind('openrouter');
    expect((await requestBody(openrouter, 'standard'))['reasoning']).toEqual({ effort: 'medium' });
    expect(
      (await requestBody({ ...openrouter, model: 'deepseek/deepseek-v4.1-flash-1214' }, 'utility'))[
        'reasoning'
      ],
    ).toEqual({ effort: 'none' });
    expect(
      (
        await requestBody(openrouter, 'utility', undefined, {
          mandatory: true,
          supportedEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
        })
      )['reasoning'],
    ).toEqual({ effort: 'minimal' });
    expect((await requestBody(openrouter, 'standard', 'off'))['reasoning']).toEqual({
      effort: 'none',
    });
  });

  it('respects a bot’s low override on standard OpenRouter turns', async () => {
    const body = await requestBody(byKind('openrouter'), 'standard', 'low');
    expect(body['reasoning']).toEqual({ effort: 'low' });
  });

  it('sends a custom endpoint no reasoning field', async () => {
    const body = await requestBody(byKind('custom'), 'coding');
    expect(body['reasoning']).toBeUndefined();
    expect(body['reasoning_effort']).toBeUndefined();
  });

  it('sends a custom endpoint reasoning_effort when supportedEfforts are declared', async () => {
    const custom = byKind('custom');
    const constraints: ReasoningConstraints = {
      mandatory: true,
      supportedEfforts: ['low', 'medium', 'high'],
    };
    const codingBody = await requestBody(custom, 'coding', undefined, constraints);
    expect(codingBody['reasoning']).toBeUndefined();
    expect(codingBody['reasoning_effort']).toBe('high');

    const utilityBody = await requestBody(custom, 'utility', undefined, constraints);
    expect(utilityBody['reasoning']).toBeUndefined();
    expect(utilityBody['reasoning_effort']).toBe('low');
  });
});

describe('MOD-AI-01 usage', () => {
  it('reads the AG-UI spec form a run event takes on the wire', () => {
    const { usage } = toSpecTokenUsage({ promptTokens: 40, completionTokens: 6, totalTokens: 46 });
    expect(normalizeUsage(usage)).toMatchObject({ inputTokens: 40, outputTokens: 6 });
  });

  it('keeps unknown apart from zero', () => {
    expect(normalizeUsage(undefined)).toBeNull();
    expect(normalizeUsage({ promptTokens: 0, completionTokens: 0, totalTokens: 0 })).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
    });
  });

  it('does not add cached or cache-write tokens onto promptTokens (already included in 1.x)', () => {
    expect(
      normalizeUsage({
        promptTokens: 600,
        completionTokens: 5,
        totalTokens: 605,
        promptTokensDetails: { cachedTokens: 300, cacheWriteTokens: 200 },
      }),
    ).toEqual({
      inputTokens: 600,
      outputTokens: 5,
      cachedInputTokens: 300,
      cacheCreationTokens: 200,
    });
  });
});

/**
 * @skip-reason: @slow on demand — spends real tokens; needs a provider key.
 * The same adapter against the real provider: a text answer and one
 * tool round, with usage read through the same normalization.
 *
 *   MOD_AI01_LIVE=openrouter:z-ai/glm-5.3-flash EVAL_API_KEY_OPENROUTER=… \
 *   pnpm --filter @crewaid/orchestrator exec vitest run test/mod-ai-01-adapters.test.ts -t live
 */
const LIVE = process.env['MOD_AI01_LIVE'] ?? '';
describe.skipIf(LIVE === '')('MOD-AI-01 live provider', () => {
  const separator = LIVE.indexOf(':');
  const kind = LIVE.slice(0, separator) as Kind;
  const binding: ProviderBinding = {
    kind,
    apiKey: process.env[`EVAL_API_KEY_${kind.toUpperCase()}`] ?? '',
    endpoint: null,
    upstreamModelId: LIVE.slice(separator + 1),
  };

  it('answers live, and runs a tool round live', async () => {
    const built = buildTextAdapter(binding);
    const live = { ...CASES[0]!, kind };
    const answer = await run(live, ask('Reply with exactly the word: ready'), { build: built });
    expect(errors(answer)).toEqual([]);
    expect(text(answer).toLowerCase()).toContain('ready');
    expect(normalizeUsage(finished(answer).at(-1)?.usage)?.inputTokens).toBeGreaterThan(0);

    const calls: unknown[] = [];
    const weather = toolDefinition({
      name: 'get_weather',
      description: 'The current weather in a city. Always call this for weather questions.',
      inputSchema: z.object({ city: z.string() }),
    }).server((args) => {
      calls.push(args);
      return Promise.resolve({ sky: 'sunny', celsius: 21 });
    });
    const round = await run(live, ask('What is the weather in Paris right now?'), {
      build: built,
      tools: [weather],
    });
    expect(errors(round)).toEqual([]);
    expect(calls.length).toBeGreaterThan(0);
    expect(text(round)).toMatch(/21|sunny/i);
  }, 120_000);
});
