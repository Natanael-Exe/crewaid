import { describe, expect, it } from 'vitest';
import type { ProviderConnection, ProviderKind, ProviderModel } from '@prisma/client';
import { ProviderModelSchema } from '@crewaid/shared';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import type { CredentialService } from '../src/credentials/credential.service.js';
import { ProviderConnectionsService } from '../src/providers/provider-connections.service.js';

interface CreateModelData {
  connectionId: string;
  upstreamModelId: string;
  label: string;
  contextWindow: number;
  supportsTools: boolean;
  supportsVision: boolean;
  supportsReasoning: boolean;
  reasoningEfforts?: string[];
}

interface UpdateModelData {
  upstreamModelId?: string;
  label?: string;
  contextWindow?: number;
  supportsTools?: boolean;
  supportsVision?: boolean;
  supportsReasoning?: boolean;
  reasoningEfforts?: string[];
}

function createFixture() {
  const userId = 'usr_reasoning_test';
  const connection: ProviderConnection = {
    id: 'conn_reasoning_test',
    userId,
    kind: 'OPENROUTER' as ProviderKind,
    name: 'OpenRouter',
    endpoint: null,
    authKind: 'API_KEY',
    state: 'ACTIVE',
    credentialCiphertext: 'ciphertext',
    credentialKeyVersion: 1,
    credentialSetAt: new Date('2026-01-01T00:00:00.000Z'),
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  };

  const models = new Map<string, ProviderModel>();
  const createdPayloads: CreateModelData[] = [];
  const updatePayloads: UpdateModelData[] = [];
  let nextId = 1;

  const prismaStub = {
    providerConnection: {
      findFirst: async (args: { where: { id: string; userId: string } }) =>
        args.where.id === connection.id && args.where.userId === userId ? connection : null,
      findMany: async (args: { where: { userId: string } }) =>
        args.where.userId === userId ? [{ ...connection, models: [...models.values()] }] : [],
    },
    providerModel: {
      findFirst: async (args: {
        where: {
          id?: string;
          upstreamModelId?: string;
          connection: { id?: string; userId: string };
        };
      }) => {
        if (args.where.connection.userId !== userId) return null;
        if (args.where.id !== undefined) {
          const row = models.get(args.where.id);
          if (row === undefined) return null;
          return { ...row, connection: { kind: connection.kind } };
        }
        if (args.where.upstreamModelId !== undefined) {
          for (const row of models.values()) {
            if (
              row.connectionId === args.where.connection.id &&
              row.upstreamModelId === args.where.upstreamModelId
            ) {
              return { id: row.id };
            }
          }
        }
        return null;
      },
      create: async (args: { data: CreateModelData }) => {
        createdPayloads.push(args.data);
        const row: ProviderModel = {
          id: `mdl_${String(nextId++)}`,
          connectionId: args.data.connectionId,
          upstreamModelId: args.data.upstreamModelId,
          label: args.data.label,
          contextWindow: args.data.contextWindow,
          supportsTools: args.data.supportsTools,
          supportsVision: args.data.supportsVision,
          supportsReasoning: args.data.supportsReasoning,
          reasoningEfforts: args.data.reasoningEfforts ?? [],
          createdAt: new Date('2026-01-02T00:00:00.000Z'),
        };
        models.set(row.id, row);
        return row;
      },
      update: async (args: { where: { id: string }; data: UpdateModelData }) => {
        updatePayloads.push(args.data);
        const existing = models.get(args.where.id);
        if (existing === undefined) {
          throw new Error(`missing model ${args.where.id}`);
        }
        const updated: ProviderModel = {
          ...existing,
          ...(args.data.upstreamModelId !== undefined && {
            upstreamModelId: args.data.upstreamModelId,
          }),
          ...(args.data.label !== undefined && { label: args.data.label }),
          ...(args.data.contextWindow !== undefined && {
            contextWindow: args.data.contextWindow,
          }),
          ...(args.data.supportsTools !== undefined && {
            supportsTools: args.data.supportsTools,
          }),
          ...(args.data.supportsVision !== undefined && {
            supportsVision: args.data.supportsVision,
          }),
          ...(args.data.supportsReasoning !== undefined && {
            supportsReasoning: args.data.supportsReasoning,
          }),
          ...(args.data.reasoningEfforts !== undefined && {
            reasoningEfforts: args.data.reasoningEfforts,
          }),
        };
        models.set(updated.id, updated);
        return updated;
      },
    },
  };

  const service = new ProviderConnectionsService(
    prismaStub as unknown as PrismaService,
    {} as CredentialService,
  );

  return {
    userId,
    connectionId: connection.id,
    service,
    models,
    createdPayloads,
    updatePayloads,
  };
}

describe('ProviderConnectionsService reasoningEfforts persistence', () => {
  it('canonicalizes and deduplicates reasoningEfforts in ascending order on createModel', async () => {
    const fx = createFixture();
    const created = await fx.service.createModel(fx.userId, fx.connectionId, {
      upstreamModelId: 'openai/gpt-5',
      label: 'GPT-5',
      contextWindow: 400_000,
      capabilities: { tools: true, vision: true, reasoning: true },
      reasoningEfforts: ['high', 'low', 'high'],
    });

    expect(fx.createdPayloads[0]?.reasoningEfforts).toEqual(['low', 'high']);
    expect(created.reasoningEfforts).toEqual(['low', 'high']);
    expect(ProviderModelSchema.parse(created).reasoningEfforts).toEqual(['low', 'high']);
  });

  it('clears reasoningEfforts to [] and omits it on wire when capabilities.reasoning is false', async () => {
    const fx = createFixture();
    const created = await fx.service.createModel(fx.userId, fx.connectionId, {
      upstreamModelId: 'openai/gpt-4o-mini',
      label: 'GPT-4o mini',
      contextWindow: 128_000,
      capabilities: { tools: true, vision: true, reasoning: false },
      reasoningEfforts: ['low'],
    });

    expect(fx.createdPayloads[0]?.reasoningEfforts).toEqual([]);
    expect('reasoningEfforts' in created).toBe(false);
    expect(created.reasoningEfforts).toBeUndefined();
    expect(ProviderModelSchema.parse(created).reasoningEfforts).toBeUndefined();
  });

  it('preserves existing reasoningEfforts on partial updateModel changing only label', async () => {
    const fx = createFixture();
    const created = await fx.service.createModel(fx.userId, fx.connectionId, {
      upstreamModelId: 'anthropic/claude-sonnet-4.5',
      label: 'Claude Sonnet 4.5',
      contextWindow: 200_000,
      capabilities: { tools: true, vision: true, reasoning: true },
      reasoningEfforts: ['high', 'minimal'],
    });

    const updated = await fx.service.updateModel(fx.userId, created.id, {
      label: 'Claude Sonnet 4.5 (renamed)',
    });

    expect(fx.updatePayloads[0]).not.toHaveProperty('reasoningEfforts');
    expect(fx.models.get(created.id)?.reasoningEfforts).toEqual(['minimal', 'high']);
    expect(updated.reasoningEfforts).toEqual(['minimal', 'high']);
  });

  it('clears reasoningEfforts to [] when updateModel disables capabilities.reasoning', async () => {
    const fx = createFixture();
    const created = await fx.service.createModel(fx.userId, fx.connectionId, {
      upstreamModelId: 'google/gemini-2.5-pro',
      label: 'Gemini 2.5 Pro',
      contextWindow: 1_000_000,
      capabilities: { tools: true, vision: true, reasoning: true },
      reasoningEfforts: ['low', 'medium', 'high'],
    });

    const updated = await fx.service.updateModel(fx.userId, created.id, {
      capabilities: { tools: true, vision: true, reasoning: false },
      reasoningEfforts: ['low'],
    });

    expect(fx.updatePayloads[0]?.reasoningEfforts).toEqual([]);
    expect(fx.models.get(created.id)?.reasoningEfforts).toEqual([]);
    expect('reasoningEfforts' in updated).toBe(false);
    expect(updated.reasoningEfforts).toBeUndefined();
  });

  it('canonicalizes explicit reasoningEfforts on updateModel while reasoning stays enabled', async () => {
    const fx = createFixture();
    const created = await fx.service.createModel(fx.userId, fx.connectionId, {
      upstreamModelId: 'openai/o3',
      label: 'o3',
      contextWindow: 200_000,
      capabilities: { tools: true, vision: true, reasoning: true },
      reasoningEfforts: ['low'],
    });

    const updated = await fx.service.updateModel(fx.userId, created.id, {
      reasoningEfforts: ['max', 'xhigh', 'low', 'max'],
    });

    expect(fx.updatePayloads[0]?.reasoningEfforts).toEqual(['low', 'xhigh', 'max']);
    expect(updated.reasoningEfforts).toEqual(['low', 'xhigh', 'max']);
  });

  it('omits reasoningEfforts on wire when stored efforts are empty or contain only invalid values', async () => {
    const fx = createFixture();
    const created = await fx.service.createModel(fx.userId, fx.connectionId, {
      upstreamModelId: 'meta/llama-4',
      label: 'Llama 4',
      contextWindow: 128_000,
      capabilities: { tools: true, vision: false, reasoning: true },
    });

    expect(fx.createdPayloads[0]?.reasoningEfforts).toEqual([]);
    expect('reasoningEfforts' in created).toBe(false);

    const existing = fx.models.get(created.id);
    if (existing !== undefined) {
      existing.reasoningEfforts = ['high', 'ultra', 'low', 'high'];
    }
    const listedMixed = await fx.service.list(fx.userId);
    expect(listedMixed[0]?.models[0]?.reasoningEfforts).toEqual(['low', 'high']);

    if (existing !== undefined) {
      existing.reasoningEfforts = ['ultra'];
    }
    const listedInvalid = await fx.service.list(fx.userId);
    const invalidModel = listedInvalid[0]?.models[0];
    expect(invalidModel).toBeDefined();
    expect(invalidModel !== undefined && 'reasoningEfforts' in invalidModel).toBe(false);
    expect(invalidModel?.reasoningEfforts).toBeUndefined();
  });
});
