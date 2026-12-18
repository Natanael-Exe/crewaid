import { Prisma } from '@prisma/client';
import type { ModelMessage } from '@tanstack/ai';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { computerTools } from '../src/agent/computer-tools.js';
import { machineTools } from '../src/agent/machine-tools.js';
import { PrivacyVault } from '../src/agent/execution/privacy-vault.js';
import { toolResultMessageId, toTranscriptRow } from '../src/agent/persistence/transcript.js';
import { createRecallTool, RECALL_TOOL_NAME } from '../src/agent/tool-output-recall.js';
import { withCappedOutputs } from '../src/agent/tool-result-projection.js';
import { bindMcpTool } from '../src/mcp/mcp-tool-binding.js';
import { signIn, signOutAndDelete } from './auth-fixture.js';

describe.skipIf(!process.env['DATABASE_URL'])('recall an earlier tool observation', () => {
  let prisma: PrismaService;
  let userId: string;
  let botId: string;
  let conversationId: string;
  const info = vi.fn();
  const dispatch = vi.fn();
  const plugin = bindMcpTool(
    { id: 'srv', name: 'Mail', slug: 'mail' },
    { name: 'search', description: 'Search', inputSchema: { type: 'object' }, readOnly: true },
    dispatch,
  );
  if (!plugin.ok) throw new Error('Expected a bound tool');
  const tools = withCappedOutputs({
    browser_read: { inputSchema: z.object({}) },
    [plugin.tool.name]: plugin.tool.build({} as never),
    screenshot: computerTools({} as never)
      .find((t) => t.name === 'screenshot')!
      .build({} as never),
    capture_screen: machineTools({} as never)
      .find((t) => t.name === 'capture_screen')!
      .build({} as never),
  });

  beforeAll(async () => {
    prisma = new PrismaService();
    ({ userId } = await signIn(prisma));
    const bot = await prisma.bot.create({
      data: { userId, name: 'Scout', role: 'research', avatarColor: '#8B6F47', systemPrompt: '' },
    });
    botId = bot.id;
    conversationId = (await prisma.conversation.create({ data: { botId } })).id;
  });

  afterAll(async () => {
    await signOutAndDelete(prisma, userId);
    await prisma.$disconnect();
  });

  async function store(content: string, name = 'browser_read', args = '{}') {
    const runId = randomUUID();
    const id = 'call_0';
    await prisma.agentTurn.create({
      data: {
        id: runId,
        botId,
        conversationId,
        triggerMessageId: randomUUID(),
        status: 'completed',
      },
    });
    const ref = toolResultMessageId(conversationId, runId, id);
    const pair: ModelMessage[] = [
      {
        role: 'assistant',
        id: randomUUID(),
        content: null,
        toolCalls: [{ id, type: 'function', function: { name, arguments: args } }],
      },
      { role: 'tool', id: ref, toolCallId: id, content },
    ];
    for (const message of pair) {
      const row = toTranscriptRow(message, { threadBotId: botId, runId });
      if (!row.ok) throw new Error(row.violation.kind);
      await prisma.message.create({ data: { conversationId, ...row.value } });
    }
    return ref;
  }

  function read(
    ref: string,
    page: { offset?: number; maxChars?: number } = {},
    scope = { userId, botId, conversationId },
    vault = new PrivacyVault(),
  ) {
    const entry = createRecallTool({ prisma, ...scope, tools: () => tools, logger: { info } });
    expect(entry.behavior).toMatchObject({ effect: 'read', authority: false });
    return entry.build({} as never).execute?.(
      { ref, ...page },
      {
        toolCallId: 'call_recall',
        messages: [],
        redactForPaging: (text) => vault.redactForPaging(text),
      },
    );
  }

  it('finds the exact observation despite call ID reuse and follows page offsets', async () => {
    const ref = await store('x'.repeat(24000) + 'y'.repeat(6000));
    await store('later result');
    const text = await read(ref);
    expect(text).toContain('Characters 1–12,000 of 30,000');
    expect(text).toContain('offset 12000');
    expect(text).toContain('x'.repeat(12000));
    expect(await read(ref, { offset: 24000 })).toMatch(/y{6000}$/);
    expect(await read(ref, { maxChars: 20000 })).toContain('offset 20000');
    await expect(read(ref, { maxChars: 20001 })).rejects.toThrow('INVALID_ARGUMENTS');
    expect(await read(ref, { offset: 30000 })).toContain('Nothing after character 30,000');
    expect(await read(ref, { offset: 90000 })).toContain('Nothing after character 30,000');
  });

  it('gives the same miss for a bad ref, wrong principal, bot or thread, deleted row and earlier topic', async () => {
    const ref = await store('private message');
    const missing = await read('nope');
    expect(missing).toMatch(/^No earlier tool output.*$/);
    for (const field of ['botId', 'userId', 'conversationId']) {
      expect(await read(ref, {}, { userId, botId, conversationId, [field]: randomUUID() })).toBe(
        missing,
      );
    }
    await prisma.message.create({
      data: { conversationId, author: 'SYSTEM', startsTopic: true, content: 'New topic' },
    });
    expect(await read(ref)).toBe(missing);
    const later = await store('fresh');
    expect(await read(later)).toContain('fresh');
    await prisma.message.delete({ where: { id: later } });
    expect(await read(later)).toBe(missing);
  });

  it('rejects unfilled reservations and missing callers', async () => {
    const ref = await store('reserved');
    const result = await prisma.message.findUniqueOrThrow({ where: { id: ref } });
    await prisma.message.deleteMany({ where: { runId: result.runId, author: 'BOT' } });
    expect(await read(ref)).toBe(await read('missing'));
    const pending = await store('pending');
    await prisma.message.update({
      where: { id: pending },
      data: { parts: Prisma.DbNull, content: '' },
    });
    expect(await read(pending)).toBe(await read('missing'));
  });

  it('replays only projected plugin text and fails closed without a usable projection', async () => {
    const body = JSON.stringify({
      content: [
        { type: 'text', text: 'public result' },
        { type: 'image', mimeType: 'image/png', data: 'BINARY' },
      ],
      _meta: { internal: 'HIDDEN' },
    });
    const result = await read(await store(body, 'mail__search'));
    expect(result).toContain('public result');
    expect(result).not.toMatch(/BINARY|HIDDEN/);
    for (const ref of [
      await store(body, 'removed'),
      await store(body, 'mail__search', '{'),
      await store(body, RECALL_TOOL_NAME),
    ]) {
      expect(await read(ref)).toBe(await read('nope'));
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/public result|HIDDEN|tr_[0-9a-f]{40}/);
  });

  it('never offers base64 as text for a real serialized screenshot', async () => {
    const ref = await store(
      JSON.stringify({ bytes: 3, base64: 'FAKE', mediaType: 'image/jpeg' }),
      'screenshot',
    );
    expect(await read(ref)).toMatch(/^.*image.*$/);
    expect(await read(ref)).not.toContain('FAKE');
    const failure = 'capture_screen failed: no display';
    expect(await read(await store(failure, 'capture_screen'))).toContain(failure);
    expect(await read(await store('invalid', 'screenshot', '{'))).toBe(await read('missing'));
  });

  it('keeps sensitive values private when a later page loses the identifying context on reload', async () => {
    for (const [prefix, secret] of [
      ['Bearer ', 'A'.repeat(32)],
      ['OTP: ', '245178'],
      ['', 'sk-' + 'B'.repeat(32)],
    ] as const) {
      const vault = new PrivacyVault();
      const ref = await store(' '.repeat(1000 - prefix.length) + prefix + secret + ' end');
      const second = await read(ref, { offset: 1000 }, { userId, botId, conversationId }, vault);
      expect(second).toContain(' end');
      const saved = vault.resolveMessages([
        { role: 'tool', toolCallId: 'page', content: String(second) },
      ]);
      expect(new PrivacyVault().redactMessages(saved)[0]?.content).not.toContain(secret);
    }
  });

  it('redacts the whole observation before slicing and keeps tokens and emoji intact', async () => {
    for (const value of ['reviewer@example.org', '🦜']) {
      const vault = new PrivacyVault();
      const ref = await store(' '.repeat(999) + value + ' end');
      const first = await read(ref, { maxChars: 1000 }, { userId, botId, conversationId }, vault);
      expect(first).toContain('offset 999');
      const second = await read(ref, { offset: 999 }, { userId, botId, conversationId }, vault);
      expect(second).toContain(vault.redactForPaging(value) + ' end');
      if (value !== '🦜') expect(second).not.toContain(value);
    }
  });

  it('recalls a resumed approval tool result whose row runId differs from the originating caller runId', async () => {
    const parentRunId = randomUUID();
    const resumedRunId = randomUUID();
    for (const id of [parentRunId, resumedRunId]) {
      await prisma.agentTurn.create({
        data: {
          id,
          botId,
          conversationId,
          triggerMessageId: randomUUID(),
          status: 'completed',
        },
      });
    }
    const callId = 'call_0';
    const ref = toolResultMessageId(conversationId, parentRunId, callId);
    const assistantRow = toTranscriptRow(
      {
        role: 'assistant',
        id: randomUUID(),
        content: null,
        toolCalls: [
          { id: callId, type: 'function', function: { name: 'browser_read', arguments: '{}' } },
        ],
      },
      { threadBotId: botId, runId: parentRunId },
    );
    const toolRow = toTranscriptRow(
      { role: 'tool', id: ref, toolCallId: callId, content: 'Approved command output: 42' },
      { threadBotId: botId, runId: resumedRunId },
    );
    if (!assistantRow.ok || !toolRow.ok) throw new Error('row build failed');
    await prisma.message.create({ data: { conversationId, ...assistantRow.value } });
    await prisma.message.create({ data: { conversationId, ...toolRow.value } });

    const recalled = await read(ref);
    expect(recalled).toContain('Approved command output: 42');
  });
});
