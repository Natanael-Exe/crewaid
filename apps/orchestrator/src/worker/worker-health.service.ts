import { renameSync, writeFileSync } from 'node:fs';
import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { RedisBusService } from '../common/redis-bus.service.js';
import { READY_FILE } from '../worker-health.js';

@Injectable()
export class WorkerHealthService implements OnModuleDestroy {
  private readonly logger = new Logger(WorkerHealthService.name);
  private timer?: NodeJS.Timeout;
  private draining = false;

  constructor(@Inject(RedisBusService) private readonly bus: RedisBusService) {}

  async start(): Promise<void> {
    if (this.draining) return;
    await this.report();
    if (!this.draining)
      this.timer = setInterval(() => {
        void this.report().catch(() => this.logger.warn('Failed to write worker health'));
      }, 10_000).unref();
  }

  private write(status: string): void {
    const file = READY_FILE + '.' + this.bus.instanceId;
    writeFileSync(file, status, { mode: 0o600 });
    renameSync(file, READY_FILE);
  }

  private async report(): Promise<void> {
    const status = {
      instanceId: this.bus.instanceId,
      timestamp: Date.now(),
      draining: this.draining,
      redisConnected: this.bus.isConnected(),
    };
    const data = JSON.stringify(status);
    if (this.draining) this.write(data);
    const sent = await this.bus.heartbeat(data);
    // An earlier heartbeat may resolve after SIGTERM.
    if (!this.draining)
      this.write(sent ? data : JSON.stringify({ ...status, redisConnected: false }));
  }

  markDraining(): void {
    this.draining = true;
    clearInterval(this.timer);
    // Remote health must not hold the processor drain hostage.
    void this.report().catch(() => this.logger.warn('Failed to publish draining state'));
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }
}
