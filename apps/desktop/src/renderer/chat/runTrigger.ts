import type { Message } from '@ag-ui/core';
import { RUN_TRIGGER_EVENT, RunTriggerEventValueSchema } from '@crewaid/shared';
import { crewaidMetadataIn } from './messageMetadata';

/** The trigger a `crewaid.run.trigger` CUSTOM event names, or undefined for any other event. */
export function parseRunTrigger(eventName: unknown, value: unknown): string | undefined {
  if (eventName !== RUN_TRIGGER_EVENT) return undefined;
  const parsed = RunTriggerEventValueSchema.safeParse(value);
  return parsed.success ? parsed.data.triggerMessageId : undefined;
}

/**
 * Gives each streamed bot step the trigger, and the run, that streamed it.
 *
 * A run's steps arrive with no metadata, while the same steps read back from
 * history carry `triggerId`. Without it a live transcript cannot tell a
 * wakeup's run from more of the request before it, and folds that request's
 * reply away. A step that already names its trigger keeps it.
 */
export function stampRunTriggers(
  messages: Message[],
  triggers: ReadonlyMap<string, string>,
  runs: ReadonlyMap<string, string> = new Map(),
): Message[] {
  if (triggers.size === 0 && runs.size === 0) return messages;
  let stamped: Message[] | undefined;
  messages.forEach((message, index) => {
    if (message.role !== 'assistant') return;
    const crewaid = crewaidMetadataIn(message);
    const knownTrigger = crewaid.triggerId !== undefined && crewaid.triggerId !== null;
    const triggerId = knownTrigger ? undefined : triggers.get(message.id);
    // D-259: the run a step came from decides what it shows once that run ends.
    const runId = crewaid.runId !== null ? undefined : runs.get(message.id);
    if (triggerId === undefined && runId === undefined) return;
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
        },
      },
    };
  });
  return stamped ?? messages;
}
