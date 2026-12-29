import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatHydration, WebSource } from '@crewaid/shared';
import { RUN_DISPLAY_RULE } from '@crewaid/shared';
import { hydrateOwnedChat } from '../src/agent/persistence/owned-chat-hydration.js';
import { deriveMessageKeyring, sealJson } from '../src/credentials/message-cipher.js';
import { parseKeyring } from '../src/credentials/keyring.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';

const KEY_V1 = Buffer.alloc(32, 0x3a).toString('hex');
const KEYRING_JSON = JSON.stringify({ 1: KEY_V1 });
const TEST_KEYRING = deriveMessageKeyring(
  parseKeyring({ CREWAID_CREDENTIAL_KEYRING: KEYRING_JSON }),
);

const originalKeyring = process.env['CREWAID_CREDENTIAL_KEYRING'];

afterEach(() => {
  if (originalKeyring === undefined) {
    delete process.env['CREWAID_CREDENTIAL_KEYRING'];
  } else {
    process.env['CREWAID_CREDENTIAL_KEYRING'] = originalKeyring;
  }
});

function buildHydrationPrisma(receiptRuns: ReadonlyArray<Record<string, unknown>>): {
  readonly prisma: PrismaService;
  readonly receiptSql: () => string;
} {
  const scope = { userId: 'user-1', botId: 'bot-1', threadId: 'thread-1' };
  const now = new Date('2026-12-29T12:00:00.000Z');
  let capturedReceiptSql = '';

  const messages = [
    {
      id: 'trigger-1',
      author: 'USER',
      fromBotId: null,
      runId: null,
      content: 'What happened with Exa today?',
      parts: { role: 'user', content: 'What happened with Exa today?' },
      createdAt: now,
      sequence: 1,
      stopReason: null,
      taskId: null,
      routineId: null,
      initiativeId: null,
      chainId: null,
      hopCount: 0,
      startsTopic: false,
      run: null,
      attachments: [],
    },
    {
      id: 'reply-1',
      author: 'BOT',
      fromBotId: scope.botId,
      runId: 'run-2',
      content: 'Here is the summary.',
      parts: { role: 'assistant', content: 'Here is the summary.' },
      createdAt: new Date(now.getTime() + 5_000),
      sequence: 2,
      stopReason: 'stop',
      taskId: null,
      routineId: null,
      initiativeId: null,
      chainId: null,
      hopCount: 0,
      startsTopic: false,
      run: {
        triggerMessageId: 'trigger-1',
        status: 'completed',
        displayRule: RUN_DISPLAY_RULE,
        displayStatus: 'completed',
        replyMessageId: 'reply-1',
        askMessageIds: [],
        outputMessageIds: [],
        failedSteps: 0,
      },
      attachments: [],
    },
  ];

  const prisma = {
    conversation: {
      findFirst: vi.fn().mockResolvedValue({
        id: scope.threadId,
        botId: scope.botId,
        compactionState: null,
      }),
    },
    message: {
      findMany: vi.fn().mockResolvedValue(messages),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    agentTurn: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
    runInterrupt: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    $queryRaw: vi.fn(async (query: TemplateStringsArray | { strings?: readonly string[] }) => {
      const sql = Array.isArray(query)
        ? query.join(' ')
        : Array.isArray(query.strings)
          ? query.strings.join(' ')
          : '';
      if (sql.includes('FROM "Message" m')) {
        return [{ id: 'trigger-1' }, { id: 'reply-1' }];
      }
      if (sql.includes('FROM "AgentTurn" r') && sql.includes('triggerMessageId')) {
        capturedReceiptSql = sql;
        return receiptRuns;
      }
      // decideStaleRuns query
      return [];
    }),
    $transaction: vi.fn(async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma)),
  } as unknown as PrismaService;

  return { prisma, receiptSql: () => capturedReceiptSql };
}

describe('hydrateOwnedChat slim webSources hydration', () => {
  it('opens sealed AgentTurn.webSources across multiple closed runs, merges and deduplicates in order', async () => {
    process.env['CREWAID_CREDENTIAL_KEYRING'] = KEYRING_JSON;
    const run1Sources: WebSource[] = [
      {
        url: 'https://www.example.com/news/exa-launch/?ref=1#top',
        title: 'Exa Launch',
        domain: 'example.com',
        publishedDate: '2026-12-28',
      },
      {
        url: 'https://docs.exa.ai/reference/search',
        title: 'Exa Search Docs',
        domain: 'docs.exa.ai',
      },
    ];
    const run2Sources: WebSource[] = [
      // Duplicate of run1Sources[0] after canonicalization (www., trailing slash, fragment)
      {
        url: 'https://example.com/news/exa-launch?ref=1',
        title: 'Duplicate Title Ignored',
        domain: 'example.com',
      },
      {
        url: 'https://blog.crewaid.dev/web-search',
        title: 'Crewaid Web Search',
        domain: 'blog.crewaid.dev',
      },
    ];

    const startedAt = new Date('2026-12-29T12:00:00.000Z');
    const endedAt1 = new Date('2026-12-29T12:00:02.000Z');
    const endedAt2 = new Date('2026-12-29T12:00:05.000Z');

    const { prisma, receiptSql } = buildHydrationPrisma([
      {
        id: 'run-1',
        triggerMessageId: 'trigger-1',
        status: 'completed',
        stepIndex: 2,
        failedSteps: 0,
        workingMs: 2_000,
        startedAt,
        endedAt: endedAt1,
        webSources: sealJson(run1Sources, 'agentTurn.webSources', TEST_KEYRING),
      },
      {
        id: 'run-2',
        triggerMessageId: 'trigger-1',
        status: 'completed',
        stepIndex: 1,
        failedSteps: 0,
        workingMs: 3_000,
        startedAt: endedAt1,
        endedAt: endedAt2,
        webSources: sealJson(run2Sources, 'agentTurn.webSources', TEST_KEYRING),
      },
    ]);

    const response = await hydrateOwnedChat(
      prisma,
      { userId: 'user-1', botId: 'bot-1', threadId: 'thread-1' },
      new Request('http://localhost/bots/bot-1/chat?threadId=thread-1&view=slim'),
      'slim',
    );
    expect(response.ok).toBe(true);
    expect(receiptSql()).toContain('r."webSources"');

    const body = (await response.json()) as ChatHydration;
    expect(body.receipts).toHaveLength(1);
    expect(body.receipts?.[0]?.webSources).toEqual([
      run1Sources[0],
      run1Sources[1],
      run2Sources[1],
    ]);
  });

  it('tolerates null, legacy plaintext arrays, invalid entries, and corrupt/non-array webSources without throwing', async () => {
    process.env['CREWAID_CREDENTIAL_KEYRING'] = KEYRING_JSON;
    const startedAt = new Date('2026-12-29T12:00:00.000Z');
    const endedAt = new Date('2026-12-29T12:00:04.000Z');

    const plaintextSource: WebSource = {
      url: 'https://legacy.example.com/article',
      title: 'Legacy Plaintext Source',
      domain: 'legacy.example.com',
    };

    const { prisma } = buildHydrationPrisma([
      // 1. Null webSources
      {
        id: 'run-null',
        triggerMessageId: 'trigger-1',
        status: 'completed',
        stepIndex: 1,
        failedSteps: 0,
        workingMs: 500,
        startedAt,
        endedAt,
        webSources: null,
      },
      // 2. Legacy plaintext JSON array containing one valid entry and one invalid entry
      {
        id: 'run-plaintext',
        triggerMessageId: 'trigger-1',
        status: 'completed',
        stepIndex: 1,
        failedSteps: 0,
        workingMs: 500,
        startedAt,
        endedAt,
        webSources: [
          plaintextSource,
          { url: 'javascript:alert(1)', title: 'Bad Scheme', domain: 'bad' },
          { broken: true },
        ],
      },
      // 3. Malformed non-array JSON object
      {
        id: 'run-object',
        triggerMessageId: 'trigger-1',
        status: 'completed',
        stepIndex: 1,
        failedSteps: 0,
        workingMs: 500,
        startedAt,
        endedAt,
        webSources: { not: 'an array' },
      },
      // 4. Corrupt sealed ciphertext (wrong AAD)
      {
        id: 'run-corrupt-seal',
        triggerMessageId: 'trigger-1',
        status: 'completed',
        stepIndex: 1,
        failedSteps: 0,
        workingMs: 500,
        startedAt,
        endedAt,
        webSources: sealJson([plaintextSource], 'message.parts', TEST_KEYRING),
      },
      // 5. Running run should be excluded from closed receipt sources
      {
        id: 'run-still-running',
        triggerMessageId: 'trigger-1',
        status: 'running',
        stepIndex: 1,
        failedSteps: 0,
        workingMs: 500,
        startedAt,
        endedAt: null,
        webSources: [
          {
            url: 'https://running.example.com/in-progress',
            title: 'In Progress',
            domain: 'running.example.com',
          },
        ],
      },
    ]);

    const response = await hydrateOwnedChat(
      prisma,
      { userId: 'user-1', botId: 'bot-1', threadId: 'thread-1' },
      new Request('http://localhost/bots/bot-1/chat?threadId=thread-1&view=slim'),
      'slim',
    );
    expect(response.ok).toBe(true);

    const body = (await response.json()) as ChatHydration;
    expect(body.receipts).toHaveLength(1);
    expect(body.receipts?.[0]?.webSources).toEqual([plaintextSource]);
  });
});
