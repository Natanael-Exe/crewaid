import { BotWorkTriggersSchema } from '@crewaid/shared';

export type WorkTrigger = 'onAssigned' | 'onUnblocked';

export function triggerEnabled(settings: unknown, trigger: string): trigger is WorkTrigger {
  const parsed = BotWorkTriggersSchema.safeParse(settings ?? {});
  return (
    (trigger === 'onAssigned' || trigger === 'onUnblocked') &&
    parsed.success &&
    parsed.data[trigger] === true
  );
}

export function triggerBrief(
  trigger: WorkTrigger,
  taskId: string,
  title: string,
  note?: string | null,
): string {
  if (trigger === 'onAssigned') {
    return `[System Event] Task assigned to you: "${title}" (taskId: ${taskId}). Call task_read to inspect the brief and decide next steps.`;
  }
  const noteLine = note?.trim() ? `\nUser note: ${note.trim()}` : '';
  return `[System Event] Blocked task updated: "${title}" (taskId: ${taskId}).${noteLine}\nCall task_read to inspect and continue.`;
}
