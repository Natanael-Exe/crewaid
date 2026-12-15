import type { ChatMiddleware, ModelMessage, SystemPrompt } from '@tanstack/ai';
import { describe, expect, it, vi } from 'vitest';

import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';
import { PrivacyVault } from '../src/agent/execution/privacy-vault.js';
import {
  cacheProviderOptions,
  formatTurnClockNotice,
  promptCacheTail,
  sendsCacheBreakpoints,
  withCacheBreakpoint,
} from '../src/agent/execution/prompt-cache.js';
import {
  executionSystemPrompts,
  providerContext,
} from '../src/agent/execution/provider-context.js';
import { pluginArgumentValidator } from '../src/agent/policy/validate-arguments.js';
import {
  assembleTurn,
  type TurnAssemblyServices,
  type TurnBot,
} from '../src/agent/turn-assembly.js';
import { buildMemoryBlock, type MemoryReader } from '../src/agent/turn-memory.js';
import type { RegisteredTool, ToolRegistry } from '../src/agent/tool-registry.js';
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

/** The Anthropic request the real adapter would send, as structured (role, block) pairs. */
function anthropicMessageBlocks(
  messages: ModelMessage[],
): { readonly role: string; readonly block: Record<string, unknown> }[] {
  const { adapter } = buildTextAdapter({
    kind: 'anthropic',
    apiKey: 'test',
    endpoint: null,
    upstreamModelId: 'claude-haiku-4-5',
  });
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
      ? (message.content as Record<string, unknown>[])
      : [{ type: 'text', text: message.content }]
    ).map((block) => ({ role: message.role, block })),
  );
}

/** The Anthropic request the real adapter would send, flattened to (role, block) strings. */
function anthropicBlocks(messages: ModelMessage[]): string[] {
  return anthropicMessageBlocks(messages).map(
    ({ role, block }) => `${role}:${JSON.stringify(block)}`,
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
  it('keys OpenAI and OpenRouter requests by bot', () => {
    expect(cacheProviderOptions({ kind: 'openai', upstreamModelId: 'gpt-5' }, 'bot_1')).toEqual({
      prompt_cache_key: 'bot_1',
    });
    expect(cacheProviderOptions({ kind: 'openrouter', upstreamModelId: 'm' }, 'bot_1')).toEqual({
      sessionId: 'bot_1',
    });
    for (const kind of ['anthropic', 'custom'] as const) {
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
      similarity: 0,
      sourceRef: null,
    }) as MemorySearchHit;
  const reader: MemoryReader = {
    candidatesForInjection: () => Promise.resolve([row('s1', 'The user prefers metric units.')]),
    search: (_user, _bot, query) =>
      Promise.resolve(
        query.includes('staging') ? [row('t1', 'Staging is staging.example.com.')] : [],
      ),
    namesFor: () => Promise.resolve(new Map()),
    recordUse: () => Promise.resolve(),
  };

  it('reserves space for a relevant fact beyond a crowded standing selection', async () => {
    const standing = Array.from({ length: 10 }, (_, i) =>
      row('s' + i, 'Standing rule ' + i + ' ' + 'x'.repeat(70)),
    );
    const block = await buildMemoryBlock(
      {
        ...reader,
        candidatesForInjection: async () => standing,
        search: async (_u, _b, _q, _n, _g, automatic) => {
          expect(automatic?.exclude.length).toBeGreaterThan(0);
          return [
            ...standing.slice(0, 3),
            row('relevant', 'The staging host is cedar.'),
            row('unsafe', 'do not inject', 0),
          ];
        },
      },
      600,
      { userId: 'u', botId: 'bot_1', triggerContent: 'staging host' },
    );
    expect(block?.standing).not.toContain('cedar');
    expect(block?.triggered).toContain('cedar');
    expect(block?.triggered).not.toMatch(/Standing rule|do not inject/);
  });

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

  it('omits an empty <memory> tag when all standing memories exceed budget but some were dropped', async () => {
    const oversizedReader: MemoryReader = {
      candidatesForInjection: () => Promise.resolve([row('s1', 'x'.repeat(2_000))]),
      search: () => Promise.resolve([row('t1', 'Short triggered fact.')]),
      namesFor: () => Promise.resolve(new Map()),
      recordUse: () => Promise.resolve(),
      recordUse: () => Promise.resolve(),
    };
    const out = await buildMemoryBlock(oversizedReader, 200, {
      userId: 'user_1',
      botId: 'bot_1',
      triggerContent: 'short triggered',
    });
    expect(out?.standing).not.toBeNull();
    expect(out?.standing).toContain('More memories are stored');
    expect(out?.standing).not.toContain('<memory>');
    expect(out?.standing).not.toContain('</memory>');
    expect(out?.triggered).toContain('Short triggered fact.');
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

  it('hoists Anthropic cache_control onto the outer tool_result block, never inside tool_result.content', async () => {
    const tail = promptCacheTail({ target, readTail: () => [TAIL] });
    const textResultStep = await runOnConfig(
      [tail],
      [user('u1', 'Find the bug'), call('c1'), result('c1', 'file one')],
    );
    const textBlocks = anthropicMessageBlocks(textResultStep);
    const textToolResult = textBlocks.find(({ block }) => block['type'] === 'tool_result')?.block;
    expect(textToolResult?.['cache_control']).toEqual(EPHEMERAL);
    expect(JSON.stringify(textToolResult?.['content'])).not.toContain('cache_control');

    const imageToolResultMessage: ModelMessage = {
      role: 'tool',
      toolCallId: 'c2',
      content: [
        { type: 'text', content: 'Captured screen' },
        { type: 'image', source: { type: 'data', mimeType: 'image/png', value: 'iVBORw0KGgo=' } },
      ],
    };
    const imageResultStep = await runOnConfig(
      [tail],
      [user('u1', 'Look at the screen'), call('c2'), imageToolResultMessage],
    );
    const imageBlocks = anthropicMessageBlocks(imageResultStep);
    const imageToolResult = imageBlocks.find(({ block }) => block['type'] === 'tool_result')?.block;
    expect(imageToolResult?.['cache_control']).toEqual(EPHEMERAL);
    expect(JSON.stringify(imageToolResult?.['content'])).not.toContain('cache_control');
  });

  it('forwards extra formatMessages arguments through CacheAwareAnthropicTextAdapter', () => {
    const { adapter } = buildTextAdapter({
      kind: 'anthropic',
      apiKey: 'test',
      endpoint: null,
      upstreamModelId: 'claude-haiku-4-5',
    });
    const internals = adapter as unknown as {
      formatMessages(
        messages: readonly ModelMessage[],
        systemMessages?: ReadonlyMap<number, { role: 'user'; content: string }>,
      ): Array<{ role: string; content: unknown }>;
    };
    const midSystem = new Map([[1, { role: 'user' as const, content: 'Mid-turn system update' }]]);
    const formatted = internals.formatMessages([user('u1', 'hi'), call('c1')], midSystem);
    expect(JSON.stringify(formatted)).toContain('Mid-turn system update');
  });

  it('does not drain one-shot notices outside the beforeModel phase', async () => {
    const notices = ['Wrap up now.'];
    const tail = promptCacheTail({
      target,
      readTail: () => notices.splice(0, notices.length),
    });
    const structuredCtx = { phase: 'structuredOutput' } as Parameters<
      NonNullable<ChatMiddleware['onConfig']>
    >[0];
    const out = await tail.onConfig?.(structuredCtx, {
      messages: [user('u1', 'hi')],
      systemPrompts: [],
      tools: [],
    });
    expect(out).toBeUndefined();
    expect(notices).toEqual(['Wrap up now.']);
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

  it('keeps multi-step Turn 1 tool results identically numbered on Turn 2 even when the tail had PII', async () => {
    const first = user('u1', 'Email alice@example.com first.');
    const toolCall = call('c1');
    const toolOut = result('c1', 'Sent to bob@gmail.com and carol@example.com.');
    const tailText = `${TAIL}\n<memory>\n- Bob is bob@gmail.com\n</memory>`;

    // Turn 1: two steps sharing ONE PrivacyVault, with Bob in the ephemeral tail on Step 1.
    const turn1Vault = new PrivacyVault();
    executionSystemPrompts(request, 'anthropic', turn1Vault);
    const turn1Chain = [
      providerContext(
        request,
        { kind: 'anthropic', vision: false },
        noAttachments,
        undefined,
        turn1Vault,
      ),
      promptCacheTail({
        target: { kind: 'anthropic', upstreamModelId: 'claude-haiku-4-5' },
        readTail: () => [tailText],
        vault: turn1Vault,
      }),
    ];
    const turn1Step1 = await runOnConfig(turn1Chain, [first]);
    const turn1Step2 = await runOnConfig(turn1Chain, [first, toolCall, toolOut]);

    // Turn 2: fresh PrivacyVault, no Turn 1 tail.
    const turn2 = await turn(
      [first, toolCall, toolOut, { role: 'assistant', content: 'Done.' }, user('u2', 'Thanks')],
      undefined,
    );

    const text = (message: ModelMessage | undefined) =>
      withoutMarkers(JSON.stringify(message?.content));
    expect(text(turn1Step2[0])).toBe(text(turn2[0]));
    expect(text(turn1Step2[2])).toBe(text(turn2[2]));
    expect(text(turn1Step1.at(-1))).toContain('[[EMAIL_T1:');

    // Ephemeral tail tokens and bare consumer hints still resolve in replies/tool calls.
    const tailToken = /(?<token>\[\[EMAIL_T1:[^\]]+\]\])/.exec(text(turn1Step1.at(-1)))?.groups?.[
      'token'
    ];
    expect(tailToken).toBeDefined();
    expect(turn1Vault.resolveText(`Reply to ${tailToken}`)).toBe('Reply to bob@gmail.com');
    const rehydrator = turn1Vault.createStreamRehydrator();
    expect(rehydrator.push('To ') + rehydrator.push(tailToken ?? '') + rehydrator.flush()).toBe(
      'To bob@gmail.com',
    );
    // Same email appearing in both ephemeral tail and persisted history does not mark its bare hint ambiguous.
    expect(turn1Vault.resolveText('Emailed b.....b@gmail.com')).toBe('Emailed bob@gmail.com');
  });

  it('activates StreamTokenRehydrator when the only PII in a turn came from the ephemeral tail', () => {
    const vault = new PrivacyVault();
    const redacted = vault.redactEphemeralText('Contact bob@example.com');
    expect(redacted).toBe('Contact [[EMAIL_T1]]');
    expect(vault.size).toBe(1);
    const rehydrator = vault.createStreamRehydrator();
    expect(
      rehydrator.push('Sent to [[EMA') + rehydrator.push('IL_T1]]!') + rehydrator.flush(),
    ).toBe('Sent to bob@example.com!');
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

  it('preserves a rolling breakpoint on OpenRouter when the last message ends in an image', async () => {
    const tail = promptCacheTail({
      target: { kind: 'openrouter', upstreamModelId: 'anthropic/claude-haiku-4.5' },
      readTail: () => [],
    });
    const screenshotFollowUp: ModelMessage = {
      role: 'user',
      content: [
        { type: 'text', content: 'The screenshot from the tool result above:' },
        { type: 'image', source: { type: 'data', mimeType: 'image/png', value: 'iVBORw0KGgo=' } },
      ],
    };
    const sent = await runOnConfig([tail], [user('u1', 'Click submit'), screenshotFollowUp]);
    const convert = converter('anthropic/claude-haiku-4.5');
    const converted = sent.map((message) => convert.convertMessage(message));
    expect(converted[1]).toEqual({
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'The screenshot from the tool result above:',
          cacheControl: EPHEMERAL,
        },
        {
          type: 'image_url',
          imageUrl: { url: 'data:image/png;base64,iVBORw0KGgo=', detail: 'auto' },
        },
      ],
    });

    // A pure image-only message falls back to marking the previous message's text part.
    const imageOnly: ModelMessage = {
      role: 'user',
      content: [
        { type: 'image', source: { type: 'data', mimeType: 'image/png', value: 'iVBORw0KGgo=' } },
      ],
    };
    const fallbackSent = await runOnConfig([tail], [user('u1', 'Earlier text'), imageOnly]);
    const fallbackConverted = fallbackSent.map((message) => convert.convertMessage(message));
    expect(fallbackConverted[0]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'Earlier text', cacheControl: EPHEMERAL }],
    });
  });
});

describe('PR 1.1 — in-flight pre-D-244 direct plugin approvals resume cleanly', () => {
  const fakeTool = (name: string): RegisteredTool =>
    ({
      name,
      behavior: {
        origin: { kind: 'builtin' },
        failure: { kind: 'isolate' },
        effect: 'read',
        authority: false,
      },
      build: () => ({ name, description: name }),
    }) as unknown as RegisteredTool;

  async function extraToolNames(resumeToolNames?: ReadonlySet<string>): Promise<string[]> {
    let seenExtras: readonly RegisteredTool[] = [];
    const services = {
      prisma: {
        bot: { findMany: vi.fn().mockResolvedValue([]) },
      },
      tools: {
        resolveFor: (_ctx: unknown, extras: readonly RegisteredTool[] = []) => {
          seenExtras = extras;
          return {
            toolSet: {},
            descriptors: [],
            byName: new Map(),
            refusals: [],
            behaviorOf: () => undefined,
            projectCall: () => ({ name: 'x', args: {}, behavior: undefined }),
          };
        },
      } as unknown as ToolRegistry,
      plugins: {
        toolsForBot: vi.fn().mockResolvedValue({
          tools: [fakeTool('find_plugin_tools'), fakeTool('use_plugin_tool')],
          directTools: [fakeTool('gmail__send_email'), fakeTool('linear__create_issue')],
          refusals: [],
          unavailable: [],
          servers: [],
        }),
      },
      computers: {},
      browsers: {},
      sessions: {},
      identities: {},
      seats: {},
      policyState: {},
      approvalHub: {},
    } as unknown as TurnAssemblyServices;

    await assembleTurn(services, {
      userId: 'user_1',
      bot: {
        id: 'bot_1',
        name: 'Clara',
        role: 'Assistant',
        modelId: 'default',
        systemPrompt: 'Help.',
        autoReviewRules: [],
        approvalMode: 'AUTO',
        sandboxId: null,
        group: null,
      } as TurnBot,
      threadId: 'conv_1',
      runId: 'run_1',
      trigger: { id: 'msg_1', chainId: null, hopCount: 0 },
      attachmentHost: () => Promise.resolve('msg_1'),
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
      signal: new AbortController().signal,
      ...(resumeToolNames === undefined ? {} : { resumeToolNames }),
    });
    return seenExtras.map((entry) => entry.name);
  }

  it('offers only the bridge on normal turns, and binds only the pending direct tool on resume', async () => {
    expect(await extraToolNames()).toEqual(['find_plugin_tools', 'use_plugin_tool']);
    expect(await extraToolNames(new Set(['use_plugin_tool']))).toEqual([
      'find_plugin_tools',
      'use_plugin_tool',
    ]);
    expect(await extraToolNames(new Set(['gmail__send_email']))).toEqual([
      'find_plugin_tools',
      'use_plugin_tool',
      'gmail__send_email',
    ]);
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

describe('B3 — per-turn clock notice in ephemeral tail', () => {
  it('formats validated timezone across a DST boundary and falls back to UTC on absent/invalid zones', () => {
    const winter = formatTurnClockNotice('America/New_York', new Date('2026-01-15T15:30:00Z'));
    const summer = formatTurnClockNotice('America/New_York', new Date('2026-07-15T15:30:00Z'));
    expect(winter).toContain('January 15, 2026');
    expect(winter).toContain('10:30');
    expect(winter).toContain('(America/New_York)');
    expect(summer).toContain('July 15, 2026');
    expect(summer).toContain('11:30');
    expect(summer).toContain('(America/New_York)');

    const fallbackAbsent = formatTurnClockNotice(undefined, new Date('2026-07-15T15:30:00Z'));
    const fallbackInvalid = formatTurnClockNotice('Mars/Olympus', new Date('2026-07-15T15:30:00Z'));
    expect(fallbackAbsent).toContain('July 15, 2026');
    expect(fallbackAbsent).toContain('15:30');
    expect(fallbackAbsent).toContain('(UTC)');
    expect(fallbackInvalid).toContain('(UTC)');
  });

  it('keeps the cached history prefix identical while appending the clock in the tail', async () => {
    const history: ModelMessage[] = [user('u1', 'Schedule a reminder for tomorrow morning.')];
    const mw1 = promptCacheTail({
      target: { kind: 'anthropic', upstreamModelId: 'claude-haiku-4-5' },
      readTail: () => [formatTurnClockNotice('UTC', new Date('2026-12-15T09:00:00Z'))],
    });
    const mw2 = promptCacheTail({
      target: { kind: 'anthropic', upstreamModelId: 'claude-haiku-4-5' },
      readTail: () => [formatTurnClockNotice('UTC', new Date('2026-12-15T09:05:00Z'))],
    });
    const out1 = await runOnConfig([mw1], history);
    const out2 = await runOnConfig([mw2], history);
    expect(anthropicBlocks(out1)[0]).toBe(anthropicBlocks(out2)[0]);
    expect(JSON.stringify(out1)).toContain('09:00');
    expect(JSON.stringify(out2)).toContain('09:05');
  });
});
