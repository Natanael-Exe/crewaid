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
 * Gives each streamed bot step the trigger of the run that streamed it.
 *
 * A run's steps arrive with no metadata, while the same steps read back from
 * history carry `triggerId`. Without it a live transcript cannot tell a
 * wakeup's run from more of the request before it, and folds that request's
 * reply away. A step that already names its trigger keeps it.
 */
export function stampRunTriggers(
  messages: Message[],
  triggers: ReadonlyMap<string, string>,
): Message[] {
  if (triggers.size === 0) return messages;
  let stamped: Message[] | undefined;
  messages.forEach((message, index) => {
    const triggerId = triggers.get(message.id);
    if (triggerId === undefined || message.role !== 'assistant') return;
    const crewaid = crewaidMetadataIn(message);
    if (crewaid.triggerId !== undefined && crewaid.triggerId !== null) return;
    const metadata: unknown = message.metadata;
    const fields =
      typeof metadata === 'object' && metadata !== null
        ? (metadata as Record<string, unknown>)
        : {};
    stamped ??= [...messages];
    stamped[index] = { ...message, metadata: { ...fields, crewaid: { ...crewaid, triggerId } } };
  });
  return stamped ?? messages;
}
