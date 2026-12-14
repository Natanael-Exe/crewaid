import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BILLING_PLANS } from '@crewaid/shared';
import { workerRedisConnection } from '../../src/common/queue-config.js';
import { environmentProblems } from '../../src/config/environment.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { SKILL_COMPILE_JOB } from '../../src/skills/skill-compile.queue.js';
import { SKILL_REVISE_JOB } from '../../src/skills/skill-revise.queue.js';
import { signIn, signOutAndDelete, type SignedInUser } from '../auth-fixture.js';
import {
  allocatePort,
  apiJson,
  cleanupRedisPrefix,
  compiledSkillJson,
  connectWs,
  ORCHESTRATOR_ROOT,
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
  type Wave1aModelStub,
  type WsRecorder,
} from '../worker-fixtures/wave1a-harness.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'];

const CLOUD_OPENROUTER_KEY = 'sk-or-test-wave1a-cloud-included-key';

describe('Wave 1A cloud production R2 configuration guard', () => {
  const keyring = JSON.stringify({ 1: '9'.repeat(64) });
  const baseProdEnv: Record<string, string> = {
    PATH: process.env['PATH'] ?? '',
    NODE_ENV: 'production',
    LOG_LEVEL: 'error',
    CREWAID_EDITION: 'cloud',
    DATABASE_URL: 'postgresql://crewaid:crewaid@127.0.0.1:5432/crewaid',
    REDIS_URL: 'redis://127.0.0.1:6379',
    CREWAID_CREDENTIAL_KEYRING: keyring,
    ARTIFACT_DIR: '/tmp/crewaid-prod-r2-guard-test',
    ARTIFACT_SHARED_FS: 'true',
  };

  it('refuses compiled dist/ee/worker.js and dist/ee/main.js in production cloud without complete R2 credentials', () => {
    const workerNoR2 = spawnSync(process.execPath, ['dist/ee/worker.js'], {
      cwd: ORCHESTRATOR_ROOT,
      encoding: 'utf8',
      timeout: 5_000,
      env: {
        ...baseProdEnv,
        CREWAID_PROCESS_ROLE: 'worker',
        CREWAID_WORKER_GROUPS: 'skills',
      },
    });
    expect(workerNoR2.status).toBe(1);
    expect(workerNoR2.stderr).toContain('CREWAID_EDITION=cloud stores files in R2 only');

    const workerPartialR2 = spawnSync(process.execPath, ['dist/ee/worker.js'], {
      cwd: ORCHESTRATOR_ROOT,
      encoding: 'utf8',
      timeout: 5_000,
      env: {
        ...baseProdEnv,
        CREWAID_PROCESS_ROLE: 'worker',
        CREWAID_WORKER_GROUPS: 'skills',
        ARTIFACT_R2_BUCKET: 'only-bucket',
      },
    });
    expect(workerPartialR2.status).toBe(1);
    expect(workerPartialR2.stderr).toContain('R2 artifact storage is partly configured');

    const apiNoR2 = spawnSync(process.execPath, ['dist/ee/main.js'], {
      cwd: ORCHESTRATOR_ROOT,
      encoding: 'utf8',
      timeout: 5_000,
      env: {
        ...baseProdEnv,
        CREWAID_PROCESS_ROLE: 'combined',
        CREWAID_DISABLED_WORKER_GROUPS: 'skills',
        BETTER_AUTH_SECRET: 'prod-guard-test-better-auth-secret-000000',
        BETTER_AUTH_URL: 'https://crewaid.example.com',
        STRIPE_SECRET_KEY: 'sk_test_guard_only',
        STRIPE_WEBHOOK_SECRET: 'whsec_test_guard_only',
        STRIPE_PRICE_STARTER: 'price_starter',
        STRIPE_PRICE_PRO: 'price_pro',
        SANDBOX_SUPERVISOR_URL: 'http://127.0.0.1:7300',
        SANDBOX_SUPERVISOR_SECRET: 'prod-guard-supervisor-secret-000000',
      },
    });
    expect(apiNoR2.status).toBe(1);
    expect(apiNoR2.stderr).toContain('CREWAID_EDITION=cloud stores files in R2 only');

    // A production cloud worker with complete R2 credentials passes validation without disk, Stripe, or Better Auth.
    expect(
      environmentProblems({
        ...baseProdEnv,
        CREWAID_PROCESS_ROLE: 'worker',
        CREWAID_WORKER_GROUPS: 'skills',
        ARTIFACT_DIR: '',
        ARTIFACT_SHARED_FS: '',
        ARTIFACT_R2_ACCOUNT_ID: 'acct-id',
        ARTIFACT_R2_ACCESS_KEY_ID: 'key-id',
        ARTIFACT_R2_SECRET_ACCESS_KEY: 'secret-key',
        ARTIFACT_R2_BUCKET: 'artifacts-prod',
      }),
    ).toEqual([]);
  });
});

describe.skipIf(!DATABASE_URL || !REDIS_URL)(
  'Wave 1A cloud split skills workers (compiled dist/ee/main.js + dist/ee/worker.js)',
  () => {
    const runId = randomUUID().slice(0, 8);
    const bullPrefix = `wave1a-cloud-bull-${runId}`;
    const busPrefix = `wave1a-cloud-bus-${runId}`;
    const keyring = JSON.stringify({
      1: '7'.repeat(64),
      2: randomBytes(32).toString('hex'),
    });

    let artifactDir: string;
    let prisma: PrismaService;
    let redis: Redis;
    let compileQueue: Queue;
    let reviseQueue: Queue;
    let stub: Wave1aModelStub;
    let apiPort: number;
    let apiBaseUrl: string;
    let apiProc: ManagedProcess;
    let workerProc: ManagedProcess;

    let accountA: SignedInUser;
    let accountB: SignedInUser;
    let wsA: WsRecorder;
    let wsB: WsRecorder;
    let botAId: string;
    let periodStart: Date;
    let periodEnd: Date;
    let screenshotStorageKey: string;

    beforeAll(async () => {
      artifactDir = mkdtempSync(path.join(tmpdir(), `crewaid-wave1a-cloud-${runId}-`));
      prisma = new PrismaService();
      await prisma.$connect();
      redis = new Redis(REDIS_URL!);
      const queueOpts = { connection: workerRedisConnection(REDIS_URL!), prefix: bullPrefix };
      compileQueue = new Queue(SKILL_COMPILE_JOB, queueOpts);
      reviseQueue = new Queue(SKILL_REVISE_JOB, queueOpts);
      stub = await startWave1aModelStub('cloud_skill');

      apiPort = await allocatePort();
      apiBaseUrl = `http://127.0.0.1:${apiPort}`;

      const sharedEnv: Record<string, string | undefined> = {
        ...process.env,
        NODE_ENV: 'test',
        LOG_LEVEL: 'error',
        CREWAID_EDITION: 'cloud',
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
        CREWAID_OPENROUTER_API_KEY: CLOUD_OPENROUTER_KEY,
        TEST_MODEL_STUB_URL: stub.origin,
      };

      // Boot compiled Cloud API with Stripe + Better Auth test config and skills disabled locally.
      apiProc = spawnCompiledProcess('dist/ee/main.js', {
        ...sharedEnv,
        CREWAID_PROCESS_ROLE: 'combined',
        CREWAID_DISABLED_WORKER_GROUPS: 'skills',
        CREWAID_WORKER_GROUPS: '',
        DATABASE_POOL_MAX: '10',
        PORT: String(apiPort),
        BETTER_AUTH_SECRET: 'wave1a-cloud-better-auth-secret-000000',
        BETTER_AUTH_URL: apiBaseUrl,
        STRIPE_SECRET_KEY: 'sk_test_wave1a_never_called',
        STRIPE_WEBHOOK_SECRET: 'whsec_test_wave1a_never_called',
        STRIPE_PRICE_STARTER: 'price_test_wave1a_starter',
        STRIPE_PRICE_PRO: 'price_test_wave1a_pro',
        SKILL_COMPILE_WORKER: 'true',
        BOT_MESSAGE_WORKER: 'false',
        ROUTINE_WORKER: 'false',
        TELEGRAM_WORKER: 'false',
        PROACTIVE_SWEEP_INTERVAL_MS: '0',
        SANDBOX_METER_INTERVAL_MS: '0',
        SANDBOX_SUPERVISOR_URL: 'http://127.0.0.1:1',
        SANDBOX_SUPERVISOR_SECRET: 'wave1a-cloud-supervisor-secret-000000',
        SANDBOX_RECONCILE_ON_BOOT: 'false',
        SANDBOX_IDLE_STOP_MS: '0',
        SANDBOX_HEALTH_INTERVAL_MS: '0',
        SANDBOX_MAX_RUNNING: '1000000',
        ARTIFACT_REAP_INTERVAL_MS: '0',
        ARTIFACT_REAP_ON_BOOT: 'false',
        ACCOUNT_CLEANUP_INTERVAL_MS: '0',
        RATE_LIMIT_PER_MINUTE: '0',
      });
      await waitForHttpHealth(apiBaseUrl, apiProc);

      // Boot compiled Cloud Worker WITHOUT Stripe, Better Auth, migration, or sandbox secrets.
      const knownHeartbeats = new Set<string>();
      workerProc = spawnCompiledProcess('dist/ee/worker.js', {
        ...sharedEnv,
        CREWAID_PROCESS_ROLE: 'worker',
        CREWAID_WORKER_GROUPS: 'skills',
        CREWAID_DISABLED_WORKER_GROUPS: '',
        DATABASE_POOL_MAX: '5',
        WORKER_SHUTDOWN_TIMEOUT_MS: '600000',
        MIGRATION_DATABASE_URL: undefined,
        BETTER_AUTH_SECRET: undefined,
        BETTER_AUTH_URL: undefined,
        STRIPE_SECRET_KEY: undefined,
        STRIPE_WEBHOOK_SECRET: undefined,
        STRIPE_PRICE_STARTER: undefined,
        STRIPE_PRICE_PRO: undefined,
        SANDBOX_SUPERVISOR_URL: undefined,
        SANDBOX_SUPERVISOR_SECRET: undefined,
      });
      await waitForNewWorkerHeartbeat(redis, busPrefix, knownHeartbeats, workerProc);

      accountA = await signIn(prisma, { label: `w1a_cloud_a_${runId}` });
      accountB = await signIn(prisma, { label: `w1a_cloud_b_${runId}` });

      periodStart = new Date(Date.now() - 60_000);
      periodEnd = new Date(Date.now() + 24 * 60 * 60 * 1000);
      for (const user of [accountA, accountB]) {
        await prisma.subscription.create({
          data: {
            id: `sub_${randomUUID()}`,
            referenceId: user.userId,
            plan: 'starter',
            status: 'trialing',
            periodStart,
            periodEnd,
          },
        });
      }

      wsA = await connectWs(apiBaseUrl, accountA.token);
      wsB = await connectWs(apiBaseUrl, accountB.token);

      // Provision Crewaid included model (crewaid/default, supportsVision: true) for accountA.
      const modelsRes = await apiJson<{ models: Array<{ id: string; kind: string }> }>(
        apiBaseUrl,
        '/models',
        accountA.token,
      );
      expect(modelsRes.status).toBe(200);
      expect(modelsRes.body.models.some((m) => m.kind === 'crewaid')).toBe(true);

      const sandbox = await prisma.sandbox.create({
        data: {
          userId: accountA.userId,
          provider: 'crewaid-docker',
          state: 'RUNNING',
          widthPx: 1280,
          heightPx: 800,
        },
      });
      const bot = await prisma.bot.create({
        data: {
          userId: accountA.userId,
          name: `cloud-bot-${runId}`,
          role: 'cloud worker fixture',
          avatarColor: '#3B6E8C',
          systemPrompt: 'fixture',
          modelId: 'default',
          sandboxId: sandbox.id,
        },
      });
      botAId = bot.id;

      const uploaded = await uploadPngAttachment(apiBaseUrl, accountA.token, PIXEL_PNG_BUFFER);
      screenshotStorageKey = uploaded.storageKey;
    }, 35_000);

    afterAll(async () => {
      stub?.releaseAll();
      await workerProc?.stopGracefully(5000).catch(() => workerProc?.killNow());
      await apiProc?.stopGracefully(5000).catch(() => apiProc?.killNow());
      await wsA?.close().catch(() => undefined);
      await wsB?.close().catch(() => undefined);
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
        if (botAId)
          await prisma.skill.deleteMany({ where: { botId: botAId } }).catch(() => undefined);
        for (const user of [accountA, accountB]) {
          if (!user) continue;
          await prisma.subscription
            .deleteMany({ where: { referenceId: user.userId } })
            .catch(() => undefined);
          await signOutAndDelete(prisma, user.userId).catch(() => undefined);
        }
        await prisma.$disconnect().catch(() => undefined);
      }
      if (artifactDir) rmSync(artifactDir, { recursive: true, force: true });
    }, 30_000);

    it('reserves and settles included-model charges in the worker and bridges 80% and 100% usage.notice once each to account A only without botId', async () => {
      const trialAllowanceUsd = BILLING_PLANS.trial.modelAllowanceUsd;
      const call1CostUsd = trialAllowanceUsd * 0.8; // crosses 80%
      const call2CostUsd = trialAllowanceUsd * 0.25; // crosses 100%

      const call1Gate = Promise.withResolvers<void>();
      const call2Gate = Promise.withResolvers<void>();
      stub.setResponder(async (call): Promise<ModelReply> => {
        if (call.promptText.includes('cloud_cross_80')) {
          await call1Gate.promise;
          return {
            text: compiledSkillJson('cloud_skill', 'cloud_cross_80'),
            costUsd: call1CostUsd,
          };
        }
        if (call.promptText.includes('cloud_cross_100')) {
          await call2Gate.promise;
          return {
            text: compiledSkillJson('cloud_skill', 'cloud_cross_100'),
            costUsd: call2CostUsd,
          };
        }
        return { text: compiledSkillJson('cloud_skill', `call_${call.id}`), costUsd: 0.05 };
      });

      try {
        // ── Call 1: crosses 80% ──
        const rec1Id = await submitRecordingCompile(apiBaseUrl, prisma, accountA.token, botAId, {
          intent: 'cloud_cross_80',
          screenshotKey: screenshotStorageKey,
        });
        await vi.waitFor(
          () =>
            expect(
              stub.calls.some(
                (c) => c.promptText.includes('cloud_cross_80') && c.workerPid === workerProc.pid,
              ),
            ).toBe(true),
          { timeout: 15_000 },
        );

        // Assert reservation committed BEFORE settlement while upstream is still open.
        const call1 = stub.calls.find((c) => c.promptText.includes('cloud_cross_80'));
        expect(call1?.authorization).toBe(`Bearer ${CLOUD_OPENROUTER_KEY}`);
        expect(call1?.imagesBase64).toContain(PIXEL_PNG_BASE64);
        const reserved1 = await prisma.modelCharge.findMany({
          where: { userId: accountA.userId, periodStart },
          orderBy: { createdAt: 'asc' },
        });
        expect(reserved1).toHaveLength(1);
        expect(reserved1[0]?.settledAt).toBeNull();
        expect(Number(reserved1[0]?.costMicroUsd)).toBeGreaterThan(0);
        const ledgerReserved1 = await prisma.usageLedger.findUniqueOrThrow({
          where: { userId_periodStart: { userId: accountA.userId, periodStart } },
        });
        expect(ledgerReserved1.modelMicroUsd).toBe(reserved1[0]?.costMicroUsd);

        // Release Call 1 -> settle to 80% and bridge usage.notice(level=80).
        call1Gate.resolve();
        await vi.waitFor(
          async () => {
            const rec = await prisma.recording.findUniqueOrThrow({ where: { id: rec1Id } });
            expect(rec.state).toBe('READY');
          },
          { timeout: 15_000 },
        );

        const expectedMicro1 = Math.ceil(call1CostUsd * 1_000_000);
        const settled1 = await prisma.modelCharge.findUniqueOrThrow({
          where: { id: reserved1[0]!.id },
        });
        expect(settled1.settledAt).not.toBeNull();
        expect(Number(settled1.costMicroUsd)).toBe(expectedMicro1);
        const ledgerSettled1 = await prisma.usageLedger.findUniqueOrThrow({
          where: { userId_periodStart: { userId: accountA.userId, periodStart } },
        });
        expect(Number(ledgerSettled1.modelMicroUsd)).toBe(expectedMicro1);

        await vi.waitFor(() => {
          const notices = wsA.frames.filter((f) => f.type === 'usage.notice');
          expect(notices).toHaveLength(1);
          expect(notices[0]?.botId).toBeUndefined();
          expect(notices[0]?.payload).toEqual({
            kind: 'model',
            level: 80,
            resetsAt: periodEnd.toISOString(),
          });
        });
        expect(wsB.frames.filter((f) => f.type === 'usage.notice')).toEqual([]);

        // ── Call 2: crosses 100% ──
        const rec2Id = await submitRecordingCompile(apiBaseUrl, prisma, accountA.token, botAId, {
          intent: 'cloud_cross_100',
        });
        await vi.waitFor(
          () =>
            expect(
              stub.calls.some(
                (c) => c.promptText.includes('cloud_cross_100') && c.workerPid === workerProc.pid,
              ),
            ).toBe(true),
          { timeout: 15_000 },
        );

        // Assert second reservation while Call 2 is still in flight.
        const charges2 = await prisma.modelCharge.findMany({
          where: { userId: accountA.userId, periodStart },
          orderBy: { createdAt: 'asc' },
        });
        expect(charges2).toHaveLength(2);
        expect(charges2[1]?.settledAt).toBeNull();
        expect(Number(charges2[1]?.costMicroUsd)).toBeGreaterThan(0);

        // Release Call 2 -> settle past 100% and bridge usage.notice(level=100).
        call2Gate.resolve();
        await vi.waitFor(
          async () => {
            const rec = await prisma.recording.findUniqueOrThrow({ where: { id: rec2Id } });
            expect(rec.state).toBe('READY');
          },
          { timeout: 15_000 },
        );

        const expectedMicro2 = Math.ceil(call2CostUsd * 1_000_000);
        const settled2 = await prisma.modelCharge.findUniqueOrThrow({
          where: { id: charges2[1]!.id },
        });
        expect(settled2.settledAt).not.toBeNull();
        expect(Number(settled2.costMicroUsd)).toBe(expectedMicro2);
        const ledgerSettled2 = await prisma.usageLedger.findUniqueOrThrow({
          where: { userId_periodStart: { userId: accountA.userId, periodStart } },
        });
        expect(Number(ledgerSettled2.modelMicroUsd)).toBe(expectedMicro1 + expectedMicro2);

        await vi.waitFor(() => {
          const notices = wsA.frames.filter((f) => f.type === 'usage.notice');
          expect(notices).toHaveLength(2);
          expect(notices.every((n) => n.botId === undefined)).toBe(true);
          expect(notices.map((n) => n.payload)).toEqual([
            { kind: 'model', level: 80, resetsAt: periodEnd.toISOString() },
            { kind: 'model', level: 100, resetsAt: periodEnd.toISOString() },
          ]);
        });
        expect(wsB.frames).toEqual([]);

        // ── Call 3: exhausted allowance is refused before calling upstream ──
        const rec3Id = await submitRecordingCompile(apiBaseUrl, prisma, accountA.token, botAId, {
          intent: 'cloud_after_exhausted',
        });
        await vi.waitFor(
          async () => {
            const rec = await prisma.recording.findUniqueOrThrow({ where: { id: rec3Id } });
            expect(rec.state).toBe('FAILED');
          },
          { timeout: 15_000 },
        );
        expect(stub.calls).toHaveLength(2);
        expect(wsA.frames.filter((f) => f.type === 'usage.notice')).toHaveLength(2);
        expect(wsB.frames).toEqual([]);
      } finally {
        call1Gate.resolve();
        call2Gate.resolve();
      }
    }, 45_000);
  },
);
