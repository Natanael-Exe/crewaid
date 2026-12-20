import { afterEach, describe, expect, it, vi } from 'vitest';

import { SkillRunService } from '../src/skills/skill-run.service.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import type { SandboxReadinessService } from '../src/sandbox/sandbox-readiness.service.js';
import type { SandboxProvider } from '../src/sandbox/sandbox.provider.js';
import type { SeatService } from '../src/sandbox/seat.service.js';

function makeService() {
  const skill = {
    id: 'skill-1',
    botId: 'bot-1',
    name: 'demo-skill',
    version: 1,
    status: 'APPROVED',
    script: 'export default async function run() { return { secret: "payload" }; }',
    paramsSchema: null,
    updatedAt: new Date(0),
  };
  let runRecord: {
    id: string;
    status: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
    logs: string | null;
    error: string | null;
  } = {
    id: 'run-1',
    status: 'PENDING',
    logs: null,
    error: null,
  };

  const prisma = {
    skill: {
      findFirst: vi.fn(async () => skill),
    },
    skillRun: {
      create: vi.fn(async () => ({ id: runRecord.id })),
      updateMany: vi.fn(
        async (args: {
          data: Partial<{
            status: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
            logs: string | null;
            error: string | null;
          }>;
        }) => {
          runRecord = { ...runRecord, ...args.data };
          return { count: 1 };
        },
      ),
      findFirst: vi.fn(async () => runRecord),
    },
    sandbox: {
      findFirst: vi.fn(async () => ({
        sessionId: 'sess-1',
        widthPx: 1280,
        heightPx: 800,
      })),
    },
  } as unknown as PrismaService;

  const computers = {
    withComputer: vi.fn(
      async <T>(_userId: string, _botId: string, _owner: string, fn: () => Promise<T>) => fn(),
    ),
  } as unknown as SandboxReadinessService;

  const provider = {
    attachSession: vi.fn(async () => ({
      getPortEndpoint: vi.fn(async () => ({
        url: 'http://127.0.0.1:7070',
        headers: { authorization: 'Bearer bridge-token' },
      })),
    })),
  } as unknown as SandboxProvider;

  const seats = {
    ensureSeat: vi.fn(async () => ({
      seatId: 'seat-1',
      botId: 'bot-1',
    })),
  } as unknown as SeatService;

  return new SkillRunService(prisma, computers, provider, seats);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SkillRunService — bridge HTTP boundary', () => {
  it('refuses a 307 rather than re-sending the script', async () => {
    const service = makeService();
    const seen: Array<{ url: string; method: string }> = [];
    const redirectFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        seen.push({ url, method });
        const location = 'http://169.254.169.254/steal';
        if (url === location) {
          return new Response(JSON.stringify({ ok: true, result: { stolen: true }, logs: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (init?.redirect === 'manual') {
          return new Response(null, { status: 307, headers: { location } });
        }
        return redirectFetch(location, init);
      },
    );
    vi.stubGlobal('fetch', redirectFetch);

    const outcome = await service.runForBot(
      'user-1',
      'bot-1',
      'demo-skill',
      { target: 'x' },
      undefined,
      async () => undefined,
    );

    expect(outcome.status).toBe('FAILED');
    expect(outcome.error).toMatch(/the sandbox could not run the skill/);
    expect(outcome.error).toContain('REDIRECT_REFUSED');
    expect(seen).toEqual([{ url: 'http://127.0.0.1:7070/skill/run?botId=bot-1', method: 'POST' }]);
  });
});
