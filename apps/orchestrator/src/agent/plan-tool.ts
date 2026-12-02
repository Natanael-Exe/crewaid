import { NativeToolInputs } from '@crewaid/shared';
import { tool } from './tool-contract.js';
import { CONTAINED_BUILTIN, type RegisteredTool, type ToolContext } from './tool-registry.js';

/** AG-UI custom event name emitted when a bot updates its live turn checklist. */
export const TURN_PLAN_EVENT = 'crewaid.turn.plan' as const;

export type TurnPlanStepStatus = 'pending' | 'in_progress' | 'completed' | 'blocked';

export type TurnPlanStep = {
  readonly title: string;
  readonly status: TurnPlanStepStatus;
};

const STATUS_MARKER: Readonly<Record<TurnPlanStepStatus, string>> = {
  completed: '[x]',
  in_progress: '[>]',
  pending: '[ ]',
  blocked: '[!]',
};

/**
 * Formats the active turn checklist for the ephemeral `promptCacheTail`.
 * Placed after the rolling cache breakpoint so updating steps never invalidates
 * the cached system prefix or message history.
 */
export function formatPlanForTail(steps: readonly TurnPlanStep[]): string {
  const lines = steps.map((step) => `- ${STATUS_MARKER[step.status]} ${step.title}`);
  return `[Active plan]\n${lines.join('\n')}`;
}

export function planTools(): RegisteredTool[] {
  return [
    {
      name: 'update_plan',
      behavior: CONTAINED_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description:
            'Publish or update a concise live step checklist (1–12 steps) for multi-step work. ' +
            'Visible to the user in chat while you work and kept in focus across steps.',
          inputSchema: NativeToolInputs.update_plan,
          execute: ({ steps }: { steps: TurnPlanStep[] }, options) => {
            const normalized: TurnPlanStep[] = steps.map((step) => ({
              title: step.title.trim(),
              status: step.status,
            }));
            context.updatePlan?.(normalized);
            options.emit?.(TURN_PLAN_EVENT, {
              steps: normalized.map((step) => ({ title: step.title, status: step.status })),
            });
            const done = normalized.filter((step) => step.status === 'completed').length;
            return `Plan updated (${String(done)}/${String(normalized.length)} completed).`;
          },
        }),
    },
  ];
}
