import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { runDelegatedTurn } from '../src/agent/execution/delegated-turn-runner.js';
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
      systemPrefix: 'You are a specialist.',
      systemMemory: `Memory key ${memKey}`,
      triggeredMemory: `Triggered ${memKey}`,
      userPrompt: 'Read a.env',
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
    expect(JSON.stringify(systemPrompts)).not.toContain(memKey);
    expect(JSON.stringify(seen)).not.toContain(memKey);
    expect(JSON.stringify(seen.slice(1))).not.toContain(key);
    expect(JSON.stringify(seen[1])).toContain('[[SECRET_2]]');
    expect(echoed).toEqual([{ nested: { value: key }, list: [`prefix-${key}`] }]);
    expect(res.summary).toBe(`Used ${key}.`);
  });

  it('sends raw values when AGENT_PRIVACY_VAULT is false', async () => {
    vi.stubEnv('AGENT_PRIVACY_VAULT', 'false');
    const key = `sk-${'proj'}-${'abcdefghijklmnopqrstuvwxyz1234'}`;
    const echoed: unknown[] = [];
    const { resolved, seen } = scriptedTextModel([
      { toolCalls: [{ id: 'c1', name: 'fs_read', input: { path: 'a.env' } }] },
      { toolCalls: [{ id: 'c2', name: 'echo', input: { nested: { value: key } } }] },
      { text: `Used ${key}.` },
    ]);

    const res = await runDelegatedTurn({
      userId: 'u1',
      botId: 'b1',
      botName: 'Spec',
      resolved,
      systemPrefix: 'You are a specialist.',
      userPrompt: 'Read a.env',
      maxSteps: 5,
      toolSet: {
        fs_read: {
          description: 'r',
          inputSchema: z.object({ path: z.string() }),
          execute: async () => `API_KEY=${key}`,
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
    expect(JSON.stringify(seen[1])).toContain(key);
    expect(echoed).toEqual([{ nested: { value: key } }]);
    expect(res.summary).toBe(`Used ${key}.`);
  });
});
