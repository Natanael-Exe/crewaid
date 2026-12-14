import './assert-cloud-edition.js';
import '../worker/assert-role.js';
import '../config/check-environment.js';
import { resolveProcessPolicy } from '../common/process-policy.js';
import { bootstrapWorker } from '../worker/bootstrap.js';
import { CloudWorkerModule } from './cloud-worker.module.js';

const policy = resolveProcessPolicy();
void bootstrapWorker(CloudWorkerModule.forPolicy(policy), policy);
