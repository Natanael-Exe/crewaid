import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  MAX_HANDOFF_SUMMARY_CHARS,
  runDelegatedTurn,
} from '../src/agent/execution/delegated-turn-runner.js';
import { tool } from '../src/agent/tool-contract.js';
import { scriptedTextModel } from './scripted-text-adapter.js';

describe('runDelegatedTurn — privacy vault', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps a secret a tool returned out of the next model call, and still hands real values to tools', async () => {
    const key = `sk-${'proj'}-${'abcdefghijklmnopqrstuvwxyz1234'}`;
    const memKey = `sk_${'live'}_${'a1B2c3D4e5F6g7H8i9J0k1L2'}`;
    const echoed: unknown[] = [];
    const { resolved, seen, systemPrompts } = scriptedTextModel([
      { toolCalls: [{ id: 'c1', name: 'fs_read', input: { path: 'a.env' } }] },
      {
        toolCalls: [
          {
            id: 'c2',
            name: 'echo',
            input: {
              nested: { value: '[[SECRET_2]]' },
              list: ['prefix-[[SECRET_2]]'],
            },
          },
        ],
      },
      { text: 'Used [[SECRET_2]].' },
    ]);

    const res = await runDelegatedTurn({
      userId: 'u1',
      botId: 'b1',
      botName: 'Spec',
      resolved,
      sharedPrefix: `Shared context ${memKey}`,
      systemPrefix: `You are a specialist. Use ${memKey}.`,
      systemMemory: `Memory key ${memKey}`,
      triggeredMemory: `Triggered ${memKey}`,
      userPrompt: `Read a.env using ${memKey}`,
      maxSteps: 5,
      toolSet: {
        fs_read: {
          description: 'r',
          inputSchema: z.object({ path: z.string() }),
          execute: async () => `API_KEY=${key}`,
        },
        echo: {
          description: 'e',
          inputSchema: z.object({
            nested: z.object({ value: z.string() }),
            list: z.array(z.string()),
          }),
          execute: async (i) => {
            echoed.push(i);
            return 'ok';
          },
        },
      },
    });

    expect(res.status).toBe('completed');
    expect(JSON.stringify(systemPrompts)).toContain('Use [[SECRET_1]]');
    expect(JSON.stringify(systemPrompts)).not.toContain(memKey);
    expect(JSON.stringify(seen)).not.toContain(memKey);
    expect(JSON.stringify(seen.slice(1))).not.toContain(key);
    expect(JSON.stringify(seen[1])).toContain('[[SECRET_2]]');
    expect(echoed).toEqual([{ nested: { value: key }, list: [`prefix-${key}`] }]);
    expect(res.summary).toBe(`Used ${key}.`);
  });

  it('resolves inputs for a tool that validates them again when projecting its output', async () => {
    const key = `sk_${'test'}_${'a'.repeat(24)}`;
    const lookup = vi.fn(async () => 'ok');
    const { resolved, seen } = scriptedTextModel([
      { toolCalls: [{ id: 'check', name: 'lookup', input: { key: '[[SECRET_1]]' } }] },
      { text: 'Done' },
    ]);
    await runDelegatedTurn({
      userId: 'u1',
      botId: 'b1',
      botName: 'Spec',
      resolved,
      systemPrefix: 'Specialist',
      userPrompt: `Check ${key}`,
      toolSet: {
        lookup: tool({
          inputSchema: z.object({ key: z.string().min(20) }),
          execute: lookup,
          toModelOutput: ({ input }) => ({ type: 'text', value: `Verified ${input.key}` }),
        }),
      },
    });
    expect(lookup).toHaveBeenCalledWith({ key }, expect.anything());
    expect(JSON.stringify(seen[1])).toContain('Verified [[SECRET_1]]');
    expect(JSON.stringify(seen)).not.toContain(key);
  });

  it('keeps contextual secrets private when the handoff omits their identifying context', async () => {
    const bearer = 'abcdef123456'.repeat(3);
    const { resolved, seen } = scriptedTextModel([{ text: 'Used [[SECRET_1]] and [[OTP_1]].' }]);
    const res = await runDelegatedTurn({
      userId: 'u1',
      botId: 'b1',
      botName: 'Spec',
      resolved,
      systemPrefix: 'Specialist',
      userPrompt: `Bearer ${bearer} and OTP 743821`,
      toolSet: {},
    });
    expect(JSON.stringify(seen)).toContain('[[OTP_1]]');
    expect(res.status).toBe('completed');
    expect(res.summary).toContain('Used');
    expect(res.summary).not.toContain('743821');
    expect(res.summary).not.toContain(bearer);
  });

  it('honors secret masking on the handoff while leaving tool inputs usable', async () => {
    vi.stubEnv('AGENT_PRIVACY_MASK_SECRETS', 'true');
    const key = `sk_${'live'}_${'a'.repeat(24)}`;
    const execute = vi.fn(async () => 'ok');
    const { resolved } = scriptedTextModel([
      { toolCalls: [{ id: 'check', name: 'check', input: { key: '[[SECRET_1]]' } }] },
      { text: 'Checked [[SECRET_1]].' },
    ]);
    const res = await runDelegatedTurn({
      userId: 'u1',
      botId: 'b1',
      botName: 'Spec',
      resolved,
      systemPrefix: 'Specialist',
      userPrompt: `Check ${key}`,
      toolSet: { check: { inputSchema: z.object({ key: z.string() }), execute } },
    });
    expect(execute).toHaveBeenCalledWith({ key }, expect.anything());
    expect(res.summary).toBe('Checked sk_l••••.');
  });

  it('masks secrets in fallback progress and projected evidence when the closing call writes nothing', async () => {
    vi.stubEnv('AGENT_PRIVACY_MASK_SECRETS', 'true');
    const key = `sk_${'live'}_${'a'.repeat(24)}`;
    const lookup = vi.fn(async () => 'ok');
    const { resolved } = scriptedTextModel([
      {
        text: 'Checking [[SECRET_1]] now.',
        toolCalls: [{ id: 'check', name: 'lookup', input: { key: '[[SECRET_1]]' } }],
      },
      { text: '' },
    ]);

    const res = await runDelegatedTurn({
      userId: 'u1',
      botId: 'b1',
      botName: 'Spec',
      resolved,
      systemPrefix: 'Specialist',
      userPrompt: `Check ${key}`,
      maxSteps: 1,
      toolSet: {
        lookup: tool({
          inputSchema: z.object({ key: z.string().min(20) }),
          execute: lookup,
          toModelOutput: ({ input }) => ({ type: 'text', value: `Verified ${input.key}` }),
        }),
      },
    });

    expect(lookup).toHaveBeenCalledWith({ key }, expect.anything());
    expect(res.status).toBe('max_steps');
    expect(res.usedFallback).toBe(true);
    expect(res.summary).toContain('Checking sk_l•••• now.');
    expect(res.summary).toContain('- lookup: Verified sk_l••••');
    expect(res.summary).not.toContain(key);
    expect(res.summary).not.toContain('[[SECRET_1]]');
  });

  it('does not split a secret across fallback evidence slicing or room-bounded handoff cuts', async () => {
    const promptKey = `sk_${'test'}_${'p'.repeat(24)}`;
    const toolKey = `sk_${'live'}_${'t'.repeat(24)}`;
    const paddedResult = `${'a'.repeat(392)} ${toolKey}`;
    // Fits within MAX_HANDOFF_SUMMARY_CHARS on its own, but reserving room for
    // the fallback evidence forces a cut right where the secret sits.
    const progressWithBoundaryKey = `${'x'.repeat(MAX_HANDOFF_SUMMARY_CHARS - 120)} [[SECRET_1]] tail`;
    const { resolved } = scriptedTextModel([
      {
        text: progressWithBoundaryKey,
        toolCalls: [{ id: 'read', name: 'fs_read', input: { path: 'secret.txt' } }],
      },
      { text: '' },
    ]);

    const res = await runDelegatedTurn({
      userId: 'u1',
      botId: 'b1',
      botName: 'Spec',
      resolved,
      systemPrefix: 'Specialist',
      userPrompt: `Inspect with ${promptKey}`,
      maxSteps: 1,
      toolSet: {
        fs_read: {
          description: 'r',
          inputSchema: z.object({ path: z.string() }),
          execute: async () => paddedResult,
        },
      },
    });

    expect(res.status).toBe('max_steps');
    expect(res.usedFallback).toBe(true);
    expect(res.summary).toContain('[handoff cut at');
    expect(res.summary).not.toContain('sk_test_');
    expect(res.summary).not.toContain('sk_live_');
  });

  it('sends raw values when AGENT_PRIVACY_VAULT is false', async () => {
    vi.stubEnv('AGENT_PRIVACY_VAULT', 'false');
    const key = `sk-${'proj'}-${'abcdefghijklmnopqrstuvwxyz1234'}`;
    const echoed: unknown[] = [];
    const { resolved, seen, systemPrompts } = scriptedTextModel([
      { toolCalls: [{ id: 'c1', name: 'fs_read', input: { path: 'a.env' } }] },
      { toolCalls: [{ id: 'c2', name: 'echo', input: { nested: { value: key } } }] },
      { text: `Used ${key}.` },
    ]);

    const res = await runDelegatedTurn({
      userId: 'u1',
      botId: 'b1',
      botName: 'Spec',
      resolved,
      systemPrefix: `Use ${key}`,
      userPrompt: 'Read a.env',
      maxSteps: 5,
      toolSet: {
        fs_read: {
          description: 'r',
          inputSchema: z.object({ path: z.string() }),
          execute: async (_, { redactForPaging }) => redactForPaging?.(`API_KEY=${key}`),
        },
        echo: {
          description: 'e',
          inputSchema: z.object({ nested: z.object({ value: z.string() }) }),
          execute: async (i) => {
            echoed.push(i);
            return 'ok';
          },
        },
      },
    });

    expect(res.status).toBe('completed');
    expect(JSON.stringify(systemPrompts)).toContain(key);
    expect(JSON.stringify(seen[1])).toContain(key);
    expect(echoed).toEqual([{ nested: { value: key } }]);
    expect(res.summary).toBe(`Used ${key}.`);
  });
});

it('runs each call of a delegated turn whose provider numbers calls from zero in every reply', async () => {
  const save = vi.fn(async (input: { value: string }) => `saved ${input.value}`);
  const { resolved, seen } = scriptedTextModel([
    { toolCalls: [{ id: 'call_0', name: 'save', input: { value: 'first' } }] },
    { toolCalls: [{ id: 'call_0', name: 'save', input: { value: 'second' } }] },
    { text: 'Saved both.' },
  ]);
  const ids: string[] = [];
  await runDelegatedTurn({
    userId: 'u1',
    botId: 'b1',
    botName: 'Spec',
    resolved,
    systemPrefix: 'Specialist',
    userPrompt: 'Save two values',
    toolSet: {
      save: tool({
        inputSchema: z.object({ value: z.string() }),
        execute: (input, options) => {
          ids.push(options.toolCallId);
          return save(input);
        },
      }),
    },
  });
  expect(save.mock.calls.map(([input]) => input.value)).toEqual(['first', 'second']);
  // The policy and the dispatch ledger know a call by this id alone.
  expect(new Set(ids).size).toBe(2);
  expect(JSON.stringify(seen[2])).toContain('saved first');
  expect(JSON.stringify(seen[2])).toContain('saved second');
});
