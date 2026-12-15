import { Module } from '@nestjs/common';

import { MemoryController } from './memory.controller.js';
import { MemoryJobServicesModule } from './memory-core.module.js';

/**
 * HTTP memory controller + shared memory services.
 *
 * Services live in `MemoryJobServicesModule` so HTTP routes, BotsModule, and
 * standalone memory workers share one singleton graph without bringing HTTP
 * controllers into `WorkerModule`.
 */
@Module({
  imports: [MemoryJobServicesModule],
  controllers: [MemoryController],
  exports: [MemoryJobServicesModule],
})
export class MemoryModule {}
