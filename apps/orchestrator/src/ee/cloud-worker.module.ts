import { Module, type DynamicModule } from '@nestjs/common';
import { readEdition } from '../common/edition.config.js';
import { resolveProcessPolicy, type ProcessPolicy } from '../common/process-policy.js';
import { WorkerModule } from '../worker/worker.module.js';
import { readWorkerBillingConfig } from './billing/billing.config.js';
import { WorkerBillingModule } from './billing/worker-billing.module.js';

@Module({})
export class CloudWorkerModule {
  static forPolicy(policy: ProcessPolicy = resolveProcessPolicy()): DynamicModule {
    const config = readWorkerBillingConfig(readEdition(process.env), process.env);
    if (!config) throw new Error('Enterprise workers require CREWAID_EDITION=cloud');
    return {
      module: CloudWorkerModule,
      imports: [WorkerModule.forPolicy(policy), WorkerBillingModule.register(config)],
    };
  }
}
