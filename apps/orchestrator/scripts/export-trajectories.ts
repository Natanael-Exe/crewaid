/**
 * Internal allowlisted CLI exporting redacted conversation trajectories as JSONL
 * for offline curation in the v2 flywheel.
 *
 * Kept under `apps/orchestrator/scripts/` (outside `src/`) so Prisma client
 * reads stay outside runtime allowlists while still using `PrismaService`'s
 * `messageSealing` decryption extension.
 *
 * Note: Only inline transcript tool screenshots (`capture_screen` / `screenshot` /
 * `captureAfter` JSON payloads in `Message.parts`) are projected/stripped here.
 * Binary `Attachment` table user uploads are not exported yet.
 *
 * Usage:
 *   DATABASE_URL=… CREWAID_CREDENTIAL_KEYRING=… \
 *     pnpm --filter @crewaid/orchestrator exec tsx scripts/export-trajectories.ts \
 *     --allow-user-ids <id1,id2> [--out <path>] [--include-screenshots] [--limit <n>]
 */
import 'reflect-metadata';

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { TranscriptBodySchema } from '../src/agent/persistence/transcript.ts';
import {
  exportRedactedTrajectories,
  type TrajectoryMessage,
  type TrajectoryRecord,
} from '../src/agent/training/trajectory-exporter.ts';
import { PrismaService } from '../src/prisma/prisma.service.ts';

interface CliOptions {
  readonly allowUserIds: ReadonlySet<string>;
  readonly outPath: string;
  readonly includeScreenshots: boolean;
  readonly limit?: number;
}

function parseUserIdList(raw: string): ReadonlySet<string> {
  const ids = raw
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '');
  if (ids.length === 0) {
    throw new Error('--allow-user-ids must contain at least one non-empty user ID.');
  }
  return new Set(ids);
}

function parsePositiveInt(raw: string, flag: string): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0 || String(parsed) !== raw.trim()) {
    throw new Error(`${flag} must be a positive integer, got ${JSON.stringify(raw)}.`);
  }
  return parsed;
}

function parseArgs(argv: readonly string[]): CliOptions {
  let allowUserIds: ReadonlySet<string> | undefined;
  let outPath = 'trajectories.jsonl';
  let includeScreenshots = false;
  let limit: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--allow-user-ids') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('Missing value for --allow-user-ids <id1,id2>');
      allowUserIds = parseUserIdList(value);
      i++;
    } else if (arg !== undefined && arg.startsWith('--allow-user-ids=')) {
      allowUserIds = parseUserIdList(arg.slice('--allow-user-ids='.length));
    } else if (arg === '--out') {
      const value = argv[i + 1];
      if (value === undefined || value.trim() === '') {
        throw new Error('Missing value for --out <path>');
      }
      outPath = value;
      i++;
    } else if (arg !== undefined && arg.startsWith('--out=')) {
      const value = arg.slice('--out='.length);
      if (value.trim() === '') throw new Error('Missing value for --out=<path>');
      outPath = value;
    } else if (arg === '--include-screenshots') {
      includeScreenshots = true;
    } else if (arg === '--limit') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('Missing value for --limit <n>');
      limit = parsePositiveInt(value, '--limit');
      i++;
    } else if (arg !== undefined && arg.startsWith('--limit=')) {
      limit = parsePositiveInt(arg.slice('--limit='.length), '--limit');
    } else {
      throw new Error(
        `Unknown argument: ${String(arg)}. Usage: tsx scripts/export-trajectories.ts --allow-user-ids <id1,id2> [--out <path>] [--include-screenshots] [--limit <n>]`,
      );
    }
  }

  if (allowUserIds === undefined || allowUserIds.size === 0) {
    throw new Error('--allow-user-ids is required and must list at least one user ID.');
  }

  return {
    allowUserIds,
    outPath: resolve(outPath),
    includeScreenshots,
    ...(limit === undefined ? {} : { limit }),
  };
}

function mapStoredMessage(row: {
  readonly author: 'USER' | 'BOT' | 'SYSTEM' | 'TOOL';
  readonly content: string;
  readonly parts: unknown;
}): TrajectoryMessage | null {
  if (row.parts === null) {
    if (row.author === 'SYSTEM' || row.author === 'TOOL') return null;
    return {
      role: row.author === 'BOT' ? 'assistant' : 'user',
      content: row.content,
    };
  }
  const parsed = TranscriptBodySchema.safeParse(row.parts);
  if (!parsed.success) return null;
  const body = parsed.data;
  switch (body.role) {
    case 'user':
      return { role: 'user', content: body.content };
    case 'assistant': {
      const toolCalls = body.toolCalls?.map((call) => ({
        id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
      }));
      return {
        role: 'assistant',
        content: body.content,
        ...(toolCalls === undefined ? {} : { toolCalls }),
      };
    }
    case 'tool':
      return {
        role: 'tool',
        content: body.content,
        toolCallId: body.toolCallId,
        ...(body.error === undefined ? {} : { error: body.error }),
      };
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const prisma = new PrismaService();
  try {
    await prisma.$connect();
    // Filter strictly by allowlisted user IDs; never filter on encrypted content/parts.
    const conversations = await prisma.conversation.findMany({
      where: { bot: { userId: { in: [...options.allowUserIds] } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      ...(options.limit === undefined ? {} : { take: options.limit }),
      select: {
        id: true,
        bot: { select: { id: true, userId: true } },
        messages: {
          orderBy: { sequence: 'asc' },
          select: { author: true, content: true, parts: true },
        },
      },
    });

    let skippedMessages = 0;
    const records: TrajectoryRecord[] = conversations.map((conversation) => {
      const messages: TrajectoryMessage[] = [];
      for (const row of conversation.messages) {
        const mapped = mapStoredMessage(row);
        if (mapped === null) {
          skippedMessages++;
          continue;
        }
        messages.push(mapped);
      }
      return {
        id: conversation.id,
        userId: conversation.bot.userId,
        botId: conversation.bot.id,
        conversationId: conversation.id,
        messages,
      };
    });

    const exported = exportRedactedTrajectories(records, {
      allowUserIds: options.allowUserIds,
      includeScreenshots: options.includeScreenshots,
    });

    mkdirSync(dirname(options.outPath), { recursive: true });
    const jsonl =
      exported.length === 0 ? '' : `${exported.map((item) => JSON.stringify(item)).join('\n')}\n`;
    writeFileSync(options.outPath, jsonl, { encoding: 'utf8', mode: 0o600 });
    console.log(
      JSON.stringify({
        ok: true,
        exportedTrajectories: exported.length,
        skippedMessages,
        includeScreenshots: options.includeScreenshots,
        outPath: options.outPath,
      }),
    );
  } finally {
    await prisma.$disconnect();
  }
}

void main().catch((error: unknown) => {
  console.error(
    JSON.stringify({
      ok: false,
      name: error instanceof Error ? error.name : undefined,
      message: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exitCode = 1;
});
