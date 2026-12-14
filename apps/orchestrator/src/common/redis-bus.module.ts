import { Global, Module } from '@nestjs/common';
import { RedisBusService } from './redis-bus.service.js';

/**
 * Global cross-process Redis Pub/Sub bus module.
 *
 * Static and `@Global()` so every feature module shares one `RedisBusService`
 * connection pair (`pub` + `sub`), and isolated unit tests importing a feature
 * module without `QueueCoreModule` fall back cleanly to no-op mode.
 */
@Global()
@Module({
  providers: [RedisBusService],
  exports: [RedisBusService],
})
export class RedisBusModule {}
