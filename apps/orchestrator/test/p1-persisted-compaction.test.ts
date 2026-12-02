import { randomBytes } from 'node:crypto';
import type { ChatMiddleware, ModelMessage } from '@tanstack/ai';
import { describe, expect, it, vi } from 'vitest';

import {
  COMPACTION_STATE_VERSION,
  parsePersistedCompactionState,
  resolveCoveredMessageId,
  stripImagesForCheckpoint,
  type PersistedCompactionState,
} from '../src/agent/execution/compaction-state.js';
import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';
import { PrivacyVault } from '../src/agent/execution/privacy-vault.js';
import {
  claimedAttachmentLoader,
  providerContext,
} from '../src/agent/execution/provider-context.js';
import { createPrismaMessageStore } from '../src/agent/persistence/prisma-message-store.js';
import { toolResultMessageId } from '../src/agent/persistence/transcript.js';
import { computerTools } from '../src/agent/computer-tools.js';
import { machineTools } from '../src/agent/machine-tools.js';
import type { ToolContext } from '../src/agent/tool-registry.js';
import type { ArtifactStore } from '../src/attachments/artifact-store.js';
import { AttachmentsService } from '../src/attachments/attachments.service.js';
import {
  MessageDecryptError,
  SEALED_PREFIX,
  openJson,
  sealJson,
} from '../src/credentials/message-cipher.js';
import type { Keyring } from '../src/credentials/keyring.js';
import { messageSealing } from '../src/prisma/message-sealing.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';

const ctx = { phase: 'beforeModel' } as Parameters<NonNullable<ChatMiddleware['onConfig']>>[0];

async function runOnConfig(
  middleware: readonly ChatMiddleware[],
  messages: ModelMessage[],
): Promise<ModelMessage[]> {
  let config = { messages, systemPrompts: [], tools: [] } as Parameters<
    NonNullable<ChatMiddleware['onConfig']>
  >[1];
  for (const mw of middleware) {
    const result = await mw.onConfig?.(ctx, config);
    if (result !== undefined && result !== null) config = { ...config, ...result };
  }
  return config.providerMessages ?? config.messages;
}

function makeKeyring(version = 1): Keyring {
  const key = randomBytes(32);
  return {
    activeVersion: version,
    versions: [version],
    keyFor: (v) => (v === version ? key : undefined),
  };
}

describe('PR 1.2b — Conversation.compactionState sealing & schema validation', () => {
  it('seals and opens conversation.compactionState with column-bound authentication', () => {
    const ring = makeKeyring(1);
    const state: PersistedCompactionState = {
      version: COMPACTION_STATE_VERSION,
      topicStartSequence: 0,
      throughSequence: 12,
      throughMessageId: 'msg_12',
      compacted: [
        { role: 'user', content: '<session_state>\nGoal: ship PR 1.2b\n</session_state>' },
      ],
    };
    const sealed = sealJson(state, 'conversation.compactionState', ring);
    expect(sealed.startsWith(SEALED_PREFIX)).toBe(true);
    expect(sealed).not.toContain('ship PR 1.2b');
    expect(openJson(sealed, 'conversation.compactionState', ring)).toEqual(state);
    // Ciphertext bound to conversation.compactionState cannot open under another column.
    expect(() => openJson(sealed, 'message.parts', ring)).toThrow(MessageDecryptError);
  });

  it('seals conversation.update compactionState via messageSealing and refuses nested compactionState writes', async () => {
    const ring = makeKeyring(1);
    const register = messageSealing(() => ring) as unknown as (client: {
      $extends: (def: unknown) => unknown;
    }) => {
      query: {
        $allModels: {
          $allOperations: (input: {
            model: string;
            operation: string;
            args: unknown;
            query: (args: unknown) => Promise<unknown>;
          }) => Promise<unknown>;
        };
      };
    };
    const ext = register({ $extends: (def) => def });
    const hook = ext.query.$allModels.$allOperations;

    let capturedWrite: unknown;
    const opened = await hook({
      model: 'Conversation',
      operation: 'update',
      args: {
        where: { id: 'conv_1' },
        data: { compactionState: { version: 1, secret: 'alice@example.com' } },
      },
      query: async (args) => {
        capturedWrite = args;
        return {
          id: 'conv_1',
          compactionState: (args as { data: { compactionState: unknown } }).data.compactionState,
        };
      },
    });
    const stored = (capturedWrite as { data: { compactionState: unknown } }).data.compactionState;
    expect(typeof stored).toBe('string');
    expect(String(stored).startsWith(SEALED_PREFIX)).toBe(true);
    expect(String(stored)).not.toContain('alice@example.com');
    expect((opened as { compactionState: unknown }).compactionState).toEqual({
      version: 1,
      secret: 'alice@example.com',
    });

    // Nested Bot.create({ conversation: { create: {} } }) without compactionState stays allowed.
    await expect(
      hook({
        model: 'Bot',
        operation: 'create',
        args: { data: { name: 'Clara', conversation: { create: {} } } },
        query: async () => ({ id: 'bot_1' }),
      }),
    ).resolves.toEqual({ id: 'bot_1' });

    // Nested write carrying compactionState is refused loudly.
    await expect(
      hook({
        model: 'Bot',
        operation: 'create',
        args: {
          data: {
            name: 'Clara',
            conversation: { create: { compactionState: { version: 1 } } },
          },
        },
        query: async () => ({ id: 'bot_1' }),
      }),
    ).rejects.toThrow(/Conversation\.compactionState is sealed/);
  });

  it('strips inline images and cache_control metadata before persisting compaction checkpoints', () => {
    const cleaned = stripImagesForCheckpoint([
      {
        id: 'u1',
        role: 'user',
        content: [
          {
            type: 'text',
            content: 'Look at this',
            metadata: { cache_control: { type: 'ephemeral' } },
          },
          { type: 'image', source: { type: 'data', mimeType: 'image/png', value: 'AAAA' } },
        ],
      },
    ]);
    expect(cleaned).toEqual([
      {
        id: 'u1',
        role: 'user',
        content: [
          { type: 'text', content: 'Look at this' },
          { type: 'text', content: '[earlier image omitted from compacted checkpoint]' },
        ],
      },
    ]);
    expect(
      parsePersistedCompactionState({
        version: 1,
        topicStartSequence: 0,
        throughSequence: 5,
        throughMessageId: 'm5',
        compacted: cleaned,
      }),
    ).not.toBeNull();
    expect(parsePersistedCompactionState({ version: 99 })).toBeNull();
  });

  it('resolves covered message ids identically to saveThread for user, assistant, in-run tool, and resumed-approval tool messages', () => {
    expect(
      resolveCoveredMessageId([{ id: 'm1', role: 'user', content: 'hi' }], {
        threadId: 't1',
        runId: 'r1',
      }),
    ).toBe('m1');
    expect(
      resolveCoveredMessageId(
        [
          { id: 'm1', role: 'user', content: 'hi' },
          { role: 'tool', toolCallId: 'call_7', content: 'ok' },
        ],
        { threadId: 't1', runId: 'r1' },
      ),
    ).toBe(toolResultMessageId('t1', 'r1', 'call_7'));
    // Resumed approval tool result belongs to the caller assistant's originating run.
    const priorAssistant = {
      id: 'a_prior',
      role: 'assistant' as const,
      content: '',
      toolCalls: [
        { id: 'call_9', type: 'function' as const, function: { name: 'shell', arguments: '{}' } },
      ],
      metadata: { tanstack: { run: { id: 'r_old' } } },
    } as ModelMessage;
    expect(
      resolveCoveredMessageId(
        [
          { id: 'm1', role: 'user', content: 'run it' },
          priorAssistant,
          { role: 'tool', toolCallId: 'call_9', content: 'approved output' },
        ],
        { threadId: 't1', runId: 'r_resume' },
      ),
    ).toBe(toolResultMessageId('t1', 'r_old', 'call_9'));
  });
});

describe('PR 1.2b — partial loadForModel, saveCompactionState, and incremental saveThread', () => {
  const THREAD = 'conv_1';
  const BOT = 'bot_1';
  const USER = 'user_1';
  const RUN = 'run_2';

  function makeMockPrisma(input: {
    compactionState: unknown;
    topicStartSeq: number;
    boundaryExists: boolean;
    rows: {
      id: string;
      sequence: number;
      author: 'USER' | 'BOT' | 'TOOL';
      fromBotId: string | null;
      runId: string | null;
      content: string;
      parts: unknown;
      createdAt: Date;
    }[];
  }) {
    const findManyCalls: unknown[] = [];
    const createdRows: unknown[] = [];
    const updatedConversations: unknown[] = [];
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ botId: BOT }]),
      agentTurn: {
        findFirst: vi.fn().mockResolvedValue({ id: RUN, workerId: null, driverEpoch: null }),
      },
      message: {
        findFirst: vi
          .fn()
          .mockImplementation(async (args: { where?: { startsTopic?: boolean; id?: string } }) => {
            if (args.where?.startsTopic === true) {
              return input.topicStartSeq > 0 ? { sequence: input.topicStartSeq } : null;
            }
            const found = input.rows.find((r) => r.id === args.where?.id);
            return found === undefined ? null : { id: found.id, sequence: found.sequence };
          }),
        findMany: vi.fn().mockImplementation(async (args: unknown) => {
          findManyCalls.push(args);
          return [];
        }),
        create: vi.fn().mockImplementation(async (args: unknown) => {
          createdRows.push(args);
          return {};
        }),
        update: vi.fn().mockResolvedValue({}),
        count: vi.fn().mockResolvedValue(0),
      },
      conversation: {
        update: vi.fn().mockImplementation(async (args: unknown) => {
          updatedConversations.push(args);
          return {};
        }),
      },
    };
    const prisma = {
      conversation: {
        findFirst: vi.fn().mockResolvedValue({
          id: THREAD,
          botId: BOT,
          compactionState: input.compactionState,
        }),
      },
      message: {
        findFirst: vi
          .fn()
          .mockImplementation(async (args: { where?: { startsTopic?: boolean; id?: string } }) => {
            if (args.where?.startsTopic === true) {
              return input.topicStartSeq > 0 ? { sequence: input.topicStartSeq } : null;
            }
            return input.boundaryExists ? { id: args.where?.id ?? 'm10' } : null;
          }),
        findMany: vi
          .fn()
          .mockImplementation(async (args: { where: { sequence: { gt: number } } }) => {
            findManyCalls.push(args);
            return input.rows.filter((row) => row.sequence > args.where.sequence.gt);
          }),
      },
      $transaction: vi
        .fn()
        .mockImplementation(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaService;
    return { prisma, tx, findManyCalls, createdRows, updatedConversations };
  }

  it('loads only messages after a valid persisted compactionState and saves incrementally without re-reading unchanged rows', async () => {
    const now = new Date('2026-12-01T12:00:00Z');
    const persistedState: PersistedCompactionState = {
      version: 1,
      topicStartSequence: 0,
      throughSequence: 10,
      throughMessageId: 'm10',
      compacted: [{ role: 'user', content: '<session_state>\nGoal: ship\n</session_state>' }],
    };
    const rows = [
      {
        id: 'm10',
        sequence: 10,
        author: 'BOT' as const,
        fromBotId: BOT,
        runId: 'run_1',
        content: 'old reply',
        parts: { role: 'assistant', content: 'old reply' },
        createdAt: now,
      },
      {
        id: 'm11',
        sequence: 11,
        author: 'USER' as const,
        fromBotId: null,
        runId: null,
        content: 'next question',
        parts: { role: 'user', content: 'next question' },
        createdAt: now,
      },
      {
        id: 'm12',
        sequence: 12,
        author: 'BOT' as const,
        fromBotId: BOT,
        runId: 'run_1',
        content: 'previous answer',
        parts: {
          role: 'assistant',
          content: 'previous answer',
          metadata: { tanstack: { run: { id: 'run_1' } } },
        },
        createdAt: now,
      },
    ];
    const { prisma, tx, createdRows, updatedConversations } = makeMockPrisma({
      compactionState: persistedState,
      topicStartSeq: 0,
      boundaryExists: true,
      rows,
    });

    const store = createPrismaMessageStore(prisma, { userId: USER, runId: RUN });
    const loaded = await store.loadThread(THREAD);
    // Only rows with sequence > 10 were loaded.
    expect(loaded.map((m) => m.id)).toEqual(['m11', 'm12']);
    expect(store.readCompactionState()).toEqual(persistedState);

    // Incremental save with 1 brand-new assistant message: unchanged m11 and m12 are NOT queried!
    await store.saveThread(THREAD, [
      ...loaded,
      { id: 'm13', role: 'assistant', content: 'fresh answer' },
    ]);
    expect(tx.message.findMany).toHaveBeenCalledTimes(1);
    expect(tx.message.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['m13'] } } }),
    );
    expect(createdRows).toHaveLength(1);
    // Omitted-row count starts after the checkpoint sequence (10), not 0.
    expect(tx.message.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ sequence: { gt: 10 } }),
      }),
    );

    // Saving the exact same array again skips tx.message.findMany completely (0 dirty rows),
    // while still running lockOwnedThread ($queryRaw FOR UPDATE).
    tx.message.findMany.mockClear();
    await store.saveThread(THREAD, [
      ...loaded,
      { id: 'm13', role: 'assistant', content: 'fresh answer' },
    ]);
    expect(tx.message.findMany).not.toHaveBeenCalled();

    // Persisting a new checkpoint records throughSequence and strips images.
    await store.saveCompactionState(THREAD, {
      throughMessageId: 'm12',
      compacted: [{ role: 'user', content: '<session_state>\nUpdated\n</session_state>' }],
    });
    expect(updatedConversations).toHaveLength(1);
    expect(updatedConversations[0]).toEqual({
      where: { id: THREAD },
      data: {
        compactionState: {
          version: 1,
          topicStartSequence: 0,
          throughSequence: 12,
          throughMessageId: 'm12',
          compacted: [{ role: 'user', content: '<session_state>\nUpdated\n</session_state>' }],
        },
      },
    });
  });

  it('ignores persisted compactionState after /new advances topicStartSequence', async () => {
    const now = new Date('2026-12-01T12:00:00Z');
    const { prisma } = makeMockPrisma({
      compactionState: {
        version: 1,
        topicStartSequence: 0,
        throughSequence: 10,
        throughMessageId: 'm10',
        compacted: [{ role: 'user', content: 'stale summary' }],
      },
      topicStartSeq: 15,
      boundaryExists: true,
      rows: [
        {
          id: 'm16',
          sequence: 16,
          author: 'USER',
          fromBotId: null,
          runId: null,
          content: 'fresh topic',
          parts: { role: 'user', content: 'fresh topic' },
          createdAt: now,
        },
      ],
    });
    const store = createPrismaMessageStore(prisma, { userId: USER, runId: RUN });
    const loaded = await store.loadThread(THREAD);
    expect(store.readCompactionState()).toBeNull();
    expect(loaded.map((m) => m.id)).toEqual(['m16']);
  });
});

describe('PR 1.2b — PrivacyVault cross-turn continuity with persisted compaction head', () => {
  const request = { tools: {}, instructions: { botPrompt: 'You are Clara.' } } as ExecutionRequest;
  const noAttachments = (_request: ExecutionRequest, ids: readonly string[]) =>
    Promise.resolve(new Map(ids.map((id) => [id, []] as const)));

  it('redacts the persisted compacted head first so placeholders remain stable and resolvable across turns', async () => {
    const persistedHead: ModelMessage[] = [
      {
        role: 'user',
        content: '<session_state>\nGoal: invoice alice@example.com for Q4.\n</session_state>',
      },
    ];
    const postCheckpoint: ModelMessage[] = [
      { id: 'a1', role: 'assistant', content: 'Checked invoice.' },
      { id: 'u2', role: 'user', content: 'Also cc bob@example.com.' },
    ];

    const turn2Vault = new PrivacyVault();
    const turn2Sent = await runOnConfig(
      [
        providerContext(
          request,
          { kind: 'anthropic', vision: false },
          noAttachments,
          undefined,
          turn2Vault,
          () => persistedHead,
        ),
      ],
      postCheckpoint,
    );

    // Persisted head starts the prompt (with assistant reply right after preserved — not dropped by fromFirstUserTurn).
    expect(turn2Sent).toHaveLength(3);
    expect(String(turn2Sent[0]?.content)).toContain('[[EMAIL_1]]');
    expect(String(turn2Sent[0]?.content)).not.toContain('alice@example.com');
    expect(turn2Sent[1]?.role).toBe('assistant');
    expect(String(turn2Sent[2]?.content)).toContain('[[EMAIL_2]]');
    expect(turn2Vault.resolveText('Sent to [[EMAIL_1]] and [[EMAIL_2]]')).toBe(
      'Sent to alice@example.com and bob@example.com',
    );

    // Turn 3 with a fresh vault and one more message gets byte-identical tokens for head + u2.
    const turn3Vault = new PrivacyVault();
    const turn3Sent = await runOnConfig(
      [
        providerContext(
          request,
          { kind: 'anthropic', vision: false },
          noAttachments,
          undefined,
          turn3Vault,
          () => persistedHead,
        ),
      ],
      [
        ...postCheckpoint,
        { id: 'a2', role: 'assistant', content: 'Done.' },
        { id: 'u3', role: 'user', content: 'Thanks!' },
      ],
    );
    expect(turn3Sent.slice(0, 3)).toEqual(turn2Sent);
  });
});

describe('PR 1.2b — batched model attachment hydration', () => {
  it('fetches attachments for multiple messages in one query and hydrates bytes only for the newest 2 images', async () => {
    const findMany = vi.fn().mockResolvedValue([
      {
        id: 'a1',
        messageId: 'm1',
        filename: 'first.png',
        mimeType: 'image/png',
        kind: 'FILE',
        storageKey: 'k1',
      },
      {
        id: 'a2',
        messageId: 'm2',
        filename: 'second.png',
        mimeType: 'image/png',
        kind: 'FILE',
        storageKey: 'k2',
      },
      {
        id: 'a3',
        messageId: 'm3',
        filename: 'third.png',
        mimeType: 'image/png',
        kind: 'FILE',
        storageKey: 'k3',
      },
      {
        id: 'a4',
        messageId: 'm3',
        filename: 'notes.pdf',
        mimeType: 'application/pdf',
        kind: 'FILE',
        storageKey: 'k4',
      },
    ]);
    const get = vi.fn().mockImplementation(async (key: string) => Buffer.from(`bytes:${key}`));
    const prisma = { attachment: { findMany } } as unknown as PrismaService;
    const artifacts = { get } as unknown as ArtifactStore;
    const service = new AttachmentsService(prisma, {} as never, artifacts);

    const loader = claimedAttachmentLoader(service);
    const request = {
      model: { userId: 'u1', modelRef: 'default' },
      botId: 'b1',
    } as ExecutionRequest;
    const loaded = await loader(request, ['m1', 'm2', 'm3'], true);

    expect(findMany).toHaveBeenCalledTimes(1);
    // Only the 2 newest images (k2 and k3) were read from object storage; k1 and notes.pdf were not.
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledWith('k2');
    expect(get).toHaveBeenCalledWith('k3');
    expect(loaded.get('m1')).toEqual([
      { filename: 'first.png', mimeType: 'image/png', kind: 'FILE', omitted: true },
    ]);
    expect(loaded.get('m2')?.[0]?.data).toEqual(Buffer.from('bytes:k2'));
    expect(loaded.get('m3')?.[0]?.data).toEqual(Buffer.from('bytes:k3'));
    expect(loaded.get('m3')?.[1]).toEqual({
      filename: 'notes.pdf',
      mimeType: 'application/pdf',
      kind: 'FILE',
    });

    // providerContext turns omitted older images into a compact text note instead of an image part.
    const sent = await runOnConfig(
      [
        providerContext(
          { tools: {}, instructions: {} } as ExecutionRequest,
          { kind: 'anthropic', vision: true },
          async () => loaded,
        ),
      ],
      [
        { id: 'm1', role: 'user', content: 'old pic' },
        { id: 'm2', role: 'user', content: 'newer pic' },
      ],
    );
    const firstParts = sent[0]?.content as Array<{ type: string; content?: string }>;
    expect(
      firstParts.some(
        (p) =>
          p.type === 'text' &&
          p.content?.includes('Earlier image attachment "first.png" was omitted'),
      ),
    ).toBe(true);
    expect(
      Array.isArray(sent[1]?.content) && sent[1]?.content.some((p) => p.type === 'image'),
    ).toBe(true);
  });
});

describe('PR 1.2b — compressed JPEG screenshots with legacy PNG compatibility', () => {
  it('requests JPEG quality 80 for browser screenshot and keeps PNG fallback for legacy rows', async () => {
    const screenshot = vi.fn().mockResolvedValue(Buffer.from('jpeg-bytes'));
    const entry = computerTools({
      machines: { ensureSeatFor: vi.fn() },
    }).find((t) => t.name === 'screenshot');
    const built = entry!.build({
      userId: 'u1',
      botId: 'b1',
      attachmentHost: async () => 'm1',
      trigger: { id: 't1', chainId: null, hopCount: 0 },
      browser: async () => ({ screenshot }) as never,
      session: async () => ({}) as never,
      useIdentity: async () => ({}) as never,
    } as ToolContext) as unknown as {
      execute: (
        input: object,
        opts: object,
      ) => Promise<{ bytes: number; base64: string; mediaType: string }>;
      toModelOutput: (args: {
        output: unknown;
        input: object;
        toolCallId: string;
      }) => Promise<{ value: Array<{ mediaType?: string }> }>;
    };
    const out = await built.execute({}, {});
    expect(screenshot).toHaveBeenCalledWith(undefined, { format: 'jpeg', quality: 80 });
    expect(out.mediaType).toBe('image/jpeg');
    expect(
      (await built.toModelOutput({ output: out, input: {}, toolCallId: 'c1' })).value[0]?.mediaType,
    ).toBe('image/jpeg');
    // Legacy row without mediaType still projects as image/png.
    expect(
      (
        await built.toModelOutput({
          output: { bytes: 4, base64: 'AAAA' },
          input: {},
          toolCallId: 'c2',
        })
      ).value[0]?.mediaType,
    ).toBe('image/png');
  });

  it('captures desktop screen as JPEG quality 80 via scrot -q 80 and keeps PNG fallback for legacy rows', async () => {
    const commands: string[] = [];
    const entry = machineTools({
      machines: {
        ensureSeatFor: async () => ({
          display: ':99',
          widthPx: 1280,
          heightPx: 800,
          dbusAddress: '',
        }),
      },
      attachments: { storeFromBot: vi.fn() },
    }).find((t) => t.name === 'capture_screen');
    const built = entry!.build({
      userId: 'u1',
      botId: 'b1',
      attachmentHost: async () => 'm1',
      trigger: { id: 't1', chainId: null, hopCount: 0 },
      browser: async () => ({}) as never,
      session: async () =>
        ({
          run: async ({ command }: { command: string }) => {
            commands.push(command);
            return { exitCode: 0, stdout: '', stderr: '' };
          },
          readBinaryFile: async () => Buffer.from('jpeg-screen'),
        }) as never,
      useIdentity: async () => ({}) as never,
    } as ToolContext) as unknown as {
      execute: (
        input: object,
        opts: object,
      ) => Promise<{
        path: string;
        mediaType: string;
        base64: string;
        bytes: number;
        widthPx: number;
        heightPx: number;
      }>;
      toModelOutput: (args: {
        output: unknown;
        input: object;
        toolCallId: string;
      }) => Promise<{ value: Array<{ mediaType?: string }> }>;
    };
    const out = await built.execute({}, {});
    expect(commands[0]).toContain('scrot -q 80 ');
    expect(out.path.endsWith('.jpg')).toBe(true);
    expect(out.mediaType).toBe('image/jpeg');
    expect(
      (await built.toModelOutput({ output: out, input: {}, toolCallId: 'c3' })).value[0]?.mediaType,
    ).toBe('image/jpeg');
    expect(
      (
        await built.toModelOutput({
          output: { bytes: 4, base64: 'AAAA', path: '/a/b.png', widthPx: 1280, heightPx: 800 },
          input: {},
          toolCallId: 'c4',
        })
      ).value[0]?.mediaType,
    ).toBe('image/png');
  });
});
