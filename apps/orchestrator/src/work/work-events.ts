import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PROCESS_POLICY } from '../common/queue-core.module.js';
import type { ProcessPolicy } from '../common/process-policy.js';
import { WORK_NUDGE_CHANNEL, type WorkNudgeEvent } from '../common/redis-bus.protocol.js';
import { RedisBusService } from '../common/redis-bus.service.js';
import { trackWorkerTask } from '../common/worker-context.js';
import { TurnEventBus } from '../agent/turn-event.bus.js';

export type SeriesFiredEvent = {
  readonly userId: string;
  readonly seriesId: string;
  readonly taskId: string;
  readonly assigneeBotId: string | null;
  readonly occursAt: Date;
  readonly autoStart: boolean;
};

export type TaskAssignedEvent = {
  readonly userId: string;
  readonly taskId: string;
  readonly title: string;
  readonly assigneeBotId: string;
  /** The bot that made the change, or null for the person. */
  readonly actorBotId: string | null;
};

export type TaskUnblockedEvent = {
  readonly userId: string;
  readonly taskId: string;
  readonly title: string;
  readonly assigneeBotId: string;
  /** The bot that made the change, or null for the person. */
  readonly actorBotId: string | null;
  readonly note?: string | undefined;
};

/**
 * The four Work invalidations, announced after the write commits, to
 * the windows of the user who owns the record and nobody else's, plus
 * in-process opt-in reactivity hooks consumed by `TaskStartService` (D-249).
 */
@Injectable()
export class WorkEvents {
  private readonly logger = new Logger(WorkEvents.name);
  private readonly seriesFiredListeners = new Set<(event: SeriesFiredEvent) => void>();
  private readonly taskAssignedListeners = new Set<(event: TaskAssignedEvent) => void>();
  private readonly taskUnblockedListeners = new Set<(event: TaskUnblockedEvent) => void>();

  constructor(
    @Inject(TurnEventBus) private readonly bus: TurnEventBus,
    @Optional() @Inject(PROCESS_POLICY) private readonly policy?: ProcessPolicy,
    @Optional() @Inject(RedisBusService) private readonly redis?: RedisBusService,
  ) {}

  get durable(): boolean {
    // Disconnecting Pub/Sub must never change which path owns a wake-up.
    return Boolean(this.policy?.redisUrl);
  }

  nudge(kind: WorkNudgeEvent['kind'], userId: string, taskId: string): void {
    const event: WorkNudgeEvent = { v: 1, kind, userId, taskId };
    trackWorkerTask(taskId, this.redis?.publish(WORK_NUDGE_CHANNEL, event));
  }

  onSeriesFired(listener: (event: SeriesFiredEvent) => void): () => void {
    this.seriesFiredListeners.add(listener);
    return () => this.seriesFiredListeners.delete(listener);
  }

  onTaskAssigned(listener: (event: TaskAssignedEvent) => void): () => void {
    this.taskAssignedListeners.add(listener);
    return () => this.taskAssignedListeners.delete(listener);
  }

  onTaskUnblocked(listener: (event: TaskUnblockedEvent) => void): () => void {
    this.taskUnblockedListeners.add(listener);
    return () => this.taskUnblockedListeners.delete(listener);
  }

  emitSeriesFired(event: SeriesFiredEvent): void {
    for (const listener of this.seriesFiredListeners) {
      try {
        listener(event);
      } catch (error) {
        this.logger.warn(
          `series.fired listener failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  emitTaskAssigned(event: TaskAssignedEvent): void {
    for (const listener of this.taskAssignedListeners) {
      try {
        listener(event);
      } catch (error) {
        this.logger.warn(
          `task.assigned listener failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  emitTaskUnblocked(event: TaskUnblockedEvent): void {
    for (const listener of this.taskUnblockedListeners) {
      try {
        listener(event);
      } catch (error) {
        this.logger.warn(
          `task.unblocked listener failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  task(userId: string, taskId: string, deleted = false): void {
    this.send(userId, 'task.changed', { taskId, ...(deleted && { deleted: true }) });
  }

  project(userId: string, projectId: string, deleted = false): void {
    this.send(userId, 'project.changed', { projectId, ...(deleted && { deleted: true }) });
  }

  goal(userId: string, goalId: string, deleted = false): void {
    this.send(userId, 'goal.changed', { goalId, ...(deleted && { deleted: true }) });
  }

  deliverable(userId: string, deliverableId: string, deleted = false): void {
    this.send(userId, 'deliverable.changed', { deliverableId, ...(deleted && { deleted: true }) });
  }

  private send(
    userId: string,
    type: 'task.changed' | 'project.changed' | 'goal.changed' | 'deliverable.changed',
    payload: Record<string, unknown>,
  ): void {
    try {
      this.bus.emitWorkChanged(userId, type, payload);
    } catch (error) {
      this.logger.warn(
        `${type} could not be announced: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
