import 'reflect-metadata';
import { writeSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { Processor } from '@nestjs/bullmq';
import { Worker } from 'bullmq';
import { SkillCompileProcessor } from '../../dist/skills/skill-compile.processor.js';
import { SkillCompileService } from '../../dist/skills/skill-compile.service.js';
import { RedisBusService } from '../../dist/common/redis-bus.service.js';
import { trackWorkerTask } from '../../dist/common/worker-context.js';
import { PrismaService } from '../../dist/prisma/prisma.service.js';

const log = (message) => writeSync(1, 'fixture/' + message + '\n');
const hang = () => new Promise(() => {});
const mode = process.env.TEST_MODE;
Processor('skill.compile', { concurrency: 1, lockDuration: 800, stalledInterval: 400 })(
  SkillCompileProcessor,
);

// Hold a real lock after BullMQ emits 'active' but before processor entry.
const call = Worker.prototype.callProcessJob;
Worker.prototype.callProcessJob = async function (...args) {
  if (mode === 'late' && this.name === 'skill.compile') {
    log('claimed');
    await sleep(250);
  }
  return call.apply(this, args);
};

const pause = Worker.prototype.pause;
Worker.prototype.pause = function (local) {
  log('pause-' + this.name + '-' + local);
  return pause.call(this, local);
};
const close = Worker.prototype.close;
Worker.prototype.close = function (force) {
  log('close-' + this.name + '-' + Boolean(force));
  return close.call(this, force);
};
const disconnect = PrismaService.prototype.onModuleDestroy;
PrismaService.prototype.onModuleDestroy = function () {
  log('destroy');
  return mode === 'disconnect' ? hang() : disconnect.call(this);
};

const heartbeat = RedisBusService.prototype.heartbeat;
RedisBusService.prototype.heartbeat = function (value) {
  return JSON.parse(value).draining ? hang() : heartbeat.call(this, value);
};
const publish = RedisBusService.prototype.publish;
RedisBusService.prototype.publish = async function (...args) {
  await sleep(75);
  await publish.apply(this, args);
};
SkillCompileService.prototype.run = async function (id) {
  log('started-' + id);
  if (mode === 'hung') return hang();
  const work = async () => {
    await sleep(mode === 'disconnect' ? 5 : Number(process.env.TEST_WORK_MS ?? 250));
    await this.prisma.$executeRaw`CREATE TEMP TABLE test_drain AS SELECT 1 AS value`;
    this.events.emitRecordingState('fixture-bot', 'fixture-recording', 'READY');
    log('wrote');
  };
  if (mode === 'detached') trackWorkerTask('detached', work());
  else await work();
};
