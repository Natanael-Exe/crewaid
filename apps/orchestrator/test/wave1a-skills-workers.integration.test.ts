import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { workerRedisConnection } from '../src/common/queue-config.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { SKILL_COMPILE_JOB } from '../src/skills/skill-compile.queue.js';
import { SKILL_REVISE_JOB } from '../src/skills/skill-revise.queue.js';
import { signIn, signOutAndDelete, type SignedInUser } from './auth-fixture.js';
import {
  allocatePort,
  apiJson,
  cleanupRedisPrefix,
  compiledSkillJson,
  connectWs,
  PIXEL_PNG_BASE64,
  PIXEL_PNG_BUFFER,
  spawnCompiledProcess,
  startWave1aModelStub,
  submitRecordingCompile,
  uploadPngAttachment,
  waitForHttpHealth,
  waitForNewWorkerHeartbeat,
  type ManagedProcess,
  type ModelReply,
  type RecordedModelCall,
  type Wave1aModelStub,
  type WsRecorder,
} from './worker-fixtures/wave1a-harness.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'];

const OWNER_API_KEY = 'sk-test-wave1a-owner-encrypted-secret-key';
const BASE_SKILL_NAME = 'open_browser';

function extractMarker(prompt: string, prefix: string): string | null {
  const match = new RegExp(`${prefix}[a-zA-Z0-9_-]+`).exec(prompt);
  return match?.[0] ?? null;
}

describe.skipIf(!DATABASE_URL || !REDIS_URL)(
  'Wave 1A self-hosted split skills workers (compiled dist/main.js + dist/worker.js)',
  () => {
    const runId = randomUUID().slice(0, 8);
    const bullPrefix = `wave1a-sh-bull-${runId}`;
    const busPrefix = `wave1a-sh-bus-${runId}`;
    const keyring = JSON.stringify({
      1: '7'.repeat(64),
      2: randomBytes(32).toString('hex'),
    });
    const betterAuthSecret = 'wave1a-selfhosted-better-auth-secret-000000';

    let artifactDir: string;
    let prisma: PrismaService;
    let redis: Redis;
    let compileQueue: Queue;
    let reviseQueue: Queue;
    let stub: Wave1aModelStub;
    let apiPort: number;
    let apiBaseUrl: string;
    let apiProc: ManagedProcess;
    let apiPid: number;
    const activeWorkers = new Set<ManagedProcess>();
    const knownHeartbeats = new Set<string>();

    let owner: SignedInUser;
    let other: SignedInUser;
    let ownerWs: WsRecorder;
    let otherWs: WsRecorder;
    let botId: string;
    let baseSkillId: string;
    let screenshotStorageKey: string;

    function baseSharedEnv(): Record<string, string | undefined> {
      return {
        ...process.env,
        NODE_ENV: 'test',
        LOG_LEVEL: 'error',
        CREWAID_EDITION: 'selfhosted',
        DATABASE_URL: DATABASE_URL!,
        REDIS_URL: REDIS_URL!,
        CREWAID_BULL_PREFIX: bullPrefix,
        CREWAID_REDIS_BUS_PREFIX: busPrefix,
        CREWAID_CREDENTIAL_KEYRING: keyring,
        CREWAID_CREDENTIAL_KEY_ACTIVE: '1',
        ARTIFACT_DIR: artifactDir,
        ARTIFACT_SHARED_FS: 'true',
        ARTIFACT_R2_ACCOUNT_ID: '',
        ARTIFACT_R2_ACCESS_KEY_ID: '',
        ARTIFACT_R2_SECRET_ACCESS_KEY: '',
        ARTIFACT_R2_BUCKET: '',
        TEST_MODEL_STUB_URL: stub.origin,
      };
    }

    function apiEnv(
      overrides: Record<string, string | undefined> = {},
    ): Record<string, string | undefined> {
      return {
        ...baseSharedEnv(),
        CREWAID_PROCESS_ROLE: 'combined',
        CREWAID_DISABLED_WORKER_GROUPS: 'skills',
        CREWAID_WORKER_GROUPS: '',
        DATABASE_POOL_MAX: '10',
        PORT: String(apiPort),
        BETTER_AUTH_SECRET: betterAuthSecret,
        BETTER_AUTH_URL: apiBaseUrl,
        SKILL_COMPILE_WORKER: 'true',
        BOT_MESSAGE_WORKER: 'false',
        ROUTINE_WORKER: 'false',
        TELEGRAM_WORKER: 'false',
        PROACTIVE_SWEEP_INTERVAL_MS: '0',
        SANDBOX_SUPERVISOR_URL: 'http://127.0.0.1:1',
        SANDBOX_SUPERVISOR_SECRET: 'wave1a-test-supervisor-secret-000000',
        SANDBOX_RECONCILE_ON_BOOT: 'false',
        SANDBOX_IDLE_STOP_MS: '0',
        SANDBOX_HEALTH_INTERVAL_MS: '0',
        SANDBOX_MAX_RUNNING: '1000000',
        ARTIFACT_REAP_INTERVAL_MS: '0',
        ARTIFACT_REAP_ON_BOOT: 'false',
        ACCOUNT_CLEANUP_INTERVAL_MS: '0',
        RATE_LIMIT_PER_MINUTE: '0',
        ...overrides,
      };
    }

    function workerEnv(
      overrides: Record<string, string | undefined> = {},
    ): Record<string, string | undefined> {
      return {
        ...baseSharedEnv(),
        CREWAID_PROCESS_ROLE: 'worker',
        CREWAID_WORKER_GROUPS: 'skills',
        CREWAID_DISABLED_WORKER_GROUPS: '',
        DATABASE_POOL_MAX: '5',
        WORKER_SHUTDOWN_TIMEOUT_MS: '600000',
        // Headless skills workers must boot without auth, Stripe, migration, or sandbox secrets.
        MIGRATION_DATABASE_URL: undefined,
        BETTER_AUTH_SECRET: undefined,
        BETTER_AUTH_URL: undefined,
        STRIPE_SECRET_KEY: undefined,
        STRIPE_WEBHOOK_SECRET: undefined,
        STRIPE_PRICE_STARTER: undefined,
        STRIPE_PRICE_PRO: undefined,
        SANDBOX_SUPERVISOR_URL: undefined,
        SANDBOX_SUPERVISOR_SECRET: undefined,
        ...overrides,
      };
    }

    async function startWorkerReplica(
      overrides: Record<string, string | undefined> = {},
    ): Promise<ManagedProcess> {
      const worker = spawnCompiledProcess('dist/worker.js', workerEnv(overrides));
      activeWorkers.add(worker);
      try {
        const hbKey = await waitForNewWorkerHeartbeat(redis, busPrefix, knownHeartbeats, worker);
        knownHeartbeats.add(hbKey);
      } catch (error) {
        activeWorkers.delete(worker);
        await worker.killNow();
        throw error;
      }
      return worker;
    }

    async function stopWorkerReplica(
      worker: ManagedProcess,
    ): Promise<[number | null, NodeJS.Signals | null]> {
      activeWorkers.delete(worker);
      return worker.stopGracefully();
    }

    async function killWorkerReplica(
      worker: ManagedProcess,
    ): Promise<[number | null, NodeJS.Signals | null]> {
      activeWorkers.delete(worker);
      return worker.killNow();
    }

    beforeAll(async () => {
      artifactDir = mkdtempSync(path.join(tmpdir(), `crewaid-wave1a-sh-${runId}-`));
      prisma = new PrismaService();
      await prisma.$connect();
      redis = new Redis(REDIS_URL!);
      const queueOpts = { connection: workerRedisConnection(REDIS_URL!), prefix: bullPrefix };
      compileQueue = new Queue(SKILL_COMPILE_JOB, queueOpts);
      reviseQueue = new Queue(SKILL_REVISE_JOB, queueOpts);
      stub = await startWave1aModelStub(BASE_SKILL_NAME);

      apiPort = await allocatePort();
      apiBaseUrl = `http://127.0.0.1:${apiPort}`;
      apiProc = spawnCompiledProcess('dist/main.js', apiEnv());
      await waitForHttpHealth(apiBaseUrl, apiProc);
      apiPid = apiProc.pid;

      owner = await signIn(prisma, { label: `w1a_owner_${runId}` });
      other = await signIn(prisma, { label: `w1a_other_${runId}` });
      ownerWs = await connectWs(apiBaseUrl, owner.token);
      otherWs = await connectWs(apiBaseUrl, other.token);

      // Encrypt the owner's model API key through the live API (key version 2 in keyring).
      const connRes = await apiJson<{ id: string }>(
        apiBaseUrl,
        '/providers/connections',
        owner.token,
        {
          method: 'POST',
          body: { kind: 'openai', name: 'Stub OpenAI', apiKey: OWNER_API_KEY },
        },
      );
      expect(connRes.status).toBe(201);

      const modelRes = await apiJson<{ id: string }>(
        apiBaseUrl,
        `/providers/connections/${connRes.body.id}/models`,
        owner.token,
        {
          method: 'POST',
          body: {
            upstreamModelId: 'gpt-4.1-mini',
            label: 'Stub Vision',
            contextWindow: 128_000,
            capabilities: { tools: true, vision: true, reasoning: false },
          },
        },
      );
      expect(modelRes.status).toBe(201);

      const sandbox = await prisma.sandbox.create({
        data: {
          userId: owner.userId,
          provider: 'crewaid-docker',
          state: 'RUNNING',
          widthPx: 1280,
          heightPx: 800,
        },
      });
      const bot = await prisma.bot.create({
        data: {
          userId: owner.userId,
          name: `wave1a-bot-${runId}`,
          role: 'worker integration fixture',
          avatarColor: '#8B6F47',
          systemPrompt: 'fixture',
          modelId: modelRes.body.id,
          sandboxId: sandbox.id,
        },
      });
      botId = bot.id;

      const baseSkill = await prisma.skill.create({
        data: {
          botId,
          name: BASE_SKILL_NAME,
          description: 'Open the browser.',
          paramsSchema: {},
          steps: ['Open the browser.'],
          script: 'export default async function run(ctx) { ctx.log("base"); }',
          version: 1,
          status: 'APPROVED',
        },
      });
      baseSkillId = baseSkill.id;

      // Write a real PNG through the API into the shared ARTIFACT_DIR.
      const uploaded = await uploadPngAttachment(apiBaseUrl, owner.token, PIXEL_PNG_BUFFER);
      screenshotStorageKey = uploaded.storageKey;
    }, 35_000);

    afterAll(async () => {
      stub?.releaseAll();
      await Promise.allSettled([...activeWorkers].map((worker) => worker.killNow()));
      activeWorkers.clear();
      await apiProc?.stopGracefully(5000).catch(() => apiProc?.killNow());
      await ownerWs?.close().catch(() => undefined);
      await otherWs?.close().catch(() => undefined);
      await stub?.close().catch(() => undefined);
      if (compileQueue) {
        await compileQueue.obliterate({ force: true }).catch(() => undefined);
        await compileQueue.close().catch(() => undefined);
      }
      if (reviseQueue) {
        await reviseQueue.obliterate({ force: true }).catch(() => undefined);
        await reviseQueue.close().catch(() => undefined);
      }
      if (redis) {
        await cleanupRedisPrefix(redis, busPrefix).catch(() => undefined);
        await cleanupRedisPrefix(redis, bullPrefix).catch(() => undefined);
        redis.disconnect();
      }
      if (prisma) {
        if (botId) await prisma.skill.deleteMany({ where: { botId } }).catch(() => undefined);
        if (owner) await signOutAndDelete(prisma, owner.userId).catch(() => undefined);
        if (other) await signOutAndDelete(prisma, other.userId).catch(() => undefined);
        await prisma.$disconnect().catch(() => undefined);
      }
      if (artifactDir) rmSync(artifactDir, { recursive: true, force: true });
    }, 30_000);

    it('1. holds skills jobs in Redis at 0 workers, keeps API responsive, then drains on replica 1 with API screenshot & encrypted owner key', async () => {
      stub.reset();
      ownerWs.frames.length = 0;
      otherWs.frames.length = 0;

      const recordingId = await submitRecordingCompile(apiBaseUrl, prisma, owner.token, botId, {
        intent: 'zero_gate_vision_compile',
        screenshotKey: screenshotStorageKey,
      });
      const reviseRes = await apiJson<{ id: string; status: string }>(
        apiBaseUrl,
        `/skills/${baseSkillId}/revise`,
        owner.token,
        { method: 'POST', body: { instruction: 'zero_gate_revise add logging' } },
      );
      expect(reviseRes.status).toBe(202);
      const revisionId = reviseRes.body.id;

      // Wait briefly to prove the split combined API consumes zero skills jobs.
      await new Promise((resolve) => setTimeout(resolve, 400));
      const health = await fetch(`${apiBaseUrl}/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({ db: true, redis: true });
      expect(await compileQueue.getJobState(recordingId)).toBe('waiting');
      expect(await reviseQueue.getJobState(revisionId)).toBe('waiting');
      expect(stub.calls).toHaveLength(0);

      const recStatusBefore = await apiJson<{ state: string }>(
        apiBaseUrl,
        `/recordings/${recordingId}`,
        owner.token,
      );
      expect(recStatusBefore.body.state).toBe('COMPILING');
      const revStatusBefore = await apiJson<{ status: string }>(
        apiBaseUrl,
        `/skills/${baseSkillId}/revisions/${revisionId}`,
        owner.token,
      );
      expect(revStatusBefore.body.status).toBe('PENDING');

      // Start replica 1 and verify both queued jobs drain cleanly.
      const replica1 = await startWorkerReplica();
      try {
        await vi.waitFor(
          async () => {
            const rec = await prisma.recording.findUniqueOrThrow({ where: { id: recordingId } });
            const rev = await prisma.skillRevision.findUniqueOrThrow({ where: { id: revisionId } });
            expect(rec.state).toBe('READY');
            expect(rev.status).toBe('SUCCEEDED');
          },
          { timeout: 15_000 },
        );

        // Verify the remote worker decrypted the owner's credential and read the API-written PNG.
        const compileCall = stub.calls.find((call) =>
          call.promptText.includes('zero_gate_vision_compile'),
        );
        expect(compileCall).toBeDefined();
        expect(compileCall?.workerPid).toBe(replica1.pid);
        expect(compileCall?.authorization).toBe(`Bearer ${OWNER_API_KEY}`);
        expect(compileCall?.imagesBase64).toContain(PIXEL_PNG_BASE64);

        const reviseCall = stub.calls.find((call) => call.promptText.includes('zero_gate_revise'));
        expect(reviseCall).toBeDefined();
        expect(reviseCall?.workerPid).toBe(replica1.pid);
        expect(reviseCall?.authorization).toBe(`Bearer ${OWNER_API_KEY}`);

        const drafts = await prisma.skill.findMany({
          where: { botId, sourceRecordingId: recordingId },
        });
        expect(drafts).toHaveLength(1);
        expect(drafts[0]?.status).toBe('DRAFT');

        await vi.waitFor(() => {
          expect(
            ownerWs.frames.some(
              (f) =>
                f.type === 'recording.state' &&
                f.payload.recordingId === recordingId &&
                f.payload.state === 'READY',
            ),
          ).toBe(true);
          expect(
            ownerWs.frames.some(
              (f) =>
                f.type === 'skill.compiled' &&
                f.payload.recordingId === recordingId &&
                f.payload.skillId === drafts[0]?.id,
            ),
          ).toBe(true);
        });
        expect(otherWs.frames).toEqual([]);
        expect(apiProc.pid).toBe(apiPid);
        expect(apiProc.child.exitCode).toBeNull();
      } finally {
        await stopWorkerReplica(replica1);
      }
    }, 30_000);

    it('2. scales skill.compile (4+1 slots) and skill.revise (2+1 slots) across two worker replicas with unchanged API PID and owner-only WS', async () => {
      // ── 2a. skill.compile horizontal scaling (SKILL_COMPILE_CONCURRENCY = 4) ──
      stub.reset();
      ownerWs.frames.length = 0;
      otherWs.frames.length = 0;

      const compileBarrier = Promise.withResolvers<void>();
      const heldCompiles: RecordedModelCall[] = [];
      stub.setResponder(async (call): Promise<ModelReply> => {
        heldCompiles.push(call);
        await compileBarrier.promise;
        const marker = extractMarker(call.promptText, 'scale_compile_') ?? `call_${call.id}`;
        return { text: compiledSkillJson(BASE_SKILL_NAME, marker) };
      });

      const replica1 = await startWorkerReplica();
      let replica2: ManagedProcess | undefined;
      try {
        const firstFourIds: string[] = [];
        for (let i = 1; i <= 4; i += 1) {
          firstFourIds.push(
            await submitRecordingCompile(apiBaseUrl, prisma, owner.token, botId, {
              intent: `scale_compile_${i}`,
              screenshotKey: i === 1 ? screenshotStorageKey : null,
            }),
          );
        }

        await vi.waitFor(() => expect(heldCompiles).toHaveLength(4), { timeout: 15_000 });
        expect(heldCompiles.every((c) => c.workerPid === replica1.pid)).toBe(true);

        // Queue the fifth compile while all 4 slots on replica 1 are saturated.
        const fifthId = await submitRecordingCompile(apiBaseUrl, prisma, owner.token, botId, {
          intent: 'scale_compile_5',
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(heldCompiles).toHaveLength(4);
        expect(await compileQueue.getJobState(fifthId)).toBe('waiting');

        // Scale out to replica 2 and require it to claim the 5th job while 1..4 remain held.
        replica2 = await startWorkerReplica();
        await vi.waitFor(() => expect(heldCompiles).toHaveLength(5), { timeout: 15_000 });

        // Assert PIDs and 5 distinct recordings BEFORE releasing the barrier.
        const fifthCall = heldCompiles.find((c) => c.promptText.includes('scale_compile_5'));
        expect(fifthCall).toBeDefined();
        expect(fifthCall?.workerPid).toBe(replica2.pid);
        expect(replica2.pid).not.toBe(replica1.pid);

        const allFiveIds = [...firstFourIds, fifthId];
        const inFlightRows = await prisma.recording.findMany({
          where: { id: { in: allFiveIds } },
          select: {
            id: true,
            state: true,
            compileWorkerId: true,
            compileAttemptId: true,
            compileModelStartedAt: true,
          },
        });
        expect(inFlightRows).toHaveLength(5);
        expect(new Set(inFlightRows.map((r) => r.id)).size).toBe(5);
        expect(
          inFlightRows.every((r) => r.state === 'COMPILING' && r.compileModelStartedAt !== null),
        ).toBe(true);
        expect(new Set(inFlightRows.map((r) => r.compileWorkerId)).size).toBe(2);
        expect(heldCompiles.some((c) => c.imagesBase64.includes(PIXEL_PNG_BASE64))).toBe(true);
        expect(apiProc.pid).toBe(apiPid);
        expect(apiProc.child.exitCode).toBeNull();

        compileBarrier.resolve();

        await vi.waitFor(
          async () => {
            const settled = await prisma.recording.findMany({
              where: { id: { in: allFiveIds } },
              select: { id: true, state: true, error: true },
            });
            expect(settled.map((r) => [r.state, r.error])).toEqual(
              allFiveIds.map(() => ['READY', null]),
            );
          },
          { timeout: 15_000 },
        );

        const drafts = await prisma.skill.findMany({
          where: { botId, sourceRecordingId: { in: allFiveIds } },
          select: { id: true, sourceRecordingId: true, status: true },
        });
        expect(drafts).toHaveLength(5);
        expect(new Set(drafts.map((d) => d.sourceRecordingId)).size).toBe(5);
        expect(drafts.every((d) => d.status === 'DRAFT')).toBe(true);

        await vi.waitFor(() => {
          for (const recId of allFiveIds) {
            expect(
              ownerWs.frames.some(
                (f) =>
                  f.type === 'recording.state' &&
                  f.payload.recordingId === recId &&
                  f.payload.state === 'READY',
              ),
            ).toBe(true);
            expect(
              ownerWs.frames.some(
                (f) => f.type === 'skill.compiled' && f.payload.recordingId === recId,
              ),
            ).toBe(true);
          }
        });
        expect(otherWs.frames).toEqual([]);

        // ── 2b. skill.revise horizontal scaling (concurrency = 2) ──
        await stopWorkerReplica(replica2);
        replica2 = undefined;
        stub.reset();

        const reviseBarrier = Promise.withResolvers<void>();
        const heldRevisions: RecordedModelCall[] = [];
        stub.setResponder(async (call): Promise<ModelReply> => {
          heldRevisions.push(call);
          await reviseBarrier.promise;
          const marker = extractMarker(call.promptText, 'scale_revise_') ?? `rev_${call.id}`;
          return { text: compiledSkillJson(BASE_SKILL_NAME, marker) };
        });

        try {
          const firstTwoRevs: string[] = [];
          for (let i = 1; i <= 2; i += 1) {
            const res = await apiJson<{ id: string }>(
              apiBaseUrl,
              `/skills/${baseSkillId}/revise`,
              owner.token,
              { method: 'POST', body: { instruction: `scale_revise_${i}` } },
            );
            expect(res.status).toBe(202);
            firstTwoRevs.push(res.body.id);
          }

          await vi.waitFor(() => expect(heldRevisions).toHaveLength(2), { timeout: 15_000 });
          expect(heldRevisions.every((c) => c.workerPid === replica1.pid)).toBe(true);

          const thirdRevRes = await apiJson<{ id: string }>(
            apiBaseUrl,
            `/skills/${baseSkillId}/revise`,
            owner.token,
            { method: 'POST', body: { instruction: 'scale_revise_3' } },
          );
          expect(thirdRevRes.status).toBe(202);
          const thirdRevId = thirdRevRes.body.id;

          await new Promise((resolve) => setTimeout(resolve, 300));
          expect(heldRevisions).toHaveLength(2);
          expect(await reviseQueue.getJobState(thirdRevId)).toBe('waiting');

          replica2 = await startWorkerReplica();
          await vi.waitFor(() => expect(heldRevisions).toHaveLength(3), { timeout: 15_000 });

          const thirdRevCall = heldRevisions.find((c) => c.promptText.includes('scale_revise_3'));
          expect(thirdRevCall).toBeDefined();
          expect(thirdRevCall?.workerPid).toBe(replica2.pid);

          const allThreeRevIds = [...firstTwoRevs, thirdRevId];
          const runningRevs = await prisma.skillRevision.findMany({
            where: { id: { in: allThreeRevIds } },
            select: { id: true, status: true, workerId: true, modelStartedAt: true },
          });
          expect(runningRevs).toHaveLength(3);
          expect(new Set(runningRevs.map((r) => r.id)).size).toBe(3);
          expect(
            runningRevs.every((r) => r.status === 'RUNNING' && r.modelStartedAt !== null),
          ).toBe(true);
          expect(new Set(runningRevs.map((r) => r.workerId)).size).toBe(2);
          expect(apiProc.pid).toBe(apiPid);

          reviseBarrier.resolve();

          await vi.waitFor(
            async () => {
              const done = await prisma.skillRevision.findMany({
                where: { id: { in: allThreeRevIds } },
                select: { id: true, status: true, resultSkillId: true },
              });
              expect(done.every((r) => r.status === 'SUCCEEDED' && r.resultSkillId !== null)).toBe(
                true,
              );
            },
            { timeout: 15_000 },
          );

          const doneRevs = await prisma.skillRevision.findMany({
            where: { id: { in: allThreeRevIds } },
            select: { resultSkillId: true },
          });
          expect(new Set(doneRevs.map((r) => r.resultSkillId)).size).toBe(3);
        } finally {
          reviseBarrier.resolve();
        }
      } finally {
        compileBarrier.resolve();
        if (replica2) await stopWorkerReplica(replica2);
        await stopWorkerReplica(replica1);
      }
    }, 45_000);

    it('3a. drains worker 1 gracefully on SIGTERM while Prisma stays open, exits 0, and worker 2 drains queued work', async () => {
      stub.reset();
      ownerWs.frames.length = 0;
      otherWs.frames.length = 0;

      const midCompileGate = Promise.withResolvers<void>();
      stub.setResponder(async (call): Promise<ModelReply> => {
        if (call.promptText.includes('sigterm_in_flight')) {
          await midCompileGate.promise;
          return { text: compiledSkillJson(BASE_SKILL_NAME, 'sigterm_in_flight') };
        }
        return { text: compiledSkillJson(BASE_SKILL_NAME, 'sigterm_peer_drain') };
      });

      const worker1 = await startWorkerReplica({ TEST_LOG_BULL_LIFECYCLE: '1' });
      let worker2: ManagedProcess | undefined;
      try {
        const recA = await submitRecordingCompile(apiBaseUrl, prisma, owner.token, botId, {
          intent: 'sigterm_in_flight',
        });
        await vi.waitFor(
          () =>
            expect(
              stub.calls.some(
                (c) => c.promptText.includes('sigterm_in_flight') && c.workerPid === worker1.pid,
              ),
            ).toBe(true),
          { timeout: 15_000 },
        );

        // Signal worker 1 mid-compile; wait until pause(true) runs before queueing recB.
        worker1.child.kill('SIGTERM');
        await vi.waitFor(
          () => expect(worker1.logs()).toContain('fixture/pause-skill.compile-true'),
          { timeout: 5_000 },
        );

        const recB = await submitRecordingCompile(apiBaseUrl, prisma, owner.token, botId, {
          intent: 'sigterm_peer_drain',
        });
        worker2 = await startWorkerReplica();

        // Release recA so worker 1 finishes committing to Postgres before Prisma disconnects.
        midCompileGate.resolve();
        const exitResult = await worker1.exit;
        activeWorkers.delete(worker1);
        expect(exitResult, worker1.logs()).toEqual([0, null]);
        expect(worker1.logs()).toMatch(
          new RegExp(`fixture/compile-done-${recA}[\\s\\S]*fixture/prisma-destroy`),
        );

        await vi.waitFor(
          async () => {
            const a = await prisma.recording.findUniqueOrThrow({ where: { id: recA } });
            const b = await prisma.recording.findUniqueOrThrow({ where: { id: recB } });
            expect(a.state).toBe('READY');
            expect(b.state).toBe('READY');
          },
          { timeout: 15_000 },
        );

        expect(await prisma.skill.count({ where: { botId, sourceRecordingId: recA } })).toBe(1);
        expect(await prisma.skill.count({ where: { botId, sourceRecordingId: recB } })).toBe(1);
        expect(stub.calls.find((c) => c.promptText.includes('sigterm_peer_drain'))?.workerPid).toBe(
          worker2.pid,
        );
        await vi.waitFor(() => {
          expect(
            ownerWs.frames.some(
              (f) => f.type === 'skill.compiled' && f.payload.recordingId === recA,
            ),
          ).toBe(true);
          expect(
            ownerWs.frames.some(
              (f) => f.type === 'skill.compiled' && f.payload.recordingId === recB,
            ),
          ).toBe(true);
        });
        expect(otherWs.frames).toEqual([]);
        expect(apiProc.pid).toBe(apiPid);
      } finally {
        midCompileGate.resolve();
        if (worker2) await stopWorkerReplica(worker2);
        await killWorkerReplica(worker1);
      }
    }, 30_000);

    it('3b. forces shutdown of a hung processor with pause(true), forced close first, bounded non-zero exit, lock expiry, and healthy peer continuity', async () => {
      stub.reset();
      const hungWorker = await startWorkerReplica({
        WORKER_SHUTDOWN_TIMEOUT_MS: '400',
        TEST_BULL_LOCK_MS: '800',
        TEST_LOG_BULL_LIFECYCLE: '1',
        TEST_HANG_PROCESSOR: '1',
      });
      let healthyPeer: ManagedProcess | undefined;
      try {
        const hungRecId = await submitRecordingCompile(apiBaseUrl, prisma, owner.token, botId, {
          intent: 'hung_processor_compile',
        });
        await vi.waitFor(
          () => expect(hungWorker.logs()).toContain(`fixture/hung-started-${hungRecId}`),
          { timeout: 10_000 },
        );

        const startMs = Date.now();
        hungWorker.child.kill('SIGTERM');
        const exitResult = await hungWorker.exit;
        const elapsedMs = Date.now() - startMs;
        activeWorkers.delete(hungWorker);

        expect(exitResult, hungWorker.logs()).toEqual([1, null]);
        expect(elapsedMs).toBeGreaterThanOrEqual(350);
        expect(elapsedMs).toBeLessThan(5500);
        expect(hungWorker.logs()).toContain('fixture/pause-skill.compile-true');
        expect(hungWorker.logs()).toContain('fixture/close-skill.compile-true');
        expect(hungWorker.logs()).not.toContain('fixture/close-skill.compile-false');
        expect(hungWorker.logs()).not.toContain('fixture/prisma-destroy');

        // BullMQ lock for the abandoned active job expires in Redis.
        await vi.waitFor(
          async () => {
            expect(await redis.exists(compileQueue.toKey(`${hungRecId}:lock`))).toBe(0);
          },
          { timeout: 3000 },
        );

        // Healthy peer recovers the stalled job and continues consuming fresh work cleanly.
        await redis.del(compileQueue.toKey('stalled-check'));
        healthyPeer = await startWorkerReplica({ TEST_BULL_LOCK_MS: '800' });
        const healthyRecId = await submitRecordingCompile(apiBaseUrl, prisma, owner.token, botId, {
          intent: 'healthy_peer_after_hung',
        });
        await vi.waitFor(
          async () => {
            const healthy = await prisma.recording.findUniqueOrThrow({
              where: { id: healthyRecId },
            });
            const recovered = await prisma.recording.findUniqueOrThrow({
              where: { id: hungRecId },
            });
            expect(healthy.state).toBe('READY');
            expect(recovered.state).toBe('READY');
          },
          { timeout: 15_000 },
        );
        expect(
          stub.calls.find((c) => c.promptText.includes('healthy_peer_after_hung'))?.workerPid,
        ).toBe(healthyPeer.pid);
        expect(
          await prisma.skill.count({ where: { botId, sourceRecordingId: healthyRecId } }),
        ).toBe(1);
        expect(apiProc.pid).toBe(apiPid);
      } finally {
        if (healthyPeer) await stopWorkerReplica(healthyPeer);
        await killWorkerReplica(hungWorker);
      }
    }, 30_000);

    it('3c. recovers SIGKILL before dispatch and missing jobs, and fails once without repeat charge after paid dispatch (same API PID, no client polling)', async () => {
      stub.reset();
      ownerWs.frames.length = 0;
      otherWs.frames.length = 0;

      // 1. SIGKILL a worker AFTER lease.claim() and BEFORE paid dispatch (compileModelStartedAt === null).
      stub.setHoldBeforeDispatch(true);
      const killBefore = await startWorkerReplica({
        TEST_BEFORE_DISPATCH_HOOK: '1',
        TEST_BULL_LOCK_MS: '800',
      });
      let recBeforeDispatch: string;
      try {
        recBeforeDispatch = await submitRecordingCompile(apiBaseUrl, prisma, owner.token, botId, {
          intent: 'kill_before_dispatch',
        });
        await vi.waitFor(
          () =>
            expect(stub.beforeDispatchArrivals.some((a) => a.pid === killBefore.pid)).toBe(true),
          { timeout: 10_000 },
        );
        const beforeRow = await prisma.recording.findUniqueOrThrow({
          where: { id: recBeforeDispatch },
        });
        expect(beforeRow.compileWorkerId).not.toBeNull();
        expect(beforeRow.compileLeaseExpiresAt).not.toBeNull();
        expect(beforeRow.compileModelStartedAt).toBeNull();
        expect(stub.calls).toHaveLength(0);

        await killWorkerReplica(killBefore);
      } finally {
        stub.setHoldBeforeDispatch(false);
        stub.releaseAll();
        await killWorkerReplica(killBefore);
      }

      // 2. SIGKILL a worker AFTER compileModelStartedAt (compile) AND modelStartedAt (revise).
      const paidHold = Promise.withResolvers<void>();
      stub.setResponder(async (call): Promise<ModelReply> => {
        if (
          call.promptText.includes('kill_after_compile_dispatch') ||
          call.promptText.includes('kill_after_revise_dispatch')
        ) {
          await paidHold.promise;
        }
        const marker =
          extractMarker(call.promptText, 'kill_') ??
          extractMarker(call.promptText, 'missing_') ??
          `call_${call.id}`;
        return { text: compiledSkillJson(BASE_SKILL_NAME, marker) };
      });

      const killAfter = await startWorkerReplica({ TEST_BULL_LOCK_MS: '800' });
      let recAfterDispatch: string;
      let revAfterDispatch: string;
      try {
        recAfterDispatch = await submitRecordingCompile(apiBaseUrl, prisma, owner.token, botId, {
          intent: 'kill_after_compile_dispatch',
        });
        const revRes = await apiJson<{ id: string }>(
          apiBaseUrl,
          `/skills/${baseSkillId}/revise`,
          owner.token,
          { method: 'POST', body: { instruction: 'kill_after_revise_dispatch' } },
        );
        expect(revRes.status).toBe(202);
        revAfterDispatch = revRes.body.id;

        await vi.waitFor(
          () => {
            expect(
              stub.calls.some(
                (c) =>
                  c.promptText.includes('kill_after_compile_dispatch') &&
                  c.workerPid === killAfter.pid,
              ),
            ).toBe(true);
            expect(
              stub.calls.some(
                (c) =>
                  c.promptText.includes('kill_after_revise_dispatch') &&
                  c.workerPid === killAfter.pid,
              ),
            ).toBe(true);
          },
          { timeout: 15_000 },
        );

        const paidRec = await prisma.recording.findUniqueOrThrow({
          where: { id: recAfterDispatch },
        });
        const paidRev = await prisma.skillRevision.findUniqueOrThrow({
          where: { id: revAfterDispatch },
        });
        expect(paidRec.compileModelStartedAt).not.toBeNull();
        expect(paidRev.modelStartedAt).not.toBeNull();

        await killWorkerReplica(killAfter);
      } finally {
        paidHold.resolve();
        await killWorkerReplica(killAfter);
      }

      // 3. Start a healthy peer so BullMQ stall redelivery runs while the dead leases are still fresh,
      // proving the DB lease fence skips redelivery and removes the BullMQ hash (the Task 4 missing-job state).
      // Clear BullMQ's 30s stalled-check throttle left by earlier default-lock workers in this suite.
      await redis.del(compileQueue.toKey('stalled-check'), reviseQueue.toKey('stalled-check'));
      const peer = await startWorkerReplica({ TEST_BULL_LOCK_MS: '800' });
      try {
        await vi.waitFor(
          async () => {
            expect(await compileQueue.getJob(recBeforeDispatch)).toBeUndefined();
            expect(await compileQueue.getJob(recAfterDispatch)).toBeUndefined();
            expect(await reviseQueue.getJob(revAfterDispatch)).toBeUndefined();
          },
          { timeout: 8_000 },
        );
        // Zero duplicate dispatches occurred during BullMQ stall redelivery.
        expect(
          stub.calls.filter((c) => c.promptText.includes('kill_before_dispatch')),
        ).toHaveLength(0);
        expect(
          stub.calls.filter((c) => c.promptText.includes('kill_after_compile_dispatch')),
        ).toHaveLength(1);
        expect(
          stub.calls.filter((c) => c.promptText.includes('kill_after_revise_dispatch')),
        ).toHaveLength(1);

        // 4. Also seed a pure missing-job recording (durable COMPILING row with no Redis job at all).
        const missingRow = await prisma.recording.create({
          data: {
            botId,
            state: 'COMPILING',
            intent: 'missing_job_repair_case',
            endedAt: new Date(Date.now() - 60_000),
            events: {
              create: {
                tsOffsetMs: 10,
                layer: 'X11',
                type: 'pointer',
                payload: { x: 100, y: 100, buttonMask: 1 },
              },
            },
          },
        });
        expect(await compileQueue.getJob(missingRow.id)).toBeUndefined();

        // Expire the dead workers' DB leases so the live SkillJobReconciler on the SAME API PID sweeps all four
        // with ZERO client HTTP polling.
        const expired = new Date(0);
        await prisma.recording.updateMany({
          where: { id: { in: [recBeforeDispatch, recAfterDispatch] } },
          data: { compileLeaseExpiresAt: expired },
        });
        await prisma.skillRevision.update({
          where: { id: revAfterDispatch },
          data: { leaseExpiresAt: expired },
        });

        // Wait solely on WebSocket frames + DB state (no client HTTP status polling!).
        await vi.waitFor(
          () => {
            // Safe recovery before dispatch -> READY + skill.compiled
            expect(
              ownerWs.frames.some(
                (f) => f.type === 'skill.compiled' && f.payload.recordingId === recBeforeDispatch,
              ),
            ).toBe(true);
            // Missing-job repair -> READY + skill.compiled
            expect(
              ownerWs.frames.some(
                (f) => f.type === 'skill.compiled' && f.payload.recordingId === missingRow.id,
              ),
            ).toBe(true);
            // Paid compile interrupted -> single visible FAILED frame
            expect(
              ownerWs.frames.some(
                (f) =>
                  f.type === 'recording.state' &&
                  f.payload.recordingId === recAfterDispatch &&
                  f.payload.state === 'FAILED',
              ),
            ).toBe(true);
            // Paid revision interrupted -> single visible SKILL_REVISION_INTERRUPTED error frame
            expect(
              ownerWs.frames.some(
                (f) => f.type === 'error' && f.payload.code === 'SKILL_REVISION_INTERRUPTED',
              ),
            ).toBe(true);
          },
          { timeout: 35_000, interval: 200 },
        );

        // Verify final DB states and call counts: zero repeat charges on paid jobs!
        expect(
          await prisma.recording.findUniqueOrThrow({ where: { id: recBeforeDispatch } }),
        ).toMatchObject({ state: 'READY', error: null });
        expect(
          await prisma.recording.findUniqueOrThrow({ where: { id: missingRow.id } }),
        ).toMatchObject({ state: 'READY', error: null });
        expect(
          await prisma.recording.findUniqueOrThrow({ where: { id: recAfterDispatch } }),
        ).toMatchObject({
          state: 'FAILED',
          error: expect.stringMatching(/may have been billed.*retry/i),
        });
        expect(
          await prisma.skillRevision.findUniqueOrThrow({ where: { id: revAfterDispatch } }),
        ).toMatchObject({
          status: 'FAILED',
          resultSkillId: null,
          error: expect.stringMatching(/may have been billed.*retry/i),
        });

        expect(
          stub.calls.filter((c) => c.promptText.includes('kill_before_dispatch')),
        ).toHaveLength(1);
        expect(
          stub.calls.filter((c) => c.promptText.includes('missing_job_repair_case')),
        ).toHaveLength(1);
        expect(
          stub.calls.filter((c) => c.promptText.includes('kill_after_compile_dispatch')),
        ).toHaveLength(1);
        expect(
          stub.calls.filter((c) => c.promptText.includes('kill_after_revise_dispatch')),
        ).toHaveLength(1);

        expect(
          await prisma.skill.count({ where: { botId, sourceRecordingId: recBeforeDispatch } }),
        ).toBe(1);
        expect(
          await prisma.skill.count({ where: { botId, sourceRecordingId: missingRow.id } }),
        ).toBe(1);
        expect(
          await prisma.skill.count({ where: { botId, sourceRecordingId: recAfterDispatch } }),
        ).toBe(0);
        expect(
          ownerWs.frames.filter(
            (f) =>
              f.type === 'recording.state' &&
              f.payload.recordingId === recAfterDispatch &&
              f.payload.state === 'FAILED',
          ),
        ).toHaveLength(1);
        expect(
          ownerWs.frames.filter(
            (f) => f.type === 'error' && f.payload.code === 'SKILL_REVISION_INTERRUPTED',
          ),
        ).toHaveLength(1);
        expect(otherWs.frames).toEqual([]);
        expect(apiProc.pid).toBe(apiPid);
        expect(apiProc.child.exitCode).toBeNull();
      } finally {
        await stopWorkerReplica(peer);
      }
    }, 55_000);

    it('3d. rolls back from split workers to combined mode and drains queued jobs with zero duplicates', async () => {
      stub.reset();
      // Ensure zero external skills workers are running.
      expect(activeWorkers.size).toBe(0);

      // Queue compile + revise while still in split mode with zero workers.
      const rollbackRecId = await submitRecordingCompile(apiBaseUrl, prisma, owner.token, botId, {
        intent: 'rollback_combined_compile',
        screenshotKey: screenshotStorageKey,
      });
      const rollbackRevRes = await apiJson<{ id: string }>(
        apiBaseUrl,
        `/skills/${baseSkillId}/revise`,
        owner.token,
        { method: 'POST', body: { instruction: 'rollback_combined_revise' } },
      );
      expect(rollbackRevRes.status).toBe(202);
      const rollbackRevId = rollbackRevRes.body.id;

      expect(await compileQueue.getJobState(rollbackRecId)).toBe('waiting');
      expect(await reviseQueue.getJobState(rollbackRevId)).toBe('waiting');
      expect(stub.calls).toHaveLength(0);

      // Stop split API, then restart the same compatible image in combined mode without disabled groups.
      await ownerWs.close();
      await otherWs.close();
      const oldExit = await apiProc.stopGracefully();
      expect(oldExit, apiProc.logs()).toEqual([0, null]);

      apiProc = spawnCompiledProcess(
        'dist/main.js',
        apiEnv({ CREWAID_DISABLED_WORKER_GROUPS: '', SKILL_COMPILE_WORKER: 'true' }),
      );
      await waitForHttpHealth(apiBaseUrl, apiProc);

      await vi.waitFor(
        async () => {
          const rec = await prisma.recording.findUniqueOrThrow({ where: { id: rollbackRecId } });
          const rev = await prisma.skillRevision.findUniqueOrThrow({
            where: { id: rollbackRevId },
          });
          expect(rec.state).toBe('READY');
          expect(rev.status).toBe('SUCCEEDED');
          expect(rev.resultSkillId).not.toBeNull();
        },
        { timeout: 20_000 },
      );

      expect(await prisma.skill.count({ where: { botId, sourceRecordingId: rollbackRecId } })).toBe(
        1,
      );
      expect(
        stub.calls.filter((c) => c.promptText.includes('rollback_combined_compile')),
      ).toHaveLength(1);
      expect(
        stub.calls.filter((c) => c.promptText.includes('rollback_combined_revise')),
      ).toHaveLength(1);
      expect(stub.calls.every((c) => c.workerPid === apiProc.pid)).toBe(true);
    }, 35_000);
  },
);
