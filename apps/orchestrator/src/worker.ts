import './assert-oss-edition.js';
import './worker/assert-role.js';
import './config/check-environment.js';
import { resolveProcessPolicy } from './common/process-policy.js';
import { bootstrapWorker } from './worker/bootstrap.js';
import { WorkerModule } from './worker/worker.module.js';

const policy = resolveProcessPolicy();
void bootstrapWorker(WorkerModule.forPolicy(policy), policy);
