import type { Message } from '@ag-ui/core';
import { RUN_TRIGGER_EVENT, RunTriggerEventValueSchema } from '@crewaid/shared';
import { crewaidMetadataIn } from './messageMetadata';

export type RunTriggerEvent = {
  readonly triggerMessageId: string;
  readonly initiativeId?: string;
};

/** The trigger (and optional proactive initiative) named by a `crewaid.run.trigger` CUSTOM event. */
export function parseRunTriggerEvent(eventName: unknown, value: unknown): RunTriggerEvent | undefined {
  if (eventName !== RUN_TRIGGER_EVENT) return undefined;
  const parsed = RunTriggerEventValueSchema.safeParse(value);
  if (!parsed.success) return undefined;
  return {
    triggerMessageId: parsed.data.triggerMessageId,
    ...(parsed.data.initiativeId === undefined ? {} : { initiativeId: parsed.data.initiativeId }),
  };
}

/** The trigger a `crewaid.run.trigger` CUSTOM event names, or undefined for any other event. */
export function parseRunTrigger(eventName: unknown, value: unknown): string | undefined {
  return parseRunTriggerEvent(eventName, value)?.triggerMessageId;
}

/**
 * Gives each streamed bot step the trigger, run, and proactive initiative that streamed it.
 *
 * A run's steps arrive with no metadata, while the same steps read back from
 * history carry `triggerId` and `initiativeId`. Without them a live transcript
 * cannot separate a wakeup's run from the request before it or render inline
 * proactive controls immediately. A step that already carries a field keeps it.
 */
export function stampRunTriggers(
  messages: Message[],
  triggers: ReadonlyMap<string, string>,
  runs: ReadonlyMap<string, string> = new Map(),
  initiatives: ReadonlyMap<string, string> = new Map(),
): Message[] {
  if (triggers.size === 0 && runs.size === 0 && initiatives.size === 0) return messages;
  let stamped: Message[] | undefined;
  messages.forEach((message, index) => {
    if (message.role !== 'assistant') return;
    const crewaid = crewaidMetadataIn(message);
    const knownTrigger = crewaid.triggerId !== undefined && crewaid.triggerId !== null;
    const triggerId = knownTrigger ? undefined : triggers.get(message.id);
    // D-259: the run a step came from decides what it shows once that run ends.
    const runId = crewaid.runId !== null ? undefined : runs.get(message.id);
    const initiativeId =
      crewaid.initiativeId !== null ? undefined : initiatives.get(message.id);
    if (triggerId === undefined && runId === undefined && initiativeId === undefined) return;
    const metadata: unknown = message.metadata;
    const fields =
      typeof metadata === 'object' && metadata !== null
        ? (metadata as Record<string, unknown>)
        : {};
    stamped ??= [...messages];
    stamped[index] = {
      ...message,
      metadata: {
        ...fields,
        crewaid: {
          ...crewaid,
          ...(triggerId === undefined ? {} : { triggerId }),
          ...(runId === undefined ? {} : { runId }),
          ...(initiativeId === undefined ? {} : { initiativeId }),
        },
      },
    };
  });
  return stamped ?? messages;
}
