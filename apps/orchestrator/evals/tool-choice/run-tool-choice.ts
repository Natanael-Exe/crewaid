import { chat, EventType } from '@tanstack/ai';

import { agentInstructions } from '../../src/agent/agent-instructions.js';
import { LAZY_TOOLS_CONFIG, tanstackTools } from '../../src/agent/execution/tanstack-tools.js';
import { normalizeUsage } from '../../src/models/tanstack/usage.js';
import {
  isLiveEvalEnabled,
  parseCommonFlags,
  parseEvalModels,
  skipLiveBanner,
  type EvalModelSpec,
} from '../shared/model-env.js';
import {
  aggregateUsage,
  buildSuiteReport,
  compareWithBaseline,
  readBaselineReport,
  renderMarkdownReport,
  writeEvalReport,
  type EvalCaseResult,
  type UsageSample,
} from '../shared/report.js';
import { TOOL_CHOICE_EVAL_CASES, type ToolCallTrace, type ToolChoiceEvalCase } from './cases.js';
import { analyzeToolContext, buildEvalToolCatalog, renderContextReport } from './catalog.js';
import { scoreToolChoiceTranscript } from './score.js';

function matchesFilter(id: string, only: string | undefined): boolean {
  return only === undefined || id.toLowerCase().includes(only.toLowerCase());
}

function mockToolResult(toolName: string): unknown {
  if (toolName === 'task_list') {
    return {
      tasks: [
        { id: '42', title: 'EU invoice VAT field', status: 'IN_REVIEW' },
        { id: '43', title: 'Webhook retry jitter fix', status: 'IN_PROGRESS' },
      ],
    };
  }
  if (toolName === 'task_read') {
    return {
      id: '42',
      title: 'Migrate webhook signatures to HMAC-SHA256',
      status: 'IN_PROGRESS',
      acceptance: 'Support dual-key rollover with zero dropped deliveries.',
    };
  }
  if (toolName === 'browser_read') {
    return {
      url: 'https://example.com/pricing',
      text: 'Starter $19/mo | Pro $49/mo | Enterprise Custom',
    };
  }
  if (toolName === 'list_local_connectors') {
    return {
      connectors: [
        { id: 'conn-mbp', name: 'MacBook Pro', status: 'ONLINE', workspace: '~/code/billing-api' },
      ],
    };
  }
  return { ok: true, tool: toolName };
}

async function runSingleToolChoiceCase(
  spec: EvalModelSpec,
  evalCase: ToolChoiceEvalCase,
  deferred: boolean,
): Promise<EvalCaseResult> {
  const catalog = buildEvalToolCatalog({
    includeMcp: true,
    mockResult: (name) => mockToolResult(name),
  });

  const tools = tanstackTools(catalog.toolSet, {
    ...(deferred ? { lazy: (name) => !catalog.eagerToolNames.has(name) } : {}),
  });

  const systemPrompt = agentInstructions({
    identity: { name: 'Crewaid', role: 'Main Assistant' },
    mainAssistant: true,
    hasLazyTools: deferred,
    availableTools: new Set(Object.keys(catalog.toolSet)),
    hasLocalConnectors: true,
    ...(evalCase.memoryContext !== undefined ? { memory: evalCase.memoryContext } : {}),
    plugins: [
      { name: 'Gmail', toolCount: 3 },
      { name: 'GitHub', toolCount: 1 },
      { name: 'Linear', toolCount: 1 },
      { name: 'Slack', toolCount: 1 },
    ],
    team: [
      { id: 'bot-nova', name: 'Nova', role: 'Market Research Analyst' },
      { id: 'bot-bolt', name: 'Bolt', role: 'DevOps Engineer' },
    ],
  });

  const started = Date.now();
  const callsById = new Map<string, { name: string; rawArgs: string }>();
  let reply = '';
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let cachedInputTokens: number | null = null;
  let cacheCreationTokens: number | null = null;

  const stream = chat({
    adapter: spec.adapter,
    threadId: `eval-${evalCase.id}`,
    systemPrompts: [systemPrompt],
    messages: [{ role: 'user', content: evalCase.userPrompt }],
    tools,
    ...(deferred ? { lazyTools: LAZY_TOOLS_CONFIG } : {}),
    abortController: (() => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 90_000).unref();
      return controller;
    })(),
  });

  for await (const chunk of stream) {
    if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
      reply += chunk.delta;
    } else if (chunk.type === EventType.TOOL_CALL_START) {
      callsById.set(chunk.toolCallId, { name: chunk.toolCallName, rawArgs: '' });
    } else if (chunk.type === EventType.TOOL_CALL_ARGS) {
      const existing = callsById.get(chunk.toolCallId);
      if (existing !== undefined) existing.rawArgs += chunk.delta;
    } else if (chunk.type === EventType.RUN_FINISHED) {
      const normalized = normalizeUsage(chunk.usage);
      if (normalized !== null) {
        inputTokens = (inputTokens ?? 0) + normalized.inputTokens;
        outputTokens = (outputTokens ?? 0) + normalized.outputTokens;
        cachedInputTokens = (cachedInputTokens ?? 0) + normalized.cachedInputTokens;
        cacheCreationTokens = (cacheCreationTokens ?? 0) + normalized.cacheCreationTokens;
      }
    }
  }

  const calls: ToolCallTrace[] = [...callsById.values()].map((item) => {
    let parsed: unknown;
    try {
      parsed = item.rawArgs.trim() === '' ? {} : JSON.parse(item.rawArgs);
    } catch {
      parsed = {};
    }
    return {
      name: item.name,
      args:
        typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Readonly<Record<string, unknown>>)
          : {},
    };
  });

  const sample: UsageSample = {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    latencyMs: Date.now() - started,
    estimatedCostUsd: null,
  };

  return scoreToolChoiceTranscript(
    evalCase,
    { calls, reply: reply.trim(), deferredMode: deferred },
    aggregateUsage([sample]),
  );
}

export async function runToolChoiceEvalCli(argv: readonly string[]): Promise<number> {
  if (argv.includes('--context')) {
    const budget = analyzeToolContext();
    process.stdout.write(`${renderContextReport(budget)}\n`);
    return 0;
  }

  if (!isLiveEvalEnabled()) {
    process.stdout.write(`${skipLiveBanner('tool-choice', 'pnpm eval:tool-choice')}\n`);
    return 0;
  }

  const flags = parseCommonFlags(argv);
  const deferred = argv.includes('--deferred') || process.env['AGENT_DEFERRED_TOOLS'] === 'true';
  const models = parseEvalModels();
  let exitCode = 0;

  for (const spec of models) {
    const startedAt = new Date().toISOString();
    const cases: EvalCaseResult[] = [];

    for (const evalCase of TOOL_CHOICE_EVAL_CASES) {
      if (!matchesFilter(evalCase.id, flags.only)) continue;
      try {
        cases.push(await runSingleToolChoiceCase(spec, evalCase, deferred));
      } catch (error) {
        cases.push({
          id: evalCase.id,
          category: evalCase.category,
          passed: false,
          score: 0,
          checks: [],
          usage: aggregateUsage([]),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const finishedAt = new Date().toISOString();
    const report = buildSuiteReport({
      suite: deferred ? 'tool-choice-deferred' : 'tool-choice-eager',
      model: spec.key,
      cases,
      startedAt,
      finishedAt,
      metadata: { deferred },
    });

    const comparison =
      flags.baselinePath !== undefined && !flags.updateBaseline
        ? compareWithBaseline(report, readBaselineReport(flags.baselinePath))
        : undefined;

    const written = writeEvalReport(report, {
      dir: flags.reportDir,
      baselinePath: flags.baselinePath,
      updateBaseline: flags.updateBaseline,
      comparison,
    });

    process.stdout.write(`${renderMarkdownReport(report, comparison)}\n`);
    process.stdout.write(`Report written: ${written.markdownPath}\n`);

    if (report.passedCases < report.totalCases || (comparison !== undefined && !comparison.ok)) {
      exitCode = 1;
    }
  }

  return exitCode;
}

const isDirectEntry = process.argv[1]?.endsWith('run-tool-choice.ts') ?? false;
if (isDirectEntry) {
  runToolChoiceEvalCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 2;
    },
  );
}
