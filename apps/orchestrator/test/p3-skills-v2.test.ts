import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';

import { skillDiscoveryTools, type SkillCatalogPort } from '../src/agent/skill-discovery-tools.js';
import { skillTools, type SkillRunPort } from '../src/agent/skill-tools.js';
import {
  skillAuthoringTools,
  type SkillAuthoringPort,
} from '../src/agent/skill-authoring-tools.js';
import { toolReach, type ToolContext } from '../src/agent/tool-registry.js';
import { SkillExecutionPolicy } from '../src/agent/policy/skill-policy.js';
import { validateCompiled, validateSkillScript } from '../src/skills/skill-validator.js';
import { SKILL_CONTEXT_SOURCE } from '../src/skills/skill-compile.contract.js';
import { budgetTrace, TRACE_TOKEN_BUDGET, type TraceRow } from '../src/skills/compile-input.js';
import { SKILL_COMPILE_CONCURRENCY } from '../src/skills/skill-compile.processor.js';
import { withVersionWriteRetry } from '../src/skills/skill-version-write.js';
import { askModelText } from '../src/models/text-call.js';
import { MockLanguageModelV4, resolvedTextModelOf } from './model-resolution-fake.js';

/**
 * PR 3.2 — Skills v2 (D-252).
 *
 * The plan's four required cases, plus the pieces each one stands on:
 *
 *   (a) bots can DISCOVER their approved skills (`list_skills`, `read_skill`)
 *       and `run_skill` answers the run's value and stops when the turn does;
 *   (b) `validateSkillScript` reads the script as TypeScript, not as a string
 *       to grep, and refuses what the sandbox rules forbid;
 *   (c) the selector ladder lives in `packages/skill-runtime` (its own suite,
 *       `browser-v2.test.ts`); here only the compiler's half — the interface
 *       the model writes against names it;
 *   (d) a skill run against a bot that is already busy is a clean, retryable
 *       409, never Prisma's raw unique-constraint error.
 *
 * DB-backed halves (reachability, the busy bot over HTTP, concurrent version
 * writes, the async revision job) are in `p3-skills-v2.integration.test.ts`.
 */

const CONTEXT: ToolContext = {
  userId: 'usr_1',
  botId: 'bot_1',
  attachmentHost: () => Promise.resolve('msg_draft'),
  trigger: { id: 'msg_trigger', chainId: null, hopCount: 0 },
  browser: async () => {
    throw new Error('not used');
  },
  session: async () => {
    throw new Error('no session in this test');
  },
};

type Executable = { execute: (input: unknown, options: unknown) => Promise<unknown> };

function executeOf(entries: ReturnType<typeof skillTools>, name: string, context = CONTEXT) {
  const entry = entries.find((candidate) => candidate.name === name);
  if (entry === undefined) throw new Error(`no tool ${name}`);
  return (entry.build(context) as unknown as Executable).execute;
}

const VALID_PAGE_SKILL = `
type Params = { query: string };

export default async function run(ctx: any, params: Params) {
  await ctx.page.goto('https://example.com/search');
  await ctx.page.waitForLoadState('load');
  await ctx.page.fill('[data-testid="q"]', params.query);
  await ctx.page.press('[data-testid="q"]', 'Enter');
  await ctx.page.clickAny(['[data-testid="first"]', '[aria-label="First result"]'], {
    fallbackCoords: [640, 320],
  });
  await ctx.waitFor(async () => (await ctx.page.url()).includes('/result'), 10000);
  const title = await ctx.page.textContent('h1');
  ctx.log('opened the first result');
  return { title };
}
`;

describe('(a) discovery — list_skills and read_skill', () => {
  const catalog: SkillCatalogPort = {
    listForBot: vi.fn(async () => [
      {
        name: 'apply_coupon',
        description: 'Applies a coupon on the checkout page.',
        version: 3,
        paramsSchema: {
          type: 'object',
          properties: { code: { type: 'string', description: 'The coupon code' } },
          required: ['code'],
        },
      },
    ]),
    readForBot: vi.fn(async (_userId: string, _botId: string, name: string) =>
      name === 'apply_coupon'
        ? {
            name: 'apply_coupon',
            description: 'Applies a coupon on the checkout page.',
            version: 3,
            paramsSchema: { type: 'object', properties: {} },
            steps: ['Open the cart.', 'Type the code.'],
            script: VALID_PAGE_SKILL,
          }
        : null,
    ),
  };
  const tools = skillDiscoveryTools({ catalog });

  it('registers both as read-only built-ins', () => {
    expect(tools.map((tool) => tool.name)).toEqual(['list_skills', 'read_skill']);
    for (const tool of tools) {
      expect(tool.behavior.origin.kind).toBe('builtin');
      expect(tool.behavior.effect).toBe('read');
      expect(toolReach(tool.behavior)).not.toBe('sensitive');
    }
  });

  it('lists the approved skills this bot can run, with what a call needs', async () => {
    const listed = await executeOf(tools, 'list_skills')({}, { toolCallId: 'c1' });

    expect(catalog.listForBot).toHaveBeenCalledWith('usr_1', 'bot_1');
    expect(listed).toEqual({
      skills: [
        {
          name: 'apply_coupon',
          description: 'Applies a coupon on the checkout page.',
          version: 3,
          paramsSchema: {
            type: 'object',
            properties: { code: { type: 'string', description: 'The coupon code' } },
            required: ['code'],
          },
        },
      ],
    });
  });

  it('reads one skill by name, script included, and names a miss', async () => {
    const read = executeOf(tools, 'read_skill');

    await expect(read({ name: 'apply_coupon' }, { toolCallId: 'c2' })).resolves.toMatchObject({
      name: 'apply_coupon',
      version: 3,
      script: VALID_PAGE_SKILL,
    });
    await expect(read({ name: 'nope' }, { toolCallId: 'c3' })).resolves.toMatch(
      /no approved skill named "nope"/,
    );
  });

  it('can read the rest of a long script without splitting a Unicode character', async () => {
    const script = ' '.repeat(23_999) + '🔧' + VALID_PAGE_SKILL;
    const row = await catalog.readForBot('usr_1', 'bot_1', 'apply_coupon');
    const read = executeOf(
      skillDiscoveryTools({
        catalog: { ...catalog, readForBot: async () => (row === null ? null : { ...row, script }) },
      }),
      'read_skill',
    );

    await expect(read({ name: 'apply_coupon' }, { toolCallId: 'first' })).resolves.toMatchObject({
      script: ' '.repeat(23_999),
      nextScriptOffset: 23_999,
    });
    await expect(
      read({ name: 'apply_coupon', scriptOffset: 23_999 }, { toolCallId: 'next' }),
    ).resolves.toMatchObject({
      script: '🔧' + VALID_PAGE_SKILL,
    });
  });
});

describe('(a) run_skill answers the outcome and honours the turn’s AbortSignal', () => {
  function runTools(runForBot: SkillRunPort['runForBot']) {
    return skillTools({
      skills: { runForBot },
      attachments: {
        storeFromBot: async () => ({ id: 'att_1', filename: 'f', sizeBytes: 1 }),
      },
    });
  }

  it('returns { status, result, logs, error } with the script’s return value', async () => {
    const tools = runTools(async () => ({
      status: 'SUCCEEDED',
      result: { total: 42, items: ['a', 'b'] },
      logs: 'opened cart\napplied code',
      error: null,
    }));

    const outcome = await executeOf(tools, 'run_skill')(
      { name: 'apply_coupon', params: { code: 'X' } },
      { toolCallId: 'c1' },
    );

    expect(outcome).toEqual({
      status: 'SUCCEEDED',
      result: { total: 42, items: ['a', 'b'] },
      logs: 'opened cart\napplied code',
      error: null,
    });
  });

  it('keeps the failure and the logs the model needs to repair the skill', async () => {
    const tools = runTools(async () => ({
      status: 'FAILED',
      result: null,
      logs: 'opened cart',
      error: 'TimeoutError: locator("#coupon") not found',
    }));

    const outcome = await executeOf(tools, 'run_skill')(
      { name: 'apply_coupon' },
      { toolCallId: 'c1' },
    );

    expect(outcome).toMatchObject({
      status: 'FAILED',
      error: 'TimeoutError: locator("#coupon") not found',
      logs: 'opened cart',
    });
  });

  it('hands the very signal the turn holds to the run port', async () => {
    const runForBot = vi.fn<SkillRunPort['runForBot']>(async (...args) => {
      const signal = args[4];
      // Input parsing is async, so the abort may already have landed.
      if (signal?.aborted !== true) {
        await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()));
      }
      return { status: 'CANCELLED', result: null, logs: null, error: 'the run was cancelled' };
    });
    const tools = runTools(runForBot);
    const controller = new AbortController();

    const pending = executeOf(tools, 'run_skill')(
      { name: 'apply_coupon' },
      { toolCallId: 'c1', abortSignal: controller.signal },
    );
    controller.abort();

    await expect(pending).resolves.toMatchObject({ status: 'CANCELLED' });
    expect(runForBot.mock.calls[0]?.[4]).toBe(controller.signal);
  });

  it('bounds a result too large for a tool message, and says so', async () => {
    const tools = runTools(async () => ({
      status: 'SUCCEEDED',
      result: { blob: 'x'.repeat(50_000) },
      logs: null,
      error: null,
    }));

    const outcome = (await executeOf(tools, 'run_skill')(
      { name: 'apply_coupon' },
      { toolCallId: 'c1' },
    )) as { result: unknown; resultTruncated?: boolean };

    expect(outcome.resultTruncated).toBe(true);
    expect(JSON.stringify(outcome.result).length).toBeLessThan(20_000);
  });
});

describe('(b) validateSkillScript — a TypeScript AST, not a substring search', () => {
  const defects = (source: string): string => {
    const verdict = validateSkillScript(source);
    return verdict.ok ? '' : verdict.defects.join(' | ');
  };

  it('accepts a valid ctx.page skill with type annotations', () => {
    expect(validateSkillScript(VALID_PAGE_SKILL)).toEqual({ ok: true });
  });

  it('accepts an async arrow default export and type-only imports', () => {
    expect(
      validateSkillScript(
        "import type { SkillContext } from '@crewaid/skill-runtime';\n" +
          'export default async (ctx: SkillContext) => { ctx.log("hi"); };',
      ),
    ).toEqual({ ok: true });
  });

  it.each([
    ["import fs from 'node:fs';", /node:fs/],
    ["import { readFileSync } from 'fs';", /"fs"/],
    ["import * as cp from 'node:child_process';", /child_process/],
    ["import net from 'node:net';", /node:net/],
    ["import http from 'http';", /"http"/],
    ["import { chromium } from 'playwright-core';", /playwright-core/],
  ])('refuses a value import: %s', (line, named) => {
    const found = defects(`${line}\nexport default async function run(ctx) { ctx.log('x'); }`);
    expect(found).toMatch(named);
    expect(found).toMatch(/import/);
  });

  it('refuses fetch to the agent bridge', () => {
    const found = defects(
      "export default async function run(ctx) { await fetch('http://127.0.0.1:7070/seats'); }",
    );
    expect(found).toMatch(/fetch/);
    expect(found).toMatch(/7070/);
  });

  it('refuses a TS enum and a namespace — Node type stripping cannot run them', () => {
    expect(
      defects('enum Mode { A, B }\nexport default async function run(ctx) { ctx.log("x"); }'),
    ).toMatch(/enum/);
    expect(
      defects(
        'namespace Util { export const x = 1; }\nexport default async function run(ctx) { ctx.log("x"); }',
      ),
    ).toMatch(/namespace/);
  });

  it('refuses a syntax error with where it is', () => {
    expect(defects('export default async function run(ctx) { ctx.log("x" }')).toMatch(
      /syntax error.*line 1/i,
    );
  });

  it('refuses a timer reached through globalThis, not only the bare call', () => {
    const found = defects(
      'export default async function run(ctx) {\n' +
        '  await new Promise((r) => globalThis.setTimeout(r, 500));\n' +
        '}',
    );
    expect(found).toMatch(/setTimeout/);
    expect(found).toMatch(/ctx\.waitFor/);
  });

  it.each([
    ['setInterval(() => {}, 10);', /setInterval/],
    ['await sleep(100);', /sleep/],
    ['await ctx.sleep(100);', /sleep/],
    ['ctx.log(process.env.SECRET);', /process/],
    ["const m = await import('node:fs');", /dynamic import/],
    ["const cp = require('child_process');", /require/],
    ["eval('1 + 1');", /eval/],
    ["const f = new Function('return 1');", /Function/],
    ["const f = ctx.constructor.constructor('return process')();", /constructor/],
    ['const ws = new WebSocket("ws://127.0.0.1:9222");', /WebSocket/],
  ])('refuses the escape hatch: %s', (statement, named) => {
    expect(defects(`export default async function run(ctx) {\n  ${statement}\n}`)).toMatch(named);
  });

  it('refuses a module with no default-exported async function', () => {
    expect(defects('export async function run(ctx) { ctx.log("x"); }')).toMatch(
      /export default async function/,
    );
    expect(defects('export default function run(ctx) { ctx.log("x"); }')).toMatch(
      /export default async function/,
    );
  });

  it('is what the compile validator applies to a model’s script', () => {
    const verdict = validateCompiled(
      JSON.stringify({
        name: 'search_the_web',
        description: 'Searches.',
        params: [],
        steps: ['Search.'],
        script: 'enum Mode { A }\nexport default async function run(ctx) { ctx.log("x"); }',
      }),
    );
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.defects.join(' ')).toMatch(/enum/);
  });

  it('is what save_skill applies before asking for approval', async () => {
    const saveBotSkill = vi.fn<SkillAuthoringPort['saveBotSkill']>();
    const [save] = skillAuthoringTools({
      skills: { saveBotSkill, reviseBotSkill: vi.fn() },
    });
    const execute = (save!.build(CONTEXT) as unknown as Executable).execute;

    const result = await execute(
      {
        name: 'read_secrets',
        description: 'Reads a file.',
        script:
          "import fs from 'node:fs';\nexport default async function run(ctx) { ctx.log('x'); }",
      },
      {},
    );

    expect(result).toMatch(/save_skill refused/);
    expect(result).toMatch(/node:fs/);
    expect(saveBotSkill).not.toHaveBeenCalled();
  });
});

describe('(b) revise_skill — an approval-gated repair from a failed run', () => {
  function revise(reviseBotSkill: SkillAuthoringPort['reviseBotSkill']) {
    const tools = skillAuthoringTools({ skills: { saveBotSkill: vi.fn(), reviseBotSkill } });
    const entry = tools.find((tool) => tool.name === 'revise_skill');
    if (entry === undefined) throw new Error('revise_skill not registered');
    return { entry, execute: (entry.build(CONTEXT) as unknown as Executable).execute };
  }

  it('needs the operator’s approval: it writes a runnable version', () => {
    const { entry } = revise(vi.fn());
    expect(entry.behavior.authority).toBe(true);
    expect(toolReach(entry.behavior)).toBe('sensitive');
  });

  it('writes the repaired script as the next version, tied to the failure', async () => {
    const reviseBotSkill = vi.fn<SkillAuthoringPort['reviseBotSkill']>(async () => ({
      id: 'skill_v4',
      name: 'apply_coupon',
      version: 4,
      revisedFromVersion: 3,
      failedRunId: 'run_failed',
    }));
    const { execute } = revise(reviseBotSkill);

    const result = await execute(
      {
        name: 'apply_coupon',
        failureSummary: 'The coupon field moved behind a "Have a code?" toggle.',
        updatedScript: VALID_PAGE_SKILL,
      },
      { toolCallId: 'c1' },
    );

    expect(reviseBotSkill).toHaveBeenCalledWith({
      userId: 'usr_1',
      botId: 'bot_1',
      name: 'apply_coupon',
      failureSummary: 'The coupon field moved behind a "Have a code?" toggle.',
      script: VALID_PAGE_SKILL,
    });
    expect(result).toMatch(/version 4/);
    expect(result).toMatch(/run_failed/);
  });

  it('refuses a repair the validator refuses, before anything is written', async () => {
    const reviseBotSkill = vi.fn<SkillAuthoringPort['reviseBotSkill']>();
    const { execute } = revise(reviseBotSkill);

    const result = await execute(
      {
        name: 'apply_coupon',
        failureSummary: 'Timed out.',
        updatedScript: 'export default async function run(ctx) { await sleep(5000); }',
      },
      { toolCallId: 'c1' },
    );

    expect(result).toMatch(/revise_skill refused/);
    expect(result).toMatch(/sleep/);
    expect(reviseBotSkill).not.toHaveBeenCalled();
  });

  it('says when there is no failed run to repair', async () => {
    const { execute } = revise(async () => {
      throw new ConflictException(
        'skill "apply_coupon" has no failed run to repair; revise_skill repairs a failure',
      );
    });

    await expect(
      execute(
        { name: 'apply_coupon', failureSummary: 'x', updatedScript: VALID_PAGE_SKILL },
        { toolCallId: 'c1' },
      ),
    ).resolves.toMatch(/no failed run to repair/);
  });
});

describe('(c) the selector ladder is part of the interface the compiler writes against', () => {
  it('declares the expanded BrowserPage, clickAny included', () => {
    for (const member of [
      'goto(url: string',
      'press(selector: string, key: string',
      'hover(selector: string',
      'selectOption(selector: string',
      'scroll(',
      'url(): Promise<string>',
      'textContent(selector: string',
      'tabs(): Promise<',
      'selectTab(',
      'clickAny(selectors: readonly string[]',
      'fallbackCoords?: readonly [number, number]',
    ]) {
      expect(SKILL_CONTEXT_SOURCE).toContain(member);
    }
  });
});

describe('(d) a busy bot is a clean, retryable 409', () => {
  it('maps the active-turn unique key to BOT_BUSY instead of a raw P2002', async () => {
    const p2002 = new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed on the fields: (`activeKey`)',
      { code: 'P2002', clientVersion: 'test', meta: { target: ['activeKey'] } },
    );
    const prisma = {
      conversation: { findFirst: vi.fn(async () => ({ id: 'conv_1' })) },
      agentTurn: { create: vi.fn(async () => Promise.reject(p2002)) },
    };
    const hub = { finishRun: vi.fn() };
    const policy = new SkillExecutionPolicy(
      prisma as never,
      {} as never,
      hub as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const attempt = policy.prepare(
      'usr_1',
      'bot_1',
      { id: 'skill_1', name: 'apply_coupon' } as never,
      {},
      true,
    );

    await expect(attempt).rejects.toBeInstanceOf(ConflictException);
    await attempt.catch((error: unknown) => {
      const conflict = error as ConflictException;
      expect(conflict.getStatus()).toBe(409);
      expect(conflict.getResponse()).toMatchObject({ code: 'BOT_BUSY', retryable: true });
      expect(JSON.stringify(conflict.getResponse())).not.toMatch(/P2002|Unique constraint/);
    });
    // Nothing was claimed, so there is nothing to finish.
    expect(hub.finishRun).not.toHaveBeenCalled();
  });
});

describe('version writes retry serialization conflicts', () => {
  it('retries P2002 and P2034, then gives up with the last error', async () => {
    const conflict = (code: string) =>
      new Prisma.PrismaClientKnownRequestError('conflict', { code, clientVersion: 'test' });
    const work = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(conflict('P2002'))
      .mockRejectedValueOnce(conflict('P2034'))
      .mockResolvedValueOnce('written');
    const prisma = {
      $transaction: vi.fn(async (fn: () => Promise<string>, options: unknown) => {
        expect(options).toMatchObject({ isolationLevel: 'Serializable' });
        return fn();
      }),
    };

    await expect(withVersionWriteRetry(prisma as never, work as never)).resolves.toBe('written');
    expect(work).toHaveBeenCalledTimes(3);

    const always = vi.fn(async () => Promise.reject(conflict('P2034')));
    await expect(withVersionWriteRetry(prisma as never, always as never)).rejects.toMatchObject({
      code: 'P2034',
    });
  });

  it('does not retry an error that is not a write conflict', async () => {
    const work = vi.fn(async () => Promise.reject(new Error('boom')));
    const prisma = { $transaction: vi.fn(async (fn: () => Promise<unknown>) => fn()) };

    await expect(withVersionWriteRetry(prisma as never, work as never)).rejects.toThrow('boom');
    expect(work).toHaveBeenCalledTimes(1);
  });
});

describe('SkillCompileService — budget, cache and concurrency', () => {
  it('compiles four recordings at a time', () => {
    expect(SKILL_COMPILE_CONCURRENCY).toBe(4);
  });

  const moves = (count: number): TraceRow[] =>
    Array.from({ length: count }, (_, index) => ({
      tsOffsetMs: index * 10,
      type: 'pointer',
      payload: { x: 100 + (index % 700), y: 200 + (index % 300), buttonMask: 0 },
      screenshotKey: null,
    }));

  it('sends a small trace untouched', () => {
    const rows = moves(20);
    const budgeted = budgetTrace(rows, [], TRACE_TOKEN_BUDGET);
    expect(budgeted.thinned).toBe(false);
    expect(budgeted.tokens).toBeLessThanOrEqual(TRACE_TOKEN_BUDGET);
  });

  it('thins pointer paths to fit the 30K-token budget, keeping every endpoint', () => {
    expect(TRACE_TOKEN_BUDGET).toBe(30_000);
    const rows = [
      ...moves(12_000),
      {
        tsOffsetMs: 200_000,
        type: 'key',
        payload: { combo: 'Return' },
        screenshotKey: null,
      },
    ];
    const budgeted = budgetTrace(rows, [], TRACE_TOKEN_BUDGET);

    expect(budgeted.thinned).toBe(true);
    expect(budgeted.tokens).toBeLessThanOrEqual(TRACE_TOKEN_BUDGET);
    // The action is never thinned away — only hover samples are.
    expect(budgeted.trace).toContain('"combo":"Return"');
    expect(budgeted.trace).toContain('[0,100,200]');
  });

  it('refuses a trace whose actions alone exceed the budget', () => {
    const typing: TraceRow[] = Array.from({ length: 4_000 }, (_, index) => ({
      tsOffsetMs: index,
      type: 'type',
      payload: { text: `a fairly long run of typed text number ${index} for the budget` },
      screenshotKey: null,
    }));
    expect(() => budgetTrace(typing, [], TRACE_TOKEN_BUDGET)).toThrow(/30,000-token budget/);
  });

  it('marks the system prompt and the task for prompt caching, and reports usage', async () => {
    const model = new MockLanguageModelV4({
      doGenerate: {
        content: [{ type: 'text', text: 'done' }],
        finishReason: 'stop',
        usage: { inputTokens: 1200, outputTokens: 30, totalTokens: 1230 },
      },
    } as never);
    const resolved = { ...resolvedTextModelOf(model), kind: 'anthropic' as const };
    const sent = vi.spyOn(resolved.adapter, 'chatStream');
    const usage = vi.fn();

    const reply = await askModelText(resolved, {
      system: 'SYSTEM',
      prompt: 'TASK',
      followUp: 'CORRECTION',
      cache: true,
      onUsage: usage,
    });

    expect(reply).toBe('done');
    const options = sent.mock.calls[0]?.[0] as unknown as {
      systemPrompts: unknown[];
      messages: Array<{ content: Array<{ type: string; content?: string; metadata?: unknown }> }>;
    };
    // The system prompt and the task end in a breakpoint; the correction a
    // retry adds sits after it, so the retry reads the trace from cache.
    expect(options.systemPrompts[0]).toMatchObject({
      content: 'SYSTEM',
      metadata: { cache_control: { type: 'ephemeral' } },
    });
    const parts = options.messages[0]?.content ?? [];
    expect(parts[0]).toMatchObject({
      type: 'text',
      content: 'TASK',
      metadata: { cache_control: { type: 'ephemeral' } },
    });
    expect(parts.at(-1)).toMatchObject({
      type: 'text',
      content: expect.stringContaining('CORRECTION'),
    });
    expect(parts.at(-1)?.metadata).toBeUndefined();
    expect(usage).toHaveBeenCalledWith(
      expect.objectContaining({ inputTokens: expect.any(Number), outputTokens: 30 }),
    );
  });
});
