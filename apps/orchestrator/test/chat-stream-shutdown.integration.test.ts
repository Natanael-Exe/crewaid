/**
 * Shutdown with a chat stream open.
 *
 * Node's HTTP server waits for every open response before `close()` resolves,
 * and a chat stream is a response that stays open for as long as its run does.
 * `bootstrap-lifecycle.integration.test.ts` proves an open WebSocket does not
 * hold `app.close()`; this is the same property for `GET /bots/:id/chat`
 * tailing a run that has not finished, which is what a deploy meets while a
 * bot is mid-turn.
 */
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import { EventType, type StreamChunk } from '@tanstack/ai';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { signIn, signOutAndDelete, type SignedInUser } from './auth-fixture.js';
import { RunLeaseService } from '../src/agent/persistence/run-lease.js';
import { createRunEventLog } from '../src/agent/persistence/run-event-log.js';
import { RunEventWakeupsService } from '../src/chat/run-event-wakeups.service.js';
import { userMessage } from './mod-ai06-owned-harness.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const CLOSE_BUDGET_MS = 5_000;

function text(delta: string): StreamChunk {
  return { type: EventType.TEXT_MESSAGE_CONTENT, messageId: 'm1', delta, timestamp: Date.now() };
}

describe.skipIf(!DATABASE_URL)('shutdown with an open chat stream (real app, real db)', () => {
  let app: INestApplication | undefined;
  let prisma: PrismaService | undefined;
  let owner: SignedInUser | undefined;
  let closed = false;

  afterAll(async () => {
    // A fresh client: the app's own is gone once close() has run.
    if (owner !== undefined) {
      const { createPrismaClient } = await import('../src/prisma/prisma-client.factory.js');
      const cleanup = createPrismaClient();
      await cleanup.user.deleteMany({ where: { id: owner.userId } }).catch(() => undefined);
      await cleanup.$disconnect();
    }
    if (!closed) await app?.close();
  });

  it(`closes within ${CLOSE_BUDGET_MS / 1000}s while a stream tails a live run`, async () => {
    const { Test } = await import('@nestjs/testing');
    const { AppModule } = await import('../src/app.module.js');
    const { configureApp } = await import('../src/configure-app.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as AddressInfo;
    prisma = app.get(PrismaService);
    owner = await signIn(prisma, { label: 'chatshutdown' });

    const bot = await prisma.bot.create({
      data: {
        userId: owner.userId,
        name: `shutdown-${randomUUID()}`,
        role: 'fixture',
        avatarColor: '#8B6F47',
        systemPrompt: '',
      },
    });
    const thread = await prisma.conversation.create({ data: { botId: bot.id } });
    const triggerMessageId = await userMessage(prisma, bot.id, thread.id, 'hello');
    const claim = await new RunLeaseService(prisma).claim({
      userId: owner.userId,
      botId: bot.id,
      threadId: thread.id,
      runId: randomUUID(),
      triggerMessageId,
    });
    if (claim.kind !== 'claimed') throw new Error('fixture');
    const log = createRunEventLog(
      prisma,
      { userId: owner.userId, botId: bot.id, threadId: thread.id, runId: claim.lease.runId },
      { wakeups: app.get(RunEventWakeupsService), writer: claim.lease },
    );
    // One frame and no close: the run is still going when the deploy lands.
    await log.append([text('working')]);

    const response = await fetch(
      `http://127.0.0.1:${port}/api/v1/bots/${bot.id}/chat?runId=${claim.lease.runId}`,
      { headers: owner.headers },
    );
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('working');

    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        app.close().then(() => {
          closed = true;
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`app.close() timed out after ${CLOSE_BUDGET_MS}ms`)),
            CLOSE_BUDGET_MS,
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      await reader.cancel().catch(() => undefined);
    }
    expect(closed).toBe(true);
    expect(Date.now() - started).toBeLessThan(CLOSE_BUDGET_MS);
  }, 60_000);
});
