import { z } from 'zod';
import type { StructuredLogger } from '../logging/structured-logger.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { wholeTokenBoundary } from './execution/privacy-vault.js';
import { RECALL_TOOL_NAME, RECALL_REF } from './execution/recall-sources.js';
import { projectToolResult } from './execution/tool-history-projection.js';
import { fromTranscriptRow, toolResultMessageId } from './persistence/transcript.js';
import { tool, type ToolSet } from './tool-contract.js';
import { OBSERVING_BUILTIN, type RegisteredTool } from './tool-registry.js';

export { RECALL_TOOL_NAME };

const RECALL_INPUT = z.object({
  ref: z.string().min(1).max(200),
  offset: z.number().int().nonnegative().optional(),
  maxChars: z.number().int().min(1_000).max(20_000).optional(),
});

type RecallScope = {
  readonly prisma: PrismaService;
  readonly userId: string;
  readonly botId: string;
  readonly conversationId: string;
  readonly tools: () => ToolSet;
  readonly logger: Pick<StructuredLogger, 'info'>;
};

const SELECT = {
  id: true,
  sequence: true,
  author: true,
  fromBotId: true,
  runId: true,
  parts: true,
  createdAt: true,
} as const;

async function findToolOutput(scope: RecallScope, ref: string) {
  if (!RECALL_REF.test(ref)) return null;
  const { prisma, userId, botId, conversationId } = scope;
  const boundary = await prisma.message.findFirst({
    where: { conversationId, conversation: { botId, bot: { userId } }, startsTopic: true },
    orderBy: { sequence: 'desc' },
    select: { sequence: true },
  });
  const after = boundary?.sequence ?? 0;
  const row = await prisma.message.findFirst({
    where: {
      id: ref,
      conversationId,
      conversation: { botId, bot: { userId } },
      author: 'TOOL',
      sequence: { gt: after },
    },
    select: SELECT,
  });
  if (!row || !row.runId) return null;
  const result = fromTranscriptRow(row, botId);
  if (!result.ok || result.value?.role !== 'tool' || typeof result.value.content !== 'string')
    return null;
  const { toolCallId, content } = result.value;
  if (!toolCallId) return null;

  // A result stores the provider's call id, but only the originating assistant
  // records the tool and arguments. On approval resume the tool row carries the
  // resumed runId while its canonical id still hashes the caller's runId, so
  // match the originating BOT row by verifying its runId reproduces `row.id`.
  const callers = await prisma.message.findMany({
    where: {
      conversationId,
      conversation: { botId, bot: { userId } },
      author: 'BOT',
      fromBotId: botId,
      sequence: { gt: after, lt: row.sequence },
    },
    orderBy: { sequence: 'desc' },
    take: 50,
    select: SELECT,
  });
  let call:
    | {
        readonly id: string;
        readonly function: { readonly name: string; readonly arguments: string };
      }
    | undefined;
  for (const candidate of callers) {
    if (!candidate.runId) continue;
    if (toolResultMessageId(conversationId, candidate.runId, toolCallId) !== row.id) continue;
    const assistant = fromTranscriptRow(candidate, botId);
    if (!assistant.ok || assistant.value?.role !== 'assistant') continue;
    const matched = assistant.value.toolCalls?.find((item) => item.id === toolCallId);
    if (matched) {
      call = matched;
      break;
    }
  }
  if (!call || call.function.name === RECALL_TOOL_NAME) return null;
  const { name } = call.function;
  const project = scope.tools()[name]?.toModelOutput;
  if (!project) return null;
  try {
    const projected = await projectToolResult(
      content,
      toolCallId,
      JSON.parse(call.function.arguments),
      project,
    );
    if (typeof projected === 'string') return { text: projected };
    if (projected.some((part) => part.type === 'image')) return { image: true } as const;
    const text = projected
      .flatMap((part) => (part.type === 'text' ? [part.content] : []))
      .join('\n');
    return text ? { text } : null;
  } catch {
    return null;
  }
}

function boundary(text: string, at: number): number {
  if (at <= 0 || at >= text.length) return at;
  if (/[\uD800-\uDBFF]/.test(text[at - 1] ?? '') && /[\uDC00-\uDFFF]/.test(text[at] ?? ''))
    return at - 1;
  return wholeTokenBoundary(text, at);
}

const count = (n: number) => n.toLocaleString('en-US');

export function createRecallTool(scope: RecallScope): RegisteredTool {
  return {
    name: RECALL_TOOL_NAME,
    behavior: OBSERVING_BUILTIN,
    build: () =>
      tool({
        description:
          'Read a past observation without repeating the action. Copy ref from a cleared result or [ref: …] in session notes. For long results, pass the next offset. Refresh live state before acting.',
        inputSchema: RECALL_INPUT,
        execute: async ({ ref, offset = 0, maxChars = 12_000 }, { redactForPaging }) => {
          const reply = (outcome: string, text: string) => {
            scope.logger.info('turn.tool_output.recall', {
              outcome,
              estimatedTokens: Math.ceil(text.length / 4),
            });
            return text;
          };
          const output = await findToolOutput(scope, ref);
          if (!output || !redactForPaging)
            return reply(
              'missing',
              'No earlier tool output with that reference in this topic. Check the reference in the cleared note.',
            );
          if ('image' in output)
            return reply('image', 'This result was an image. Take a new screenshot if needed.');
          // Slicing first can split a credential into two unrecognizable halves.
          const text = redactForPaging(output.text);
          const total = count(text.length);
          if (offset >= text.length)
            return reply('end', `Nothing after character ${total} of ${total}.`);
          const start = boundary(text, offset);
          const end = boundary(text, Math.min(text.length, start + maxChars));
          const more =
            end < text.length
              ? `\n[${count(text.length - end)} more characters — call again with offset ${String(end)}]`
              : '';
          return reply(
            'page',
            `Characters ${count(start + 1)}–${count(end)} of ${total} from ${ref}:\n${text.slice(start, end)}${more}`,
          );
        },
      }),
  };
}
