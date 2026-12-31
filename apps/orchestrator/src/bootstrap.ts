import type { IncomingMessage, ServerResponse } from 'node:http';
import { ChatDeliveryController } from './chat/chat-delivery.controller.js';
import { RunRecoveryService } from './chat/run-recovery.service.js';
import { installWorkerShutdown, startConsumers } from './common/worker-shutdown.js';
import { WorkerDrainService } from './common/worker-drain.service.js';
import { NestFactory } from '@nestjs/core';
import { Logger, type Type } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ConfigService } from '@nestjs/config';
import { NEST_APP_OPTIONS } from './nest-app-options.js';
import { TaskStartService } from './work/task-start.service.js';
import { RecordingsService } from './recordings/recordings.service.js';
import { SkillJobReconciler } from './skills/skill-job-reconciler.service.js';
import { SkillRunService } from './skills/skill-run.service.js';
import { ChatSendService } from './chat/chat-send.service.js';
import { MachineProcessService } from './sandbox/machine-process.service.js';
import { PROCESS_POLICY } from './common/queue-core.module.js';
import type { ProcessPolicy } from './common/process-policy.js';
import { configureApp } from './configure-app.js';
import type { Environment } from './config/environment.js';
import { StructuredLogger } from './logging/structured-logger.js';
import { messageKeyring } from './credentials/message-cipher.js';
import { sealStoredMessages } from './messages/seal-stored-messages.js';
import { createPrismaClient } from './prisma/prisma-client.factory.js';

/**
 * Boots an orchestrator around `rootModule`: `AppModule` from `main.ts`, or
 * `CloudAppModule` from `ee/main.ts` (D-238). One startup path for both, so the
 * recovery sweeps below cannot drift between the editions.
 *
 * Global prefix: REST mounts everything under /api/v1. `/health` is registered
 * without the prefix (liveness probes target the bare path) and is `@Public()`.
 *
 * WS: WebSocket single endpoint at /ws with ?token= — CrewaidWsAdapter's ws
 * verifyClient hook rejects bad/missing credentials with HTTP 401 during the
 * Upgrade, before a socket is established. The gateway keeps a defense-in-depth
 * check for nonstandard adapters.
 *
 * Multer upload limits ({ fileSize: 25 MiB, files: 5 }) are deliberate
 * config on the FileInterceptor, and MulterErrorFilter maps limit violations
 * to 413 — never the library-default 400.
 *
 * dist/ is the only supported boot path: `tsx src/main.ts` runs esbuild,
 * which emits no design:paramtypes, so Nest DI fails at bootstrap (500 on
 * every route). Build with tsc, run `node dist/main.js`.
 */
export async function bootstrap(rootModule: Type<unknown>): Promise<void> {
  // `bufferLogs` holds what is logged while providers are built (a factory
  // that reports where artifacts are stored, say) until `useLogger` below, so
  // it goes out as structured, redacted JSON rather than through Nest's
  // plain-text default. Not in NEST_APP_OPTIONS: test bootstraps share those
  // options and never call `useLogger`, so their logs would stay buffered.
  const app = await NestFactory.create<NestExpressApplication>(rootModule, {
    ...NEST_APP_OPTIONS,
    bufferLogs: true,
  });
  app.useLogger(app.get(StructuredLogger));
  configureApp(app, app.get(StructuredLogger));
  const policy = app.get<ProcessPolicy>(PROCESS_POLICY);
  const drain = app.get(WorkerDrainService);
  const server = app.getHttpServer();
  let httpClosed = false;
  // The server's close callback also waits for upgraded sockets. Those are
  // closed by Nest after the drain, so wait only for ordinary responses here.
  app.use((_req: IncomingMessage, res: ServerResponse, next: () => void) => {
    // A kept-alive connection can still carry a request after the listener closes.
    if (httpClosed) {
      res.writeHead(503, { Connection: 'close' }).end();
      return;
    }
    drain.trackResponse(new Promise<void>((resolve) => res.once('close', resolve)));
    next();
  });
  installWorkerShutdown(app, policy, {
    stopAdmission: () =>
      Promise.all([
        app.get(RunRecoveryService).stop(),
        app.get(TaskStartService).stopRecovery(),
      ]).then(() => undefined),
    closeHttp: (graceMs) => {
      httpClosed = true;
      if (server.listening) server.close();
      // Open SSE tails are tracked as responses above; destroy them here so the
      // drain does not wait on passive readers before app.close() can invoke
      // beforeApplicationShutdown().
      app.get(ChatDeliveryController).closeOpenStreams();
      setTimeout(() => server.closeAllConnections(), graceMs).unref();
    },
  });
  // A RECORDING row whose tee died with the last process captures nothing
  // and still counts as work to the idle sweep, so it would pin that bot's
  // container open for this process's whole life.
  await app.get(RecordingsService).recoverInterruptedRecordings();

  // A PENDING/RUNNING skill run is claimed in memory and executed by this
  // process alone, and — unlike a recording — §8 does not count its row as
  // work, so nothing else would ever revisit it. Left alone it says RUNNING
  // forever; the sweep settles it FAILED with the reason.
  await app.get(SkillRunService).recoverInterruptedRuns();

  // An AGENT_TURN whose producer died mid-flight stays `running` holding the
  // one-active-run fence: every later message is refused RUN_BUSY and every
  // queued trigger deferred behind a run that will never answer. The
  // expired-lease sweep claims those rows and resumes their owned producer.
  // Keep sweeping: a quick restart can precede the dead worker's lease expiry.
  await app.get(ChatSendService).startRecovery();

  // D-249: re-attach exit watchers for durable managed background processes.
  void app
    .get(MachineProcessService)
    .recoverActiveWatches()
    .catch((error: unknown) => {
      bootLogger.error(
        `active process watch recovery failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });

  const bootLogger = new Logger('Bootstrap');
  if (policy.redisUrl === null) {
    bootLogger.warn('REDIS_URL is not set: recordings will not compile into skills');
  } else if (!policy.consumerGroups.has('skills')) {
    bootLogger.warn('This process queues skill compiles and revisions but runs none of them');
  }

  if (policy.ownsMaintenance && policy.redisUrl === null) {
    await app.get(RecordingsService).failUnqueuedCompilations();
  }

  // New messages are sealed as they are written. Rows from before that,
  // or still under a key since rotated out, are sealed here, so the promise
  // holds for what was already stored without an operator step. Not awaited,
  // like the sweep above: it reads the whole backlog once, and each row is
  // replaced only if it still holds what was read. Its own client, because it
  // has to see what is stored rather than what the sealing client would open.
  const sealing = messageKeyring();
  if (sealing !== null) {
    const stored = createPrismaClient();
    void sealStoredMessages(stored, sealing)
      .then((sealed) => {
        if (sealed.messages + sealed.runEvents + sealed.compactionStates + sealed.webSources > 0) {
          bootLogger.log(
            `sealed ${String(sealed.messages)} stored message(s), ${String(sealed.runEvents)} run event(s), ${String(sealed.compactionStates)} compaction checkpoint(s), and ${String(sealed.webSources)} turn web source set(s)`,
          );
        }
        if (sealed.unreadable > 0) {
          bootLogger.error(
            `${String(sealed.unreadable)} stored row(s) are sealed under a key that is not in CREWAID_CREDENTIAL_KEYRING`,
          );
        }
      })
      .catch((error: unknown) => {
        bootLogger.error(
          `sealing stored messages failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => void stored.$disconnect());
  }

  // Validated with the rest of the environment before the app was created.
  const config = app.get<ConfigService<Environment, true>>(ConfigService);
  const port = Number(config.get('PORT', { infer: true }) || 3000);
  await app.init();
  if (drain.isDraining) return;
  // Keep recovery on the server even when all skill consumers are remote,
  // starting only after lifecycle hooks initialize Prisma and Redis.
  if (policy.ownsMaintenance && policy.redisUrl !== null) {
    app.get(SkillJobReconciler).start();
  }
  // ChatSendService binds TanStackTurns in onModuleInit. A recovery scan
  // before app.init() would try dispatching into an empty holder.
  if (policy.ownsMaintenance) await app.get(TaskStartService).startRecovery();
  await startConsumers(app, policy);
  if (drain.isDraining) return;
  await app.listen(port);
  bootLogger.log(`Orchestrator listening on :${port}`);
}
