import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import type { TurnEventBus } from '../src/agent/turn-event.bus.js';
import { SandboxWorkspaceService } from '../src/sandbox/sandbox-workspace.service.js';
import { FakeProvider } from './sandbox-fakes.js';

describe('SandboxWorkspaceService state announcements', () => {
  it('emits sandbox.state to attached bots when moving a running computer onto this provider', async () => {
    const provider = new FakeProvider();
    provider.workspaceOnFirstStart = true;

    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      bot: {
        findFirst: vi.fn().mockResolvedValue({ id: 'bot-1', userId: 'u1', sandboxId: 'cmp-1' }),
      },
      sandbox: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'cmp-1',
          userId: 'u1',
          provider: 'crewaid-runtime',
          state: 'RUNNING',
          workspacePending: false,
          pausePending: false,
          sessionId: 'cmp-1',
          containerId: 'rt-1',
          widthPx: 1280,
          heightPx: 800,
          lastStartedAt: new Date(Date.now() - 60_000),
          lastActiveAt: new Date(Date.now() - 60_000),
        }),
        update: vi.fn().mockResolvedValue({
          id: 'cmp-1',
          provider: provider.providerId,
          state: 'STOPPED',
          workspacePending: true,
          pausePending: false,
          sessionId: null,
          containerId: null,
          widthPx: 1280,
          heightPx: 800,
          bots: [{ id: 'bot-1' }, { id: 'bot-2' }],
        }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaService;
    const emitSandboxState = vi.fn();
    const events = { emitSandboxState } as unknown as TurnEventBus;

    const service = new SandboxWorkspaceService(prisma, provider, events);
    await service.ensure('u1', 'bot-1');

    expect(emitSandboxState).toHaveBeenCalledTimes(2);
    expect(emitSandboxState).toHaveBeenNthCalledWith(1, 'bot-1', 'STOPPED', 1280, 800);
    expect(emitSandboxState).toHaveBeenNthCalledWith(2, 'bot-2', 'STOPPED', 1280, 800);
  });

  it('emits sandbox.state UNHEALTHY when diagnosing missing storage on this provider', async () => {
    const provider = new FakeProvider();
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      bot: {
        findFirst: vi.fn().mockResolvedValue({ id: 'bot-1', userId: 'u1', sandboxId: 'cmp-1' }),
      },
      sandbox: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'cmp-1',
          userId: 'u1',
          provider: provider.providerId,
          state: 'STOPPED',
          workspacePending: false,
          pausePending: false,
          sessionId: 'cmp-1',
          containerId: null,
          widthPx: 1280,
          heightPx: 800,
          lastStartedAt: new Date(Date.now() - 60_000),
          lastActiveAt: new Date(Date.now() - 60_000),
        }),
        update: vi.fn().mockResolvedValue({
          id: 'cmp-1',
          state: 'UNHEALTHY',
          widthPx: 1280,
          heightPx: 800,
          bots: [{ id: 'bot-1' }],
        }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaService;
    const emitSandboxState = vi.fn();
    const events = { emitSandboxState } as unknown as TurnEventBus;

    const service = new SandboxWorkspaceService(prisma, provider, events);
    await expect(service.ensure('u1', 'bot-1')).rejects.toThrow('Workspace missing');

    expect(emitSandboxState).toHaveBeenCalledTimes(1);
    expect(emitSandboxState).toHaveBeenCalledWith('bot-1', 'UNHEALTHY', 1280, 800);
  });
});
