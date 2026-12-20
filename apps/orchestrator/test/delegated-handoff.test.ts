import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  MAX_HANDOFF_SUMMARY_CHARS,
  runDelegatedTurn,
  STEP_LIMIT_HANDOFF_NOTICE,
  type DelegatedTurnInput,
} from '../src/agent/execution/delegated-turn-runner.js';
import type { ToolSet } from '../src/agent/tool-contract.js';
import { scriptedTextModel } from './scripted-text-adapter.js';

const base: Omit<DelegatedTurnInput, 'resolved' | 'toolSet'> = {
  userId: 'user-1',
  botId: 'bot-specialist',
  botName: 'Analyst',
  systemPrefix: 'You are a careful analyst.',
  userPrompt: 'Read both files and report the board deadline and revenue.',
};

function makeReads(onCall?: (path: string) => Promise<string> | string): {
  readonly toolSet: ToolSet;
  readonly calls: string[];
} {
  const calls: string[] = [];
  const execute = vi.fn(async ({ path }: { path: string }) => {
    calls.push(path);
    if (onCall !== undefined) return onCall(path);
    return path === 'a.md' ? 'FACT board deadline Thursday' : 'RESULT revenue $4.2M';
  });
  const toolSet: ToolSet = {
    fs_read: {
      description: 'read a file',
      inputSchema: z.object({ path: z.string() }),
      execute: execute as unknown as ToolSet[string]['execute'],
    },
  };
  return { toolSet, calls };
}

describe('delegated turn handoff', () => {
  it('spends one tool-free call on the handoff when the step limit is reached', async () => {
    const { toolSet } = makeReads();
    const { resolved, seen, offered } = scriptedTextModel([
      { toolCalls: [{ id: 'c1', name: 'fs_read', input: { path: 'a.md' } }] },
      {
        text: 'Checking the second file now.',
        toolCalls: [{ id: 'c2', name: 'fs_read', input: { path: 'b.md' } }],
      },
      { text: 'Board deadline is Thursday; revenue was $4.2M. Nothing left open.' },
    ]);

    const res = await runDelegatedTurn({ ...base, resolved, toolSet, maxSteps: 2 });

    expect(res.status).toBe('max_steps');
    expect(res.summary).toBe('Board deadline is Thursday; revenue was $4.2M. Nothing left open.');
    expect(res.steps).toBe(3);
    expect(seen).toHaveLength(3);
    expect(offered[2]?.toolChoice).toBe('none');
    expect(JSON.stringify(seen[2])).toContain(STEP_LIMIT_HANDOFF_NOTICE);
  });

  it('falls back to the evidence it gathered when the closing call writes nothing', async () => {
    const { toolSet } = makeReads();
    const { resolved } = scriptedTextModel([
      { toolCalls: [{ id: 'c1', name: 'fs_read', input: { path: 'a.md' } }] },
      {
        text: 'Checking the second file now.',
        toolCalls: [{ id: 'c2', name: 'fs_read', input: { path: 'b.md' } }],
      },
      { text: '' },
    ]);

    const res = await runDelegatedTurn({ ...base, resolved, toolSet, maxSteps: 2 });

    expect(res.status).toBe('max_steps');
    expect(res.summary).toContain('Checking the second file now.');
    expect(res.summary).toContain('FACT board deadline Thursday');
    expect(res.summary).toContain('RESULT revenue $4.2M');
  });

  it('uses the model projection for evidence and omits raw media and internal fields', async () => {
    const toolSet: ToolSet = {
      inspect: {
        inputSchema: z.object({}),
        execute: () => ({ internal: 'raw payload', caption: 'Thursday' }),
        toModelOutput: () => ({
          type: 'content',
          value: [
            { type: 'text', text: 'Deadline Thursday' },
            { type: 'file', mediaType: 'image/png', data: { type: 'data', data: 'imageBytes' } },
          ],
        }),
      },
    };
    const { resolved } = scriptedTextModel([
      { toolCalls: [{ id: 'c1', name: 'inspect', input: {} }] },
      { text: '' },
    ]);

    const res = await runDelegatedTurn({ ...base, resolved, toolSet, maxSteps: 1 });
    expect(res.summary).toBe('Tool results so far:\n- inspect: Deadline Thursday');
  });

  it('includes evidence when an ordinary final step is empty after earlier progress', async () => {
    const { toolSet } = makeReads();
    const { resolved } = scriptedTextModel([
      {
        text: 'Checking now.',
        toolCalls: [{ id: 'c1', name: 'fs_read', input: { path: 'a.md' } }],
      },
      { text: '<think>still thinking</think>' },
    ]);

    const res = await runDelegatedTurn({ ...base, resolved, toolSet, maxSteps: 3 });
    expect(res.status).toBe('completed');
    expect(res.summary).toContain('FACT board deadline Thursday');
    expect(res.usedFallback).toBe(true);
  });

  it('reserves room for evidence when earlier progress fills the handoff limit', async () => {
    const { toolSet } = makeReads();
    const { resolved } = scriptedTextModel([
      {
        text: distinctProse(MAX_HANDOFF_SUMMARY_CHARS),
        toolCalls: [{ id: 'c1', name: 'fs_read', input: { path: 'a.md' } }],
      },
      { text: '' },
    ]);

    const res = await runDelegatedTurn({ ...base, resolved, toolSet, maxSteps: 1 });
    expect(res.summary.endsWith('FACT board deadline Thursday')).toBe(true);
    expect(res.summary).toContain('[handoff cut at');
  });

  it('skips a tool the closing call tries to use and keeps its text', async () => {
    const { toolSet, calls } = makeReads();
    const { resolved } = scriptedTextModel([
      { toolCalls: [{ id: 'c1', name: 'fs_read', input: { path: 'a.md' } }] },
      {
        text: 'Checking the second file now.',
        toolCalls: [{ id: 'c2', name: 'fs_read', input: { path: 'b.md' } }],
      },
      {
        text: 'Done: Thursday, $4.2M.',
        toolCalls: [{ id: 'c3', name: 'fs_read', input: { path: 'c.md' } }],
      },
    ]);

    const res = await runDelegatedTurn({ ...base, resolved, toolSet, maxSteps: 2 });

    expect(res.status).toBe('max_steps');
    expect(calls).toEqual(['a.md', 'b.md']);
    expect(res.summary).toBe('Done: Thursday, $4.2M.');
  });

  it('carries the evidence digest on a timed-out handoff', async () => {
    const { toolSet } = makeReads(async (path) => {
      if (path === 'a.md') return 'FACT board deadline Thursday';
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      return 'RESULT revenue $4.2M';
    });
    const { resolved } = scriptedTextModel([
      { toolCalls: [{ id: 'c1', name: 'fs_read', input: { path: 'a.md' } }] },
      {
        text: 'Checking the second file now.',
        toolCalls: [{ id: 'c2', name: 'fs_read', input: { path: 'b.md' } }],
      },
    ]);

    const res = await runDelegatedTurn({
      ...base,
      resolved,
      toolSet,
      maxSteps: 4,
      maxDurationMs: 1_000,
    });

    expect(res.status).toBe('failed');
    expect(res.summary).toContain('FACT board deadline Thursday');
  });

  function distinctProse(targetChars: number): string {
    const parts: string[] = [];
    let len = 0;
    for (let i = 0; len < targetChars; i += 1) {
      const piece = `Finding ${i}: revenue=${i * 13 + 7}, owner=team-${i % 97}. `;
      parts.push(piece);
      len += piece.length;
    }
    return parts.join('').slice(0, targetChars).trimEnd().padEnd(targetChars, 'x');
  }

  it('returns a 6,000-character handoff whole, tail included', async () => {
    const report = `${distinctProse(6_000)} TAIL_NUMBER 42`;
    const { toolSet } = makeReads();
    const { resolved } = scriptedTextModel([{ text: report }]);

    const res = await runDelegatedTurn({ ...base, resolved, toolSet, maxSteps: 2 });

    expect(res.status).toBe('completed');
    expect(res.summary).toBe(report);
  });

  it('marks a handoff cut at the limit, and only past it', async () => {
    const { toolSet } = makeReads();
    const atLimit = distinctProse(MAX_HANDOFF_SUMMARY_CHARS);
    const overLimit = `${atLimit}Z`;

    const exact = await runDelegatedTurn({
      ...base,
      resolved: scriptedTextModel([{ text: atLimit }]).resolved,
      toolSet,
      maxSteps: 2,
    });
    expect(exact.summary).toBe(atLimit);
    expect(exact.summary).not.toContain('[handoff cut at');

    const cut = await runDelegatedTurn({
      ...base,
      resolved: scriptedTextModel([{ text: overLimit }]).resolved,
      toolSet,
      maxSteps: 2,
    });
    expect(cut.summary.startsWith(atLimit)).toBe(true);
    expect(cut.summary.endsWith('\n[handoff cut at 32,000 characters]')).toBe(true);
  });
});
