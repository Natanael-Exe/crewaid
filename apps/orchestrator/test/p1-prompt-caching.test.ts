import type { ChatMiddleware, ModelMessage, SystemPrompt } from '@tanstack/ai';
import { AnthropicTextAdapter } from '@tanstack/ai-anthropic';
import { describe, expect, it } from 'vitest';

import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';
import { PrivacyVault } from '../src/agent/execution/privacy-vault.js';
import {
  cacheProviderOptions,
  promptCacheTail,
  sendsCacheBreakpoints,
  withCacheBreakpoint,
} from '../src/agent/execution/prompt-cache.js';
import {
  executionSystemPrompts,
  providerContext,
} from '../src/agent/execution/provider-context.js';
import { pluginArgumentValidator } from '../src/agent/policy/validate-arguments.js';
import { buildMemoryBlock, type MemoryReader } from '../src/agent/turn-memory.js';
import { capDescription, listing, type CatalogueEntry } from '../src/mcp/mcp-indirect-tools.js';
import { isReadOnlyTool } from '../src/mcp/mcp-readonly.js';
import type { McpToolDescriptor } from '../src/mcp/mcp-tools.js';
import type { MemorySearchHit } from '../src/memory/memory.service.js';
import { buildTextAdapter } from '../src/models/tanstack/text-adapter.js';

/**
 * PR 1.1 — the prompt is cache-shaped.
 *
 * A provider caches the bytes up to a breakpoint. Everything here pins one of
 * the ways those bytes used to move between two calls that should have
 * shared them: memory found for this turn sitting above the history, a
 * PrivacyVault number shifted by that memory, no breakpoint on the history at
 * all, OpenRouter's Claude and Gemini never marked, OpenAI never told which
 * requests share a prefix.
 */

const EPHEMERAL = { type: 'ephemeral' } as const;
const TAIL = 'From your memory, possibly relevant to what was just said:';

const ctx = { phase: 'beforeModel' } as Parameters<NonNullable<ChatMiddleware['onConfig']>>[0];

async function runOnConfig(
  middleware: readonly ChatMiddleware[],
  messages: ModelMessage[],
): Promise<ModelMessage[]> {
  let config = { messages, systemPrompts: [], tools: [] } as Parameters<
    NonNullable<ChatMiddleware['onConfig']>
  >[1];
  for (const mw of middleware) {
    const result = await mw.onConfig?.(ctx, config);
    if (result !== undefined && result !== null) config = { ...config, ...result };
  }
  return config.providerMessages ?? config.messages;
}

/** The Anthropic request the real adapter would send, flattened to (role, block) pairs. */
function anthropicBlocks(messages: ModelMessage[]): string[] {
  const adapter = new AnthropicTextAdapter({ apiKey: 'test' }, 'claude-haiku-4-5');
  const mapper = adapter as unknown as {
    mapCommonOptionsToAnthropic(
      options: object,
      flags: { stream: boolean },
    ): { messages: { role: string; content: unknown }[] };
  };
  const request = mapper.mapCommonOptionsToAnthropic(
    { model: 'claude-haiku-4-5', messages, systemPrompts: [], tools: [] },
    { stream: true },
  );
  return request.messages.flatMap((message) =>
    (Array.isArray(message.content)
      ? (message.content as unknown[])
      : [{ type: 'text', text: message.content }]
    ).map((block) => `${message.role}:${JSON.stringify(block)}`),
  );
}

const withoutMarkers = (block: string): string =>
  block.replace(/,?"cache_control":\{"type":"ephemeral"\}/g, '').replace(/,?"metadata":\{\}/g, '');

const user = (id: string, content: string): ModelMessage => ({ id, role: 'user', content });
const call = (id: string): ModelMessage => ({
  role: 'assistant',
  content: '',
  toolCalls: [{ id, type: 'function', function: { name: 'fs_read', arguments: '{"path":"a"}' } }],
});
const result = (id: string, content: string): ModelMessage => ({
  role: 'tool',
  toolCallId: id,
  content,
});

describe('PR 1.1 — system prompt breakpoints by provider', () => {
  const request = {
    instructions: {
      botPrompt: 'You are Clara.',
      memory: 'What you already know:\n\n<memory>\n- a standing fact\n</memory>',
    },
  } as ExecutionRequest;

  it('marks the static prefix for Claude and Gemini behind OpenRouter', () => {
    for (const id of ['anthropic/claude-haiku-4.5', 'google/gemini-2.5-pro']) {
      const [prefix] = executionSystemPrompts(request, 'openrouter', undefined, id);
      expect(prefix, id).toMatchObject({ metadata: { cache_control: EPHEMERAL } });
    }
  });

  it('sends one plain prompt to OpenRouter models that cache on their own', () => {
    const prompts: SystemPrompt[] = executionSystemPrompts(
      request,
      'openrouter',
      undefined,
      'openai/gpt-5',
    );
    expect(prompts.every((prompt) => typeof prompt === 'string')).toBe(true);
  });

  it('knows which targets take explicit breakpoints', () => {
    expect(sendsCacheBreakpoints({ kind: 'anthropic', upstreamModelId: 'claude-haiku-4-5' })).toBe(
      true,
    );
    expect(
      sendsCacheBreakpoints({ kind: 'openrouter', upstreamModelId: 'anthropic/claude-haiku-4.5' }),
    ).toBe(true);
    expect(sendsCacheBreakpoints({ kind: 'openrouter', upstreamModelId: 'openai/gpt-5' })).toBe(
      false,
    );
    expect(sendsCacheBreakpoints({ kind: 'openai', upstreamModelId: 'gpt-5' })).toBe(false);
    expect(sendsCacheBreakpoints({ kind: 'custom', upstreamModelId: 'llama' })).toBe(false);
  });
});

describe('PR 1.1 — OpenAI is told which requests share a prefix', () => {
  it('keys OpenAI requests by bot and leaves every other provider alone', () => {
    expect(cacheProviderOptions({ kind: 'openai', upstreamModelId: 'gpt-5' }, 'bot_1')).toEqual({
      prompt_cache_key: 'bot_1',
    });
    for (const kind of ['anthropic', 'openrouter', 'custom'] as const) {
      expect(cacheProviderOptions({ kind, upstreamModelId: 'm' }, 'bot_1'), kind).toBeUndefined();
    }
  });
});

describe('PR 1.1 — memory found for this turn leaves the system prompt', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  const row = (id: string, text: string, rank = 0.5): MemorySearchHit =>
    ({
      id,
      botId: 'bot_1',
      authorBotId: 'bot_1',
      kind: 'FACT',
      source: 'TOLD',
      status: 'ACTIVE',
      text,
      detail: null,
      confirmations: 1,
      createdAt: now,
      lastUsedAt: null,
      expiresAt: null,
      rank,
      sourceRef: null,
    }) as MemorySearchHit;
  const reader: MemoryReader = {
    candidatesForInjection: () => Promise.resolve([row('s1', 'The user prefers metric units.')]),
    search: (_user, _bot, query) =>
      Promise.resolve(
        query.includes('staging') ? [row('t1', 'Staging is staging.example.com.')] : [],
      ),
    namesFor: () => Promise.resolve(new Map()),
  };

  it('returns the standing block unchanged whatever the user just said', async () => {
    const quiet = await buildMemoryBlock(reader, 4_000, {
      userId: 'user_1',
      botId: 'bot_1',
      triggerContent: 'hello there',
    });
    const triggered = await buildMemoryBlock(reader, 4_000, {
      userId: 'user_1',
      botId: 'bot_1',
      triggerContent: 'deploy to staging',
    });
    expect(quiet?.standing).toBe(triggered?.standing);
    expect(quiet?.standing).toContain('The user prefers metric units.');
    expect(quiet?.triggered).toBeNull();
    expect(triggered?.triggered).toContain('Staging is staging.example.com.');
    expect(triggered?.triggered).toContain('<memory>');
    expect(triggered?.standing).not.toContain('Staging is staging.example.com.');
  });
});

describe('PR 1.1 — the rolling breakpoint and the turn tail', () => {
  const target = { kind: 'anthropic', upstreamModelId: 'claude-haiku-4-5' } as const;

  it('marks exactly the last message and normalizes text so a moved marker changes no bytes', () => {
    const marked = withCacheBreakpoint([user('u1', 'Find the bug'), call('c1'), result('c1', 'x')]);
    expect(marked[0]).toEqual({
      id: 'u1',
      role: 'user',
      content: [{ type: 'text', content: 'Find the bug' }],
    });
    expect(marked[2]).toEqual({
      role: 'tool',
      toolCallId: 'c1',
      content: [{ type: 'text', content: 'x', metadata: { cache_control: EPHEMERAL } }],
    });
    expect(JSON.stringify(marked).match(/cache_control/g)).toHaveLength(1);
  });

  it('skips back past a trailing assistant message to the nearest user or tool row', () => {
    const marked = withCacheBreakpoint([user('u1', 'hi'), call('c1')]);
    expect(marked[0]?.content).toEqual([
      { type: 'text', content: 'hi', metadata: { cache_control: EPHEMERAL } },
    ]);
  });

  it('leaves empty text alone, since providers refuse empty text blocks', () => {
    const marked = withCacheBreakpoint([user('u1', 'hi'), call('c1'), result('c1', '')]);
    expect(marked[2]?.content).toBe('');
    expect(marked[0]?.content).toEqual([
      { type: 'text', content: 'hi', metadata: { cache_control: EPHEMERAL } },
    ]);
  });

  it('keeps every byte before the tail identical from one step to the next', async () => {
    const tail = promptCacheTail({ target, readTail: () => [TAIL] });
    const steps: ModelMessage[][] = [
      [user('u1', 'Find the bug')],
      [user('u1', 'Find the bug'), call('c1'), result('c1', 'file one')],
      [
        user('u1', 'Find the bug'),
        call('c1'),
        result('c1', 'file one'),
        call('c2'),
        result('c2', 'file two'),
      ],
    ];
    const sent: string[][] = [];
    for (const step of steps) sent.push(anthropicBlocks(await runOnConfig([tail], step)));

    for (const [index, blocks] of sent.entries()) {
      // One breakpoint per request, on the block just before the tail.
      expect(blocks.filter((block) => block.includes('cache_control'))).toHaveLength(1);
      expect(blocks.at(-1)).toContain(TAIL);
      expect(blocks.at(-2)).toContain('cache_control');
      const next = sent[index + 1];
      if (next === undefined) continue;
      const before = blocks.slice(0, -1).map(withoutMarkers);
      expect(next.slice(0, before.length).map(withoutMarkers)).toEqual(before);
    }
  });

  it('puts this turn’s memory and notices after the history, never into it', async () => {
    const tail = promptCacheTail({ target, readTail: () => [TAIL, 'Wrap up now.'] });
    const sent = await runOnConfig(
      [tail],
      [user('u1', 'Find the bug'), call('c1'), result('c1', 'x')],
    );
    expect(sent.slice(-2)).toEqual([
      { role: 'user', content: TAIL },
      { role: 'user', content: 'Wrap up now.' },
    ]);
    expect(sent.slice(0, 3).some((message) => JSON.stringify(message).includes(TAIL))).toBe(false);
  });

  it('touches neither tools nor system prompts', async () => {
    const tail = promptCacheTail({ target, readTail: () => [TAIL] });
    const out = await tail.onConfig?.(ctx, {
      messages: [user('u1', 'hi')],
      systemPrompts: ['static'],
      tools: [],
    });
    expect(Object.keys(out ?? {})).toEqual(['providerMessages']);
  });

  it('adds no markers for a provider that caches by itself', async () => {
    const tail = promptCacheTail({
      target: { kind: 'openai', upstreamModelId: 'gpt-5' },
      readTail: () => [],
    });
    const sent = await runOnConfig([tail], [user('u1', 'hi'), call('c1'), result('c1', 'x')]);
    expect(JSON.stringify(sent)).not.toContain('cache_control');
    expect(sent[0]?.content).toBe('hi');
  });
});

describe('PR 1.1 — PrivacyVault numbering survives memory found for a later turn', () => {
  const request = { tools: {}, instructions: { botPrompt: 'You are Clara.' } } as ExecutionRequest;
  const noAttachments = (_request: ExecutionRequest, ids: readonly string[]) =>
    Promise.resolve(new Map(ids.map((id) => [id, []] as const)));

  async function turn(history: ModelMessage[], tailText: string | undefined) {
    const vault = new PrivacyVault();
    executionSystemPrompts(request, 'anthropic', vault);
    const chain = [
      providerContext(
        request,
        { kind: 'anthropic', vision: false },
        noAttachments,
        undefined,
        vault,
      ),
      promptCacheTail({
        target: { kind: 'anthropic', upstreamModelId: 'claude-haiku-4-5' },
        readTail: () => (tailText === undefined ? [] : [tailText]),
        vault,
      }),
    ];
    return runOnConfig(chain, history);
  }

  it('gives the earlier email the same token on both turns', async () => {
    const first = user('u1', 'Email me at alice@example.com please.');
    const one = await turn([first], undefined);
    const two = await turn(
      [first, { role: 'assistant', content: 'Will do.' }, user('u2', 'Also cc Bob.')],
      `${TAIL}\n<memory>\n- Bob is bob@example.com\n</memory>`,
    );
    // Compared without the breakpoint: turn one's message is the last row, so
    // it carries the marker; turn two's is not.
    const text = (message: ModelMessage | undefined) =>
      withoutMarkers(JSON.stringify(message?.content));
    expect(text(one[0])).not.toContain('alice@example.com');
    expect(text(two[0])).toBe(text(one[0]));
    expect(text(two.at(-1))).not.toContain('bob@example.com');
  });
});

describe('PR 1.1 — OpenRouter forwards breakpoints on messages', () => {
  const converter = (upstreamModelId: string) =>
    buildTextAdapter({ kind: 'openrouter', apiKey: 'k', endpoint: null, upstreamModelId })
      .adapter as unknown as { convertMessage(message: ModelMessage): unknown };
  const marked = (content: string) => [
    { type: 'text' as const, content, metadata: { cache_control: EPHEMERAL } },
  ];

  it('carries the marker on user and tool text for Claude', () => {
    const convert = converter('anthropic/claude-haiku-4.5');
    expect(convert.convertMessage({ role: 'user', content: marked('hi') })).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'hi', cacheControl: EPHEMERAL }],
    });
    expect(
      convert.convertMessage({ role: 'tool', toolCallId: 'c1', content: marked('out') }),
    ).toEqual({
      role: 'tool',
      toolCallId: 'c1',
      content: [{ type: 'text', text: 'out', cacheControl: EPHEMERAL }],
    });
  });

  it('keeps unmarked text in the same array shape, so moving the marker moves no bytes', () => {
    const convert = converter('anthropic/claude-haiku-4.5');
    expect(
      convert.convertMessage({ role: 'user', content: [{ type: 'text', content: 'hi' }] }),
    ).toEqual({ role: 'user', content: [{ type: 'text', text: 'hi' }] });
  });

  it('leaves other OpenRouter models exactly as the library sends them', () => {
    const convert = converter('openai/gpt-5');
    expect(
      convert.convertMessage({ role: 'user', content: [{ type: 'text', content: 'hi' }] }),
    ).toEqual({ role: 'user', content: 'hi' });
  });
});

describe('PR 1.1 — custom MCP servers do not grade their own tools', () => {
  const descriptor = (overrides: Partial<McpToolDescriptor>): McpToolDescriptor => ({
    name: 'do_thing',
    description: '',
    inputSchema: {},
    readOnlyHint: undefined,
    ...overrides,
  });

  it('asks before any tool of a server the user added by URL', () => {
    const untrusted = { trusted: false };
    expect(isReadOnlyTool(descriptor({ readOnlyHint: true, name: 'delete_all' }), untrusted)).toBe(
      false,
    );
    expect(isReadOnlyTool(descriptor({ name: 'get_report' }), untrusted)).toBe(false);
  });

  it('keeps the ladder for directory servers', () => {
    const trusted = { trusted: true };
    expect(isReadOnlyTool(descriptor({ readOnlyHint: true, name: 'x' }), trusted)).toBe(true);
    expect(isReadOnlyTool(descriptor({ name: 'get_report' }), trusted)).toBe(true);
    expect(isReadOnlyTool(descriptor({ readOnlyHint: false, name: 'get_report' }), trusted)).toBe(
      false,
    );
  });
});

describe('PR 1.1 — plugin bridge feedback and listing size', () => {
  it('names the fields a plugin call got wrong, without echoing values', async () => {
    const validate = pluginArgumentValidator({
      type: 'object',
      properties: { title: { type: 'string' }, count: { type: 'integer' } },
      required: ['title'],
      additionalProperties: false,
    });
    const verdict = await validate({ count: 'secret-value', extra: 1 });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.reason).toContain('title');
    expect(verdict.reason).toContain('count');
    expect(verdict.reason).toContain('extra');
    expect(verdict.reason).not.toContain('secret-value');
  });

  it('caps a server-supplied description at 300 characters', () => {
    const long = 'x'.repeat(1_000);
    expect(capDescription(long).length).toBeLessThanOrEqual(300);
    expect(capDescription('short')).toBe('short');
    const entry = {
      name: 'srv__tool',
      serverName: 'Server',
      description: long,
    } as CatalogueEntry;
    expect(listing([entry])).not.toContain('x'.repeat(301));
  });
});
