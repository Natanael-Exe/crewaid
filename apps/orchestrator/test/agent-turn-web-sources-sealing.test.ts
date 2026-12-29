import { randomBytes } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';

import type { Keyring } from '../src/credentials/keyring.js';
import { MessageDecryptError, SEALED_PREFIX, sealJson } from '../src/credentials/message-cipher.js';
import { messageSealing, openStoredWebSources } from '../src/prisma/message-sealing.js';

function makeKeyring(version = 1): Keyring {
  const key = randomBytes(32);
  return {
    activeVersion: version,
    versions: [version],
    keyFor: (v) => (v === version ? key : undefined),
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

  it('refuses nested AgentTurn writes carrying webSources under Conversation or Bot while allowing nested writes without webSources', async () => {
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
    ).rejects.toThrow(/AgentTurn\.webSources is sealed/);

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
    ).rejects.toThrow(/AgentTurn\.webSources is sealed/);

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
    ).rejects.toThrow(/AgentTurn\.webSources is sealed/);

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
    ).rejects.toThrow(/Message rows are sealed/);
  });
});
