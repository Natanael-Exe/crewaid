import { Module, type DynamicModule } from '@nestjs/common';
import { readEdition } from '../common/edition.config.js';
import {
  hasTurnConsumers,
  resolveProcessPolicy,
  type ProcessPolicy,
} from '../common/process-policy.js';
import { WorkerModule } from '../worker/worker.module.js';
import { readWorkerBillingConfig } from './billing/billing.config.js';
import { WorkerBillingModule } from './billing/worker-billing.module.js';

@Module({})
export class CloudWorkerModule {
  static forPolicy(policy: ProcessPolicy = resolveProcessPolicy()): DynamicModule {
    const edition = readEdition(process.env);
    if (
      edition === 'cloud' &&
      !policy.consumerGroups.has('skills') &&
      !policy.consumerGroups.has('memory') &&
      !hasTurnConsumers(policy.consumerGroups)
    ) {
      return { module: CloudWorkerModule, imports: [WorkerModule.forPolicy(policy)] };
    }
    const config = readWorkerBillingConfig(edition, process.env);
    if (!config) throw new Error('Enterprise workers require CREWAID_EDITION=cloud');
    return {
      module: CloudWorkerModule,
      imports: [WorkerModule.forPolicy(policy), WorkerBillingModule.register(config)],
    };
  }
}
