import 'reflect-metadata';
import { writeSync } from 'node:fs';
import { Processor } from '@nestjs/bullmq';
import { Worker } from 'bullmq';
import { ModelResolutionService } from '../../dist/models/model-resolution.service.js';
import { PrismaService } from '../../dist/prisma/prisma.service.js';
import { SkillCompileProcessor } from '../../dist/skills/skill-compile.processor.js';
import { SkillCompileService } from '../../dist/skills/skill-compile.service.js';
import { SkillReviseProcessor } from '../../dist/skills/skill-revise.processor.js';

const stubOrigin = process.env.TEST_MODEL_STUB_URL?.trim();
const origFetch = globalThis.fetch.bind(globalThis);
const log = (message) => writeSync(1, 'fixture/' + message + '\n');

if (stubOrigin) {
  globalThis.fetch = async (input, init) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(rawUrl);
    if (parsed.origin === 'https://api.openai.com' || parsed.origin === 'https://openrouter.ai') {
      const target = new URL(parsed.pathname + parsed.search, stubOrigin);
      const headers = new Headers(input instanceof Request ? input.headers : undefined);
      if (init?.headers) {
        new Headers(init.headers).forEach((value, key) => headers.set(key, value));
      }
      headers.set('x-crewaid-worker-pid', String(process.pid));
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const body =
        init?.body !== undefined
          ? init.body
          : input instanceof Request && method !== 'GET' && method !== 'HEAD'
            ? await input.arrayBuffer()
            : undefined;
      return origFetch(target, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        ...(signal ? { signal } : {}),
      });
    }
    return origFetch(input, init);
  };
}

const lockMs = Number(process.env.TEST_BULL_LOCK_MS || '0');
if (Number.isFinite(lockMs) && lockMs > 0) {
  const stalledInterval = Math.max(200, Math.floor(lockMs / 2));
  Processor('skill.compile', { concurrency: 4, lockDuration: lockMs, stalledInterval })(
    SkillCompileProcessor,
  );
  Processor('skill.revise', { concurrency: 2, lockDuration: lockMs, stalledInterval })(
    SkillReviseProcessor,
  );
}

if (process.env.TEST_LOG_BULL_LIFECYCLE === '1') {
  const origPause = Worker.prototype.pause;
  Worker.prototype.pause = function (doNotWaitActive) {
    log('pause-' + this.name + '-' + Boolean(doNotWaitActive));
    return origPause.call(this, doNotWaitActive);
  };
  const origClose = Worker.prototype.close;
  Worker.prototype.close = function (force) {
    log('close-' + this.name + '-' + Boolean(force));
    return origClose.call(this, force);
  };
  const origDestroy = PrismaService.prototype.onModuleDestroy;
  PrismaService.prototype.onModuleDestroy = function () {
    log('prisma-destroy');
    return origDestroy.call(this);
  };
  const origRun = SkillCompileService.prototype.run;
  SkillCompileService.prototype.run = async function (recordingId) {
    log('compile-start-' + recordingId);
    const result = await origRun.call(this, recordingId);
    log('compile-done-' + recordingId);
    return result;
  };
}

if (process.env.TEST_HANG_PROCESSOR === '1') {
  SkillCompileService.prototype.run = function (recordingId) {
    log('hung-started-' + recordingId);
    return new Promise(() => {});
  };
}

if (process.env.TEST_BEFORE_DISPATCH_HOOK === '1' && stubOrigin) {
  const origResolveText = ModelResolutionService.prototype.resolveText;
  ModelResolutionService.prototype.resolveText = async function (userId, modelRef) {
    await origFetch(
      `${stubOrigin}/__hook/before-dispatch?pid=${process.pid}&userId=${encodeURIComponent(userId)}`,
    );
    return origResolveText.call(this, userId, modelRef);
  };
}
