import { randomBytes } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';

import type { Keyring } from '../src/credentials/keyring.js';
import {
  MessageDecryptError,
  SEALED_PREFIX,
  openJson,
  sealJson,
  sealedVersion,
} from '../src/credentials/message-cipher.js';
import { sealStoredMessages } from '../src/messages/seal-stored-messages.js';
import {
  SealedNestedWriteError,
  messageSealing,
  openStoredWebSources,
} from '../src/prisma/message-sealing.js';

function makeKeyring(version = 1): Keyring {
  const key = randomBytes(32);
  return {
    activeVersion: version,
    versions: [version],
    keyFor: (v) => (v === version ? key : undefined),
  };
}

function makeMultiKeyring(keys: Readonly<Record<number, Buffer>>, activeVersion: number): Keyring {
  const versions = Object.keys(keys).map(Number);
  return {
    activeVersion,
    versions,
    keyFor: (v) => keys[v],
  };
}

type SealingHook = (input: {
  model: string;
  operation: string;
  args: unknown;
  query: (args: unknown) => Promise<unknown>;
}) => Promise<unknown>;

function makeHook(resolve: () => Keyring | null): SealingHook {
  const register = messageSealing(resolve) as unknown as (client: {
    $extends: (def: unknown) => unknown;
  }) => {
    query: {
      $allModels: {
        $allOperations: SealingHook;
      };
    };
  };
  const ext = register({ $extends: (def) => def });
  return ext.query.$allModels.$allOperations;
}

describe('AgentTurn.webSources at-rest sealing', () => {
  const sampleSources = [
    {
      url: 'https://example.com',
      title: 'Secret Title',
      domain: 'example.com',
    },
  ];

  it('seals agentTurn.updateMany webSources on write without mutating caller data', async () => {
    const testKeyring = makeKeyring(1);
    const hook = makeHook(() => testKeyring);

    const inputData = { webSources: sampleSources };
    let capturedArgs: unknown;

    const result = await hook({
      model: 'AgentTurn',
      operation: 'updateMany',
      args: {
        where: { id: 'turn_1' },
        data: inputData,
      },
      query: async (args) => {
        capturedArgs = args;
        return { count: 1 };
      },
    });

    expect(result).toEqual({ count: 1 });
    const stored = (capturedArgs as { data: { webSources: unknown } }).data.webSources;
    expect(typeof stored).toBe('string');
    expect(String(stored).startsWith(SEALED_PREFIX)).toBe(true);
    const serialized = JSON.stringify(capturedArgs);
    expect(serialized).not.toContain('Secret Title');
    expect(serialized).not.toContain('https://example.com');
    // Caller object stays untouched so retries never double-seal.
    expect(inputData.webSources).toEqual(sampleSources);
  });

  it('leaves null and Prisma.DbNull webSources unsealed and passes through when keyring is null', async () => {
    const testKeyring = makeKeyring(1);
    const hookWithRing = makeHook(() => testKeyring);

    let capturedDbNull: unknown;
    await hookWithRing({
      model: 'AgentTurn',
      operation: 'update',
      args: { where: { id: 'turn_1' }, data: { webSources: Prisma.DbNull } },
      query: async (args) => {
        capturedDbNull = args;
        return { id: 'turn_1', webSources: null };
      },
    });
    expect((capturedDbNull as { data: { webSources: unknown } }).data.webSources).toBe(
      Prisma.DbNull,
    );

    const hookWithoutRing = makeHook(() => null);
    let capturedUnsealed: unknown;
    await hookWithoutRing({
      model: 'AgentTurn',
      operation: 'updateMany',
      args: { where: { id: 'turn_1' }, data: { webSources: sampleSources } },
      query: async (args) => {
        capturedUnsealed = args;
        return { count: 1 };
      },
    });
    expect((capturedUnsealed as { data: { webSources: unknown } }).data.webSources).toEqual(
      sampleSources,
    );
  });

  it('opens webSources when reading an agentTurn directly or via bot.turns / conversation.runs', async () => {
    const testKeyring = makeKeyring(1);
    const hook = makeHook(() => testKeyring);

    let sealedEnvelope: unknown;
    await hook({
      model: 'AgentTurn',
      operation: 'updateMany',
      args: { where: { id: 'turn_1' }, data: { webSources: sampleSources } },
      query: async (args) => {
        sealedEnvelope = (args as { data: { webSources: unknown } }).data.webSources;
        return { count: 1 };
      },
    });
    expect(typeof sealedEnvelope).toBe('string');

    // Direct AgentTurn read.
    const directRead = (await hook({
      model: 'AgentTurn',
      operation: 'findUnique',
      args: { where: { id: 'turn_1' } },
      query: async () => ({ id: 'turn_1', webSources: sealedEnvelope }),
    })) as { id: string; webSources: unknown };
    expect(directRead.webSources).toEqual(sampleSources);

    // Included through Bot.turns.
    const botRead = (await hook({
      model: 'Bot',
      operation: 'findUnique',
      args: { where: { id: 'bot_1' }, include: { turns: true } },
      query: async () => ({
        id: 'bot_1',
        turns: [{ id: 'turn_1', webSources: sealedEnvelope }],
      }),
    })) as { id: string; turns: { id: string; webSources: unknown }[] };
    expect(botRead.turns[0]?.webSources).toEqual(sampleSources);

    // Included through Conversation.runs.
    const conversationRead = (await hook({
      model: 'Conversation',
      operation: 'findUnique',
      args: { where: { id: 'conv_1' }, include: { runs: true } },
      query: async () => ({
        id: 'conv_1',
        runs: [{ id: 'turn_1', webSources: sealedEnvelope }],
      }),
    })) as { id: string; runs: { id: string; webSources: unknown }[] };
    expect(conversationRead.runs[0]?.webSources).toEqual(sampleSources);
  });

  it('openStoredWebSources opens sealed envelopes, preserves null/undefined and legacy plaintext arrays, and rejects mismatched AAD', async () => {
    const testKeyring = makeKeyring(1);
    const hook = makeHook(() => testKeyring);

    let sealedEnvelope: unknown;
    await hook({
      model: 'AgentTurn',
      operation: 'create',
      args: { data: { id: 'turn_2', webSources: sampleSources } },
      query: async (args) => {
        sealedEnvelope = (args as { data: { webSources: unknown } }).data.webSources;
        return { id: 'turn_2', webSources: sealedEnvelope };
      },
    });

    expect(openStoredWebSources(sealedEnvelope, testKeyring)).toEqual(sampleSources);
    expect(openStoredWebSources(null, testKeyring)).toBeNull();
    expect(openStoredWebSources(undefined, testKeyring)).toBeUndefined();

    const legacyPlaintext = [{ url: 'https://a.test', title: 'A', domain: 'a.test' }];
    expect(openStoredWebSources(legacyPlaintext, testKeyring)).toEqual(legacyPlaintext);

    // Ciphertext sealed for a different column must not open as agentTurn.webSources.
    const wrongColumnSealed = sealJson(sampleSources, 'message.parts', testKeyring);
    expect(() => openStoredWebSources(wrongColumnSealed, testKeyring)).toThrow(MessageDecryptError);
  });

  it('refuses nested AgentTurn writes carrying webSources under Conversation, Bot, Message, or RunEvent while allowing nested writes without webSources', async () => {
    const testKeyring = makeKeyring(1);
    const hook = makeHook(() => testKeyring);

    // Nested AgentTurn write WITHOUT webSources stays allowed.
    await expect(
      hook({
        model: 'Bot',
        operation: 'update',
        args: {
          where: { id: 'bot_1' },
          data: { turns: { create: { triggerMessageId: 'm_1', conversationId: 'c_1' } } },
        },
        query: async () => ({ id: 'bot_1' }),
      }),
    ).resolves.toEqual({ id: 'bot_1' });

    // Nested AgentTurn write under Message WITHOUT webSources stays allowed.
    await expect(
      hook({
        model: 'Message',
        operation: 'update',
        args: {
          where: { id: 'm1' },
          data: { run: { update: { status: 'completed' } } },
        },
        query: async () => ({ id: 'm1' }),
      }),
    ).resolves.toEqual({ id: 'm1' });

    // Nested AgentTurn create with webSources under Bot is refused.
    await expect(
      hook({
        model: 'Bot',
        operation: 'update',
        args: {
          where: { id: 'bot_1' },
          data: {
            turns: {
              create: {
                triggerMessageId: 'm_1',
                conversationId: 'c_1',
                webSources: sampleSources,
              },
            },
          },
        },
        query: async () => ({ id: 'bot_1' }),
      }),
    ).rejects.toThrow(SealedNestedWriteError);

    // Nested AgentTurn update with webSources under Conversation is refused.
    await expect(
      hook({
        model: 'Conversation',
        operation: 'update',
        args: {
          where: { id: 'conv_1' },
          data: {
            runs: {
              update: {
                where: { id: 'turn_1' },
                data: { webSources: sampleSources },
              },
            },
          },
        },
        query: async () => ({ id: 'conv_1' }),
      }),
    ).rejects.toThrow(SealedNestedWriteError);

    // Nested AgentTurn createMany with webSources under Conversation is refused.
    await expect(
      hook({
        model: 'Conversation',
        operation: 'update',
        args: {
          where: { id: 'conv_1' },
          data: {
            runs: {
              createMany: {
                data: [
                  {
                    botId: 'bot_1',
                    triggerMessageId: 'm_1',
                    webSources: sampleSources,
                  },
                ],
              },
            },
          },
        },
        query: async () => ({ id: 'conv_1' }),
      }),
    ).rejects.toThrow(SealedNestedWriteError);

    // Nested AgentTurn update with webSources under Message is refused.
    await expect(
      hook({
        model: 'Message',
        operation: 'update',
        args: {
          where: { id: 'm1' },
          data: {
            run: {
              update: {
                webSources: sampleSources,
              },
            },
          },
        },
        query: async () => ({ id: 'm1' }),
      }),
    ).rejects.toThrow(SealedNestedWriteError);

    // Nested AgentTurn update with webSources under RunEvent is refused.
    await expect(
      hook({
        model: 'RunEvent',
        operation: 'update',
        args: {
          where: { id: 1n },
          data: {
            run: {
              update: {
                webSources: sampleSources,
              },
            },
          },
        },
        query: async () => ({ id: 1n }),
      }),
    ).rejects.toThrow(SealedNestedWriteError);

    // Nested Message write under AgentTurn is still refused.
    await expect(
      hook({
        model: 'AgentTurn',
        operation: 'update',
        args: {
          where: { id: 'turn_1' },
          data: {
            messages: {
              create: { conversationId: 'conv_1', author: 'BOT', content: 'hi' },
            },
          },
        },
        query: async () => ({ id: 'turn_1' }),
      }),
    ).rejects.toThrow(SealedNestedWriteError);
  });

  it('sealStoredMessages backfills plaintext AgentTurn.webSources, rotates older key versions, and is idempotent on a second pass', async () => {
    const key1 = randomBytes(32);
    const key2 = randomBytes(32);
    const key99 = randomBytes(32);
    const ringV1 = makeMultiKeyring({ 1: key1 }, 1);
    const ringV1V2 = makeMultiKeyring({ 1: key1, 2: key2 }, 2);
    const ringV2Only = makeMultiKeyring({ 2: key2 }, 2);
    const ringRetired = makeMultiKeyring({ 99: key99 }, 99);

    const legacySources = [
      { url: 'https://legacy.example', title: 'Legacy Source', domain: 'legacy.example' },
    ];
    const rotatedSources = [
      { url: 'https://rotated.example', title: 'Rotated Source', domain: 'rotated.example' },
    ];
    const activeSources = [
      { url: 'https://active.example', title: 'Active Source', domain: 'active.example' },
    ];

    const turns = new Map<string, unknown>([
      ['turn_1_null', null],
      ['turn_2_plaintext', legacySources],
      ['turn_3_v1', sealJson(rotatedSources, 'agentTurn.webSources', ringV1)],
      ['turn_4_v2', sealJson(activeSources, 'agentTurn.webSources', ringV2Only)],
      ['turn_5_unreadable', sealJson(sampleSources, 'agentTurn.webSources', ringRetired)],
    ]);

    const fakePrisma = {
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
        const sql = strings.join('?');
        if (!sql.includes('FROM "AgentTurn"')) return [];
        const after = String(values[0]);
        const currentLike = String(values[1]);
        const currentPrefix = currentLike.endsWith('%')
          ? currentLike.slice(0, -1)
          : currentLike;
        const matched: Array<{ id: string; webSources: unknown }> = [];
        for (const [id, webSources] of [...turns.entries()].sort(([a], [b]) =>
          a.localeCompare(b),
        )) {
          if (id <= after) continue;
          if (webSources === null) continue;
          if (typeof webSources === 'string' && webSources.startsWith(currentPrefix)) continue;
          matched.push({ id, webSources });
        }
        return matched;
      },
      $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]): Promise<number> => {
        const sql = strings.join('?');
        if (!sql.includes('UPDATE "AgentTurn"')) return 0;
        const nextJson = String(values[0]);
        const id = String(values[1]);
        const expectedPrevJson = String(values[2]);
        const currentVal = turns.get(id);
        if (JSON.stringify(currentVal) !== expectedPrevJson) return 0;
        turns.set(id, JSON.parse(nextJson) as unknown);
        return 1;
      },
    } as unknown as PrismaClient;

    // Pass 1 under v1: backfills plaintext turn_2_plaintext; skips null and already-v1 turn_3_v1.
    // turn_4_v2 and turn_5_unreadable cannot open under v1-only ring so they count as unreadable.
    const passV1 = await sealStoredMessages(fakePrisma, ringV1);
    expect(passV1).toEqual({
      messages: 0,
      runEvents: 0,
      compactionStates: 0,
      webSources: 1,
      unreadable: 2,
    });
    expect(sealedVersion(turns.get('turn_2_plaintext'))).toBe(1);
    expect(openJson(turns.get('turn_2_plaintext'), 'agentTurn.webSources', ringV1)).toEqual(
      legacySources,
    );
    expect(turns.get('turn_1_null')).toBeNull();

    // Pass 2 under v1+v2 (active v2): rotates turn_2_plaintext and turn_3_v1 from v1 -> v2,
    // skips turn_1_null and already-v2 turn_4_v2, leaves turn_5_unreadable untouched.
    const passRotate = await sealStoredMessages(fakePrisma, ringV1V2);
    expect(passRotate).toEqual({
      messages: 0,
      runEvents: 0,
      compactionStates: 0,
      webSources: 2,
      unreadable: 1,
    });
    expect(sealedVersion(turns.get('turn_2_plaintext'))).toBe(2);
    expect(sealedVersion(turns.get('turn_3_v1'))).toBe(2);
    expect(sealedVersion(turns.get('turn_4_v2'))).toBe(2);

    // Retiring key v1: all rotated rows still open cleanly with only v2 in the keyring.
    expect(openJson(turns.get('turn_2_plaintext'), 'agentTurn.webSources', ringV2Only)).toEqual(
      legacySources,
    );
    expect(openJson(turns.get('turn_3_v1'), 'agentTurn.webSources', ringV2Only)).toEqual(
      rotatedSources,
    );
    expect(openJson(turns.get('turn_4_v2'), 'agentTurn.webSources', ringV2Only)).toEqual(
      activeSources,
    );

    // Second pass under v2 after rotation performs zero updates.
    const secondPass = await sealStoredMessages(fakePrisma, ringV1V2);
    expect(secondPass.webSources).toBe(0);
    expect(secondPass.unreadable).toBe(1);
  });
});
