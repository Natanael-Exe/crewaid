import { BadRequestException, ConflictException } from '@nestjs/common';
import type { ProviderConnection, ProviderKind as DbProviderKind } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import type { CredentialService } from '../src/credentials/credential.service.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { ProviderConnectionsService } from '../src/providers/provider-connections.service.js';

interface CreateConnectionData {
  userId: string;
  kind: DbProviderKind;
  name: string;
  endpoint: string | null;
}

function createFixture() {
  const userId = 'usr_exa_test';
  const rows = new Map<string, ProviderConnection>();
  const createdPayloads: CreateConnectionData[] = [];
  const credentialCalls: Array<{ userId: string; connectionId: string; apiKey: string }> = [];
  let nextId = 1;

  const prismaStub = {
    providerConnection: {
      count: async (args: { where: { userId: string; kind: DbProviderKind } }) => {
        let total = 0;
        for (const row of rows.values()) {
          if (row.userId === args.where.userId && row.kind === args.where.kind) {
            total += 1;
          }
        }
        return total;
      },
      create: async (args: { data: CreateConnectionData }) => {
        createdPayloads.push(args.data);
        const now = new Date('2026-12-29T00:00:00.000Z');
        const row: ProviderConnection = {
          id: `conn_exa_${String(nextId++)}`,
          userId: args.data.userId,
          kind: args.data.kind,
          name: args.data.name,
          endpoint: args.data.endpoint,
          authKind: 'API_KEY',
          state: 'NEEDS_CREDENTIAL',
          credentialCiphertext: null,
          credentialKeyVersion: null,
          credentialSetAt: null,
          createdAt: now,
          updatedAt: now,
        };
        rows.set(row.id, row);
        return row;
      },
      findFirst: async (args: { where: { id: string; userId: string } }) => {
        const row = rows.get(args.where.id);
        return row !== undefined && row.userId === args.where.userId ? row : null;
      },
    },
  };

  const credentialsStub = {
    setCredential: async (ownerId: string, connectionId: string, apiKey: string) => {
      credentialCalls.push({ userId: ownerId, connectionId, apiKey });
      const row = rows.get(connectionId);
      if (row === undefined || row.userId !== ownerId) return false;
      const now = new Date('2026-12-29T00:01:00.000Z');
      rows.set(connectionId, {
        ...row,
        state: 'ACTIVE',
        credentialCiphertext: `sealed:${apiKey.length}`,
        credentialKeyVersion: 1,
        credentialSetAt: now,
        updatedAt: now,
      });
      return true;
    },
  };

  const service = new ProviderConnectionsService(
    prismaStub as unknown as PrismaService,
    credentialsStub as unknown as CredentialService,
  );

  return { userId, rows, createdPayloads, credentialCalls, service };
}

describe('ProviderConnectionsService — BYOK Exa connection', () => {
  it('creates an EXA connection, stores the key through CredentialService, and never returns plaintext', async () => {
    const fx = createFixture();
    const created = await fx.service.create(fx.userId, {
      kind: 'exa',
      name: 'Exa',
      apiKey: 'exa-key',
    });

    expect(fx.createdPayloads).toEqual([
      { userId: fx.userId, kind: 'EXA', name: 'Exa', endpoint: null },
    ]);
    expect(fx.credentialCalls).toEqual([
      { userId: fx.userId, connectionId: created.id, apiKey: 'exa-key' },
    ]);
    expect(created.kind).toBe('exa');
    expect(created.name).toBe('Exa');
    expect(created.state).toBe('ACTIVE');
    expect(created.hasCredential).toBe(true);
    expect(created.credentialSetAt).toBeInstanceOf(Date);
    expect(JSON.stringify(created)).not.toContain('exa-key');
    expect(JSON.stringify(created)).not.toContain('credentialCiphertext');
  });

  it('rejects a second Exa connection for the same user with ConflictException', async () => {
    const fx = createFixture();
    await fx.service.create(fx.userId, {
      kind: 'exa',
      name: 'Exa',
      apiKey: 'exa-key',
    });

    await expect(
      fx.service.create(fx.userId, { kind: 'exa', name: 'Exa 2' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(fx.rows.size).toBe(1);
  });

  it('rejects createModel on an EXA connection with BadRequestException', async () => {
    const fx = createFixture();
    const created = await fx.service.create(fx.userId, {
      kind: 'exa',
      name: 'Exa',
      apiKey: 'exa-key',
    });

    const attempt = fx.service.createModel(fx.userId, created.id, {
      upstreamModelId: 'exa-search',
      label: 'Exa Search',
      contextWindow: 128_000,
      capabilities: { tools: true, vision: false, reasoning: false },
    });

    await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
    await expect(attempt).rejects.toThrow(/web search key/);
  });

  it('keeps the existing speech-key message when createModel is called on a speech connection', async () => {
    const fx = createFixture();
    const created = await fx.service.create(fx.userId, {
      kind: 'elevenlabs',
      name: 'ElevenLabs',
      apiKey: 'xi-key',
    });

    const attempt = fx.service.createModel(fx.userId, created.id, {
      upstreamModelId: 'voice-model',
      label: 'Voice Model',
      contextWindow: 32_000,
      capabilities: { tools: false, vision: false, reasoning: false },
    });

    await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
    await expect(attempt).rejects.toThrow(/voice key/);
  });
});
