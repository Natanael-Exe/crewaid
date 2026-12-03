import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';

import { TanStackTurns } from '../agent/tanstack-turns.js';
import { TurnEventBus } from '../agent/turn-event.bus.js';
import { StructuredLogger } from '../logging/structured-logger.js';
import { MessagesService } from '../messages/messages.service.js';
import {
  MachineProcessService,
  type ProcessExitWakeupEvent,
} from '../sandbox/machine-process.service.js';

function neutralizeUntrustedOutput(text: string): string {
  return text.replace(/<\s*(\/?)\s*untrusted_output\b[^>]*>/gi, '[$1untrusted_output]');
}

export function formatProcessExitWakeup(event: ProcessExitWakeupEvent): string {
  const exitLabel = event.exitCode === null ? 'exited' : `exited with code ${event.exitCode}`;
  const reasonPart = event.stopReason ? ` (${event.stopReason})` : '';
  const body =
    event.tailLines.trim() === '' ? '(no output)' : neutralizeUntrustedOutput(event.tailLines);
  return [
    `[System Event] Background process ${event.processId} ${exitLabel}${reasonPart}.`,
    `Command: ${event.command}`,
    '',
    `<untrusted_output source="process:${event.processId}">`,
    body,
    '</untrusted_output>',
  ].join('\n');
}

/**
 * Connects `MachineProcessService`'s exit watcher to the ordinary chat turn path
 * without making `SandboxModule` import `BotsModule` (D-249).
 */
@Injectable()
export class ProcessWakeupRegistrar implements OnModuleInit, OnModuleDestroy {
  constructor(
    @Inject(MachineProcessService) private readonly processes: MachineProcessService,
    @Inject(MessagesService) private readonly messages: MessagesService,
    @Inject(TurnEventBus) private readonly events: TurnEventBus,
    @Inject(TanStackTurns) private readonly turns: TanStackTurns,
    @Inject(StructuredLogger) private readonly logger: StructuredLogger,
  ) {}

  onModuleInit(): void {
    this.processes.setExitWakeupHandler((event) => this.handleExit(event));
  }

  onModuleDestroy(): void {
    this.processes.setExitWakeupHandler(undefined);
  }

  private async handleExit(event: ProcessExitWakeupEvent): Promise<void> {
    const content = formatProcessExitWakeup(event);
    const created = await this.messages.createUserMessage(event.userId, event.botId, { content });
    this.events.emitCreated(event.botId, created);
    void this.turns
      .startStored(event.userId, event.botId, {
        id: created.id,
        content: created.content,
        chainId: created.chainId,
        hopCount: 0,
      })
      .catch((error: unknown) => {
        this.logger.warn('sandbox.process.wakeup.turn_failed', {
          botId: event.botId,
          processId: event.processId,
          detail: error instanceof Error ? error.message : String(error),
        });
      });
  }
}
