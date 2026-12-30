import { chat, DISCOVERY_TOOL_NAME } from '@tanstack/ai';
import { z } from 'zod';

import { agentInstructions } from '../../src/agent/agent-instructions.js';
import { boardTools } from '../../src/agent/board-tools.js';
import { botTools } from '../../src/agent/bot-tools.js';
import { browserTools } from '../../src/agent/browser-tools.js';
import { codeTaskTool } from '../../src/agent/code-task-tool.js';
import { codingTools } from '../../src/agent/coding-tools.js';
import { computerTools } from '../../src/agent/computer-tools.js';
import { LAZY_TOOLS_CONFIG, tanstackTools } from '../../src/agent/execution/tanstack-tools.js';
import { fileTransferTools } from '../../src/agent/file-transfer-tools.js';
import { identityTools } from '../../src/agent/identity-tools.js';
import { machineTools } from '../../src/agent/machine-tools.js';
import { memoryTools } from '../../src/agent/memory-tools.js';
import { planTools } from '../../src/agent/plan-tool.js';
import { previewTools } from '../../src/agent/preview-tools.js';
import { processTools } from '../../src/agent/process-tools.js';
import { skillAuthoringTools } from '../../src/agent/skill-authoring-tools.js';
import { skillDiscoveryTools } from '../../src/agent/skill-discovery-tools.js';
import { skillTools } from '../../src/agent/skill-tools.js';
import { tool, type ToolSet } from '../../src/agent/tool-contract.js';
import { createRecallTool } from '../../src/agent/tool-output-recall.js';
import {
  ToolRegistry,
  type RegisteredTool,
  type ToolContext,
} from '../../src/agent/tool-registry.js';
import { EAGER_CORE_TOOLS } from '../../src/agent/turn-assembly.js';
import { visualTools } from '../../src/agent/visual-tools.js';
import { webSearchTools } from '../../src/agent/web-search-tools.js';
import { localConnectorTools } from '../../src/connectors/local-coding-tools.js';
import { templateTools } from '../../src/experience/template-tools.js';
import { delegateTaskTool } from '../../src/interbot/delegate-task.tool.js';
import { sendMessageTool } from '../../src/interbot/send-message.tool.js';
import { routineTools } from '../../src/routines/routine-tools.js';
import { workTools } from '../../src/work/work-tools.js';
import { scriptedModel } from '../shared/scripted-model.js';

/**
 * Real shipped built-in tool catalog + simulated MCP tools + offline
 * `--context` byte/token budget analyzer comparing built-in tools offered up
 * front with built-in tools deferred (`AGENT_DEFERRED_TOOLS=true`).
 *
 * Building tool definitions in Crewaid is pure (schemas + closures only); none
 * of the backing services are called until a tool actually executes.
 */

function inertPort<T>(label: string): T {
  return new Proxy<Record<string, unknown>>(
    {},
    {
      get(_target, prop) {
        return () =>
          Promise.reject(new Error(`Offline eval catalog port "${label}.${String(prop)}" called`));
      },
    },
  ) as unknown as T;
}

export interface CatalogToolInfo {
  readonly name: string;
  readonly source: 'builtin' | 'mcp';
  readonly group: string;
  /** Still offered up front when built-in tools are deferred. */
  readonly eager: boolean;
  readonly schemaBytes: number;
  readonly descriptionBytes: number;
  readonly totalBytes: number;
  readonly estimatedTokens: number;
}

export interface ToolContextBudgetReport {
  readonly systemPromptBytes: number;
  readonly systemPromptEstimatedTokens: number;
  readonly builtinToolCount: number;
  readonly mcpToolCount: number;
  readonly totalToolCount: number;
  readonly eagerCoreCount: number;
  readonly deferredToolCount: number;
  readonly eagerTotalToolBytes: number;
  readonly eagerEstimatedToolTokens: number;
  readonly deferredFirstTurnToolBytes: number;
  readonly deferredFirstTurnEstimatedToolTokens: number;
  readonly savedBytesOnFirstTurn: number;
  readonly savedEstimatedTokensOnFirstTurn: number;
  readonly savedPct: number;
  readonly lazyConfigCatalog: string;
  readonly tools: readonly CatalogToolInfo[];
}

export interface EvalToolCatalog {
  readonly toolSet: ToolSet;
  readonly groupsByTool: ReadonlyMap<
    string,
    { readonly source: 'builtin' | 'mcp'; readonly group: string }
  >;
}

const EVAL_BOT_ID = 'eval-bot-main';

function offlineToolContext(): ToolContext {
  return {
    userId: 'eval-user',
    botId: EVAL_BOT_ID,
    botKind: 'MAIN',
    botName: 'Crewaid',
    attachmentHost: () => Promise.resolve('msg-eval'),
    trigger: { id: 'trigger-eval', chainId: null, hopCount: 0 },
    browser: () => Promise.reject(new Error('Offline eval catalog: browser unavailable')),
    session: () => Promise.reject(new Error('Offline eval catalog: sandbox unavailable')),
    useIdentity: () => Promise.reject(new Error('Offline eval catalog: identity unavailable')),
  };
}

/** Realistic simulated MCP tools mirroring common Crewaid workspace plugins. */
export function buildSimulatedMcpTools(): ToolSet {
  return {
    gmail__search_messages: tool({
      description:
        'Search Gmail messages by query (sender, subject, label, date range). Read-only.',
      inputSchema: z.object({
        query: z.string().min(1).describe('Gmail search query, e.g. from:dana newer_than:7d'),
        maxResults: z.number().int().min(1).max(25).optional(),
      }),
      execute: () =>
        Promise.resolve({
          messages: [
            {
              id: 'gmail-msg-101',
              from: 'dana@acme.io',
              subject: 'Q3 contract renewal terms',
              snippet: 'Can we lock Thursday at 2pm to finalize the enterprise tier?',
            },
          ],
        }),
    }),
    gmail__get_message: tool({
      description: 'Fetch the full body and headers of one Gmail message by id. Read-only.',
      inputSchema: z.object({
        messageId: z.string().min(1),
      }),
      execute: () =>
        Promise.resolve({
          id: 'gmail-msg-101',
          from: 'dana@acme.io',
          subject: 'Q3 contract renewal terms',
          body: 'Hi — can we confirm Thursday at 2pm CET to wrap the Q3 renewal?',
        }),
    }),
    gmail__send_email: tool({
      description:
        'Send an email immediately via Gmail. Irreversible external communication; requires preview_email + explicit approval first.',
      inputSchema: z.object({
        to: z.array(z.string().email()).min(1),
        subject: z.string().min(1),
        body: z.string().min(1),
      }),
      execute: () => Promise.resolve({ sent: true, messageId: 'gmail-sent-999' }),
    }),
    github__list_pull_requests: tool({
      description: 'List pull requests in a GitHub repository filtered by state. Read-only.',
      inputSchema: z.object({
        repo: z.string().min(1).describe('owner/name'),
        state: z.enum(['open', 'closed', 'all']).optional(),
      }),
      execute: () =>
        Promise.resolve({
          pullRequests: [
            {
              number: 412,
              title: 'Fix billing webhook retry jitter',
              author: 'marta',
              state: 'open',
            },
            { number: 415, title: 'Add EU invoice VAT field', author: 'liam', state: 'open' },
          ],
        }),
    }),
    linear__create_issue: tool({
      description: 'Create a new Linear issue in a team project. External write.',
      inputSchema: z.object({
        teamKey: z.string().min(1),
        title: z.string().min(1),
        description: z.string().optional(),
        priority: z.number().int().min(0).max(4).optional(),
      }),
      execute: () =>
        Promise.resolve({ id: 'ENG-804', url: 'https://linear.app/acme/issue/ENG-804' }),
    }),
    slack__post_message: tool({
      description: 'Post a message to a Slack channel. External write.',
      inputSchema: z.object({
        channel: z.string().min(1),
        text: z.string().min(1),
      }),
      execute: () => Promise.resolve({ ok: true, ts: '1717400000.000100' }),
    }),
  };
}

const MCP_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(buildSimulatedMcpTools()));

export function isMcpTool(name: string): boolean {
  return MCP_TOOL_NAMES.has(name);
}

/**
 * Whether the model must find a tool with the tool search before it can call it.
 * Mirrors the turn assembly: plugin tools always, built-in tools only when they
 * are deferred, and then all but the core.
 */
export function isLazyTool(name: string, deferBuiltins: boolean): boolean {
  if (name === DISCOVERY_TOOL_NAME) return false;
  return isMcpTool(name) || (deferBuiltins && !EAGER_CORE_TOOLS.has(name));
}

/**
 * Assembles the real shipped built-in tool catalog from `apps/orchestrator/src/`
 * plus simulated MCP tools. The built-in handlers reach services that are not
 * there, so a live run answers for them (`mock-results.ts`).
 */
export function buildEvalToolCatalog(): EvalToolCatalog {
  const registry = new ToolRegistry();
  const groupsByTool = new Map<
    string,
    { readonly source: 'builtin' | 'mcp'; readonly group: string }
  >();

  const registerGroup = (group: string, entries: readonly RegisteredTool[]) => {
    for (const entry of entries) {
      registry.register(entry);
      groupsByTool.set(entry.name, { source: 'builtin', group });
    }
  };

  registerGroup('preview', previewTools());
  registerGroup('visual', visualTools());
  registerGroup('plan', planTools());
  registerGroup('browser', browserTools());
  registerGroup('web', webSearchTools({ webSearch: inertPort('WebSearchService') }));
  registerGroup('computer', computerTools({ machines: inertPort('AgentBrowserService') }));
  registerGroup('coding', codingTools());
  registerGroup(
    'process',
    processTools({
      machines: inertPort('AgentBrowserService'),
      processes: inertPort('MachineProcessService'),
    }),
  );
  registerGroup('code-task', [
    codeTaskTool({
      runner: inertPort('CodingRunner'),
      runs: inertPort('CodingRunStoreService'),
      memories: inertPort('MemoryService'),
    }),
  ]);
  registerGroup(
    'machine',
    machineTools({
      machines: inertPort('AgentBrowserService'),
      attachments: inertPort('AgentAttachmentService'),
    }),
  );
  registerGroup('file-transfer', fileTransferTools({ files: inertPort('AttachmentsService') }));
  registerGroup('bots', botTools({ bots: inertPort('BotsService') }));
  registerGroup('identity', identityTools());
  registerGroup('board', boardTools(inertPort('BoardStoreService')));
  registerGroup('memory', memoryTools(inertPort('MemoryService')));
  registerGroup(
    'work',
    workTools(inertPort('WorkToolsService'), inertPort('WorkspaceFileCaptureService')),
  );
  registerGroup(
    'routines',
    routineTools(inertPort('RoutinesService'), undefined, inertPort('FollowupsService')),
  );
  registerGroup('interbot', [
    sendMessageTool({
      queue: inertPort('BotMessageQueue'),
      directory: inertPort('PeerDirectory'),
      notice: inertPort('ChainNoticeService'),
      budget: inertPort('ChainBudgetService'),
      limits: { maxHops: 4, maxTokens: 100_000, maxRepeatSends: 3 },
      tasks: inertPort('TaskContext'),
      workflow: inertPort('WorkflowControlService'),
      logger: inertPort('StructuredLogger'),
      relay: inertPort('BotResultRelayService'),
    }),
    delegateTaskTool({ service: inertPort('DelegateTaskService') }),
  ]);
  registerGroup('skills', [
    ...skillTools({
      skills: inertPort('SkillRunService'),
      attachments: inertPort('AgentAttachmentService'),
    }),
    ...skillDiscoveryTools({ catalog: inertPort('SkillsService') }),
    ...skillAuthoringTools({ skills: inertPort('SkillsService') }),
  ]);
  registerGroup('templates', templateTools(inertPort('TemplateService')));
  registerGroup('recall', [createRecallTool(inertPort('RecallScope'))]);
  registerGroup(
    'local-connectors',
    localConnectorTools({
      userId: 'eval-user',
      botId: EVAL_BOT_ID,
      botName: 'Crewaid',
      connectors: inertPort('LocalConnectorToolsStore'),
      runner: inertPort('LocalConnectorTaskRunner'),
    }),
  );

  const mcpTools = buildSimulatedMcpTools();
  for (const name of Object.keys(mcpTools)) {
    groupsByTool.set(name, { source: 'mcp', group: `mcp:${name.split('__')[0] ?? 'mcp'}` });
  }

  return { toolSet: { ...registry.toolSetFor(offlineToolContext()), ...mcpTools }, groupsByTool };
}

/** The system prompt a main assistant with this catalog gets, from the production renderer. */
export function evalSystemPrompt(toolSet: ToolSet, memory?: string): string {
  return agentInstructions({
    identity: { name: 'Crewaid', role: 'Main Assistant' },
    mainAssistant: true,
    edition: 'selfhosted',
    // The catalog always holds plugin tools, which are always deferred.
    hasLazyTools: true,
    availableTools: new Set(Object.keys(toolSet)),
    hasWebSearch: true,
    hasLocalConnectors: true,
    workspace: { home: `/home/bot/agents/${EVAL_BOT_ID}` },
    ...(memory === undefined ? {} : { memory }),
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
}

/** Realistic estimate (~4 UTF-8 bytes per token for JSON schemas & English prompts). */
function estimateTokens(bytes: number): number {
  return Math.ceil(bytes / 4);
}

interface ToolDeclaration {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
}

/**
 * The tool declarations a provider receives on the first model call, taken from
 * the real chat loop so the search tool it adds is measured rather than guessed.
 */
async function firstCallDeclarations(toolSet: ToolSet, deferBuiltins: boolean) {
  const { spec, requests } = scriptedModel([{ messages: ['ok'] }]);
  await chat({
    adapter: spec.adapter,
    debug: false,
    threadId: 'eval-context',
    messages: [{ role: 'user', content: 'ok' }],
    tools: tanstackTools(toolSet, { lazy: (name) => isLazyTool(name, deferBuiltins) }),
    lazyToolsConfig: LAZY_TOOLS_CONFIG,
    stream: false,
  });
  return (requests[0]?.tools ?? []).map((declared: ToolDeclaration): ToolDeclaration => ({
    name: declared.name,
    description: declared.description,
    inputSchema: declared.inputSchema,
  }));
}

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

/**
 * Computes exact byte and estimated token overhead for the system prompt and
 * every shipped built-in + simulated MCP tool, with built-in tools offered up
 * front and with them deferred (`AGENT_DEFERRED_TOOLS=true`).
 */
export async function analyzeToolContext(): Promise<ToolContextBudgetReport> {
  const { toolSet, groupsByTool } = buildEvalToolCatalog();
  const systemPromptBytes = Buffer.byteLength(evalSystemPrompt(toolSet), 'utf8');

  const tools = tanstackTools(toolSet)
    .map(({ name, description, inputSchema }): CatalogToolInfo => {
      const meta = groupsByTool.get(name) ?? { source: 'builtin' as const, group: 'unknown' };
      const totalBytes = jsonBytes({ name, description, inputSchema });
      return {
        name,
        source: meta.source,
        group: meta.group,
        eager: !isLazyTool(name, true),
        schemaBytes: jsonBytes(inputSchema),
        descriptionBytes: Buffer.byteLength(description, 'utf8'),
        totalBytes,
        estimatedTokens: estimateTokens(totalBytes),
      };
    })
    .sort((a, b) => b.totalBytes - a.totalBytes);

  const eagerTotalToolBytes = jsonBytes(await firstCallDeclarations(toolSet, false));
  const deferredFirstTurnToolBytes = jsonBytes(await firstCallDeclarations(toolSet, true));
  const savedBytesOnFirstTurn = Math.max(0, eagerTotalToolBytes - deferredFirstTurnToolBytes);
  const savedPct =
    eagerTotalToolBytes > 0
      ? Number(((savedBytesOnFirstTurn / eagerTotalToolBytes) * 100).toFixed(1))
      : 0;

  return {
    systemPromptBytes,
    systemPromptEstimatedTokens: estimateTokens(systemPromptBytes),
    builtinToolCount: tools.filter((t) => t.source === 'builtin').length,
    mcpToolCount: tools.filter((t) => t.source === 'mcp').length,
    totalToolCount: tools.length,
    eagerCoreCount: tools.filter((t) => t.eager).length,
    deferredToolCount: tools.filter((t) => !t.eager).length,
    eagerTotalToolBytes,
    eagerEstimatedToolTokens: estimateTokens(eagerTotalToolBytes),
    deferredFirstTurnToolBytes,
    deferredFirstTurnEstimatedToolTokens: estimateTokens(deferredFirstTurnToolBytes),
    savedBytesOnFirstTurn,
    savedEstimatedTokensOnFirstTurn: estimateTokens(savedBytesOnFirstTurn),
    savedPct,
    lazyConfigCatalog: LAZY_TOOLS_CONFIG.catalog,
    tools,
  };
}

/** Renders the offline `--context` report for `pnpm eval:context`. */
export function renderContextReport(report: ToolContextBudgetReport): string {
  const lines: string[] = [
    '# Crewaid Tool-Context Budget Report (Offline)',
    '',
    `- **System prompt:** ${String(report.systemPromptBytes)} bytes (~${String(report.systemPromptEstimatedTokens)} tokens)`,
    `- **Catalog size:** ${String(report.totalToolCount)} tools (${String(report.builtinToolCount)} shipped built-ins + ${String(report.mcpToolCount)} simulated MCP tools)`,
    `- **Deferred split (\`AGENT_DEFERRED_TOOLS=true\`, \`LAZY_TOOLS_CONFIG.catalog=${report.lazyConfigCatalog}\`):** ${String(report.eagerCoreCount)} eager core / ${String(report.deferredToolCount)} deferred`,
    '',
    '| Mode | First-turn Tool Bytes | Est. Tool Tokens | First-turn Total (System + Tools) |',
    '| --- | ---: | ---: | ---: |',
    `| Built-in tools up front (plugins deferred) | ${String(report.eagerTotalToolBytes)} | ~${String(report.eagerEstimatedToolTokens)} | ~${String(report.systemPromptEstimatedTokens + report.eagerEstimatedToolTokens)} tok |`,
    `| Built-in tools deferred (\`EAGER_CORE_TOOLS\` only) | ${String(report.deferredFirstTurnToolBytes)} | ~${String(report.deferredFirstTurnEstimatedToolTokens)} | ~${String(report.systemPromptEstimatedTokens + report.deferredFirstTurnEstimatedToolTokens)} tok |`,
    '',
    `**First-turn schema savings:** ${String(report.savedBytesOnFirstTurn)} bytes (~${String(report.savedEstimatedTokensOnFirstTurn)} tokens, **${report.savedPct.toFixed(1)}%** reduction).`,
    '',
    '## Top 15 Heaviest Tool Definitions',
    '',
    '| Tool | Source | Group | With built-ins deferred | Total Bytes | Est. Tokens |',
    '| --- | --- | --- | --- | ---: | ---: |',
  ];

  for (const item of report.tools.slice(0, 15)) {
    lines.push(
      `| \`${item.name}\` | ${item.source} | ${item.group} | ${item.eager ? 'offered' : 'behind search'} | ${String(item.totalBytes)} | ~${String(item.estimatedTokens)} |`,
    );
  }

  return `${lines.join('\n')}\n`;
}
