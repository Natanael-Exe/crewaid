import { DISCOVERY_TOOL_NAME } from '@tanstack/ai';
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
import {
  inlineJsonSchemaRefs,
  tool,
  toolInputJsonSchema,
  type ToolSet,
} from '../../src/agent/tool-contract.js';
import { createRecallTool } from '../../src/agent/tool-output-recall.js';
import {
  ToolRegistry,
  type RegisteredTool,
  type ToolContext,
} from '../../src/agent/tool-registry.js';
import { EAGER_CORE_TOOLS } from '../../src/agent/turn-assembly.js';
import { visualTools } from '../../src/agent/visual-tools.js';
import { localConnectorTools } from '../../src/connectors/local-coding-tools.js';
import { delegateTaskTool } from '../../src/interbot/delegate-task.tool.js';
import { sendMessageTool } from '../../src/interbot/send-message.tool.js';
import { routineTools } from '../../src/routines/routine-tools.js';
import { workTools } from '../../src/work/work-tools.js';

/**
 * Real shipped built-in tool catalog + simulated MCP tools + offline
 * `--context` byte/token budget analyzer comparing eager vs deferred
 * (`AGENT_DEFERRED_TOOLS=true` / `LAZY_TOOLS_CONFIG`).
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
  readonly eagerToolNames: ReadonlySet<string>;
}

function offlineToolContext(): ToolContext {
  return {
    userId: 'eval-user',
    botId: 'eval-bot-main',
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

/**
 * Assembles the real shipped built-in tool catalog from `apps/orchestrator/src/`
 * plus simulated MCP tools, with every tool's execute handler optionally
 * replaced by a harmless mock responder for live tool-choice eval runs.
 */
export function buildEvalToolCatalog(options?: {
  readonly includeMcp?: boolean | undefined;
  readonly mockResult?: ((toolName: string, args: unknown) => unknown) | undefined;
}): EvalToolCatalog {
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
  registerGroup('recall', [createRecallTool(inertPort('RecallScope'))]);
  registerGroup(
    'local-connectors',
    localConnectorTools({
      userId: 'eval-user',
      botId: 'eval-bot-main',
      botName: 'Crewaid',
      connectors: inertPort('LocalConnectorToolsStore'),
      runner: inertPort('LocalConnectorTaskRunner'),
    }),
  );

  const built = registry.toolSetFor(offlineToolContext());
  const toolSet: ToolSet = {};

  for (const [name, def] of Object.entries(built)) {
    toolSet[name] =
      options?.mockResult !== undefined
        ? {
            ...def,
            execute: (args) => Promise.resolve(options.mockResult?.(name, args) ?? { ok: true }),
          }
        : def;
  }

  if (options?.includeMcp !== false) {
    const mcp = buildSimulatedMcpTools();
    for (const [name, def] of Object.entries(mcp)) {
      const serverGroup = name.split('__')[0] ?? 'mcp';
      groupsByTool.set(name, { source: 'mcp', group: `mcp:${serverGroup}` });
      toolSet[name] =
        options?.mockResult !== undefined
          ? {
              ...def,
              execute: (args) => Promise.resolve(options.mockResult?.(name, args) ?? { ok: true }),
            }
          : def;
    }
  }

  return {
    toolSet,
    groupsByTool,
    eagerToolNames: EAGER_CORE_TOOLS,
  };
}

/** Realistic estimate (~4 UTF-8 bytes per token for JSON schemas & English prompts). */
function estimateTokens(bytes: number): number {
  return Math.ceil(bytes / 4);
}

/**
 * Computes exact byte and estimated token overhead for the system prompt and
 * every shipped built-in + simulated MCP tool under both eager and deferred
 * (`AGENT_DEFERRED_TOOLS=true` / `LAZY_TOOLS_CONFIG`) modes.
 */
export function analyzeToolContext(): ToolContextBudgetReport {
  const catalog = buildEvalToolCatalog({ includeMcp: true });
  const systemPrompt = agentInstructions({
    identity: { name: 'Crewaid', role: 'Main Assistant' },
    mainAssistant: true,
    hasLazyTools: true,
    availableTools: new Set(Object.keys(catalog.toolSet)),
    hasLocalConnectors: true,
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
  const systemPromptBytes = Buffer.byteLength(systemPrompt, 'utf8');

  const tools: CatalogToolInfo[] = [];
  for (const [name, def] of Object.entries(catalog.toolSet)) {
    const meta = catalog.groupsByTool.get(name) ?? { source: 'builtin' as const, group: 'unknown' };
    const description = def.description ?? name;
    const jsonSchema = inlineJsonSchemaRefs(toolInputJsonSchema(def.inputSchema));
    const descriptionBytes = Buffer.byteLength(description, 'utf8');
    const schemaBytes = Buffer.byteLength(JSON.stringify(jsonSchema), 'utf8');
    const serializedTool = JSON.stringify({
      name,
      description,
      inputSchema: jsonSchema,
    });
    const totalBytes = Buffer.byteLength(serializedTool, 'utf8');

    tools.push({
      name,
      source: meta.source,
      group: meta.group,
      eager: catalog.eagerToolNames.has(name),
      schemaBytes,
      descriptionBytes,
      totalBytes,
      estimatedTokens: estimateTokens(totalBytes),
    });
  }

  tools.sort((a, b) => b.totalBytes - a.totalBytes);

  const builtinToolCount = tools.filter((t) => t.source === 'builtin').length;
  const mcpToolCount = tools.filter((t) => t.source === 'mcp').length;
  const eagerTools = tools.filter((t) => t.eager);
  const deferredTools = tools.filter((t) => !t.eager);

  // Measure the real serialized TanStack tool declarations for eager vs deferred.
  const eagerDeclared = tanstackTools(catalog.toolSet);
  const deferredDeclared = tanstackTools(catalog.toolSet, {
    lazy: (name) => !catalog.eagerToolNames.has(name),
  });
  const firstTurnDeferredTools = deferredDeclared.filter((t) => t.lazy !== true);

  // Account for TanStack's synthetic `DISCOVERY_TOOL_NAME` discovery tool added when lazyTools is enabled.
  const discoveryToolOverheadBytes = Buffer.byteLength(
    JSON.stringify({
      name: DISCOVERY_TOOL_NAME,
      description: 'Search available deferred tools by keyword or capability.',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    }),
    'utf8',
  );

  const eagerTotalToolBytes = Buffer.byteLength(
    JSON.stringify(
      eagerDeclared.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    ),
    'utf8',
  );
  const deferredFirstTurnToolBytes =
    Buffer.byteLength(
      JSON.stringify(
        firstTurnDeferredTools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      ),
      'utf8',
    ) + discoveryToolOverheadBytes;

  const savedBytesOnFirstTurn = Math.max(0, eagerTotalToolBytes - deferredFirstTurnToolBytes);
  const savedPct =
    eagerTotalToolBytes > 0
      ? Number(((savedBytesOnFirstTurn / eagerTotalToolBytes) * 100).toFixed(1))
      : 0;

  return {
    systemPromptBytes,
    systemPromptEstimatedTokens: estimateTokens(systemPromptBytes),
    builtinToolCount,
    mcpToolCount,
    totalToolCount: tools.length,
    eagerCoreCount: eagerTools.length,
    deferredToolCount: deferredTools.length,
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
    `| Eager (all tools) | ${String(report.eagerTotalToolBytes)} | ~${String(report.eagerEstimatedToolTokens)} | ~${String(report.systemPromptEstimatedTokens + report.eagerEstimatedToolTokens)} tok |`,
    `| Deferred (\`EAGER_CORE_TOOLS\`) | ${String(report.deferredFirstTurnToolBytes)} | ~${String(report.deferredFirstTurnEstimatedToolTokens)} | ~${String(report.systemPromptEstimatedTokens + report.deferredFirstTurnEstimatedToolTokens)} tok |`,
    '',
    `**First-turn schema savings:** ${String(report.savedBytesOnFirstTurn)} bytes (~${String(report.savedEstimatedTokensOnFirstTurn)} tokens, **${report.savedPct.toFixed(1)}%** reduction).`,
    '',
    '## Top 15 Heaviest Tool Definitions',
    '',
    '| Tool | Source | Group | Mode | Total Bytes | Est. Tokens |',
    '| --- | --- | --- | --- | ---: | ---: |',
  ];

  for (const item of report.tools.slice(0, 15)) {
    lines.push(
      `| \`${item.name}\` | ${item.source} | ${item.group} | ${item.eager ? 'eager' : 'deferred'} | ${String(item.totalBytes)} | ~${String(item.estimatedTokens)} |`,
    );
  }

  return `${lines.join('\n')}\n`;
}
