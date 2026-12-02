/** AG-UI custom event name emitted when a bot publishes or updates its live turn plan. */
export const TURN_PLAN_EVENT = 'crewaid.turn.plan' as const;

export type TurnPlanStepStatus = 'pending' | 'in_progress' | 'completed' | 'blocked';

export type TurnPlanStep = {
  readonly title: string;
  readonly status: TurnPlanStepStatus;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStepStatus(value: unknown): value is TurnPlanStepStatus {
  return (
    value === 'pending' || value === 'in_progress' || value === 'completed' || value === 'blocked'
  );
}

/** Parse a `crewaid.turn.plan` AG-UI CUSTOM event payload defensively. */
export function parseTurnPlan(
  eventName: unknown,
  value: unknown,
): readonly TurnPlanStep[] | undefined {
  if (eventName !== TURN_PLAN_EVENT || !isRecord(value)) return undefined;
  const rawSteps = value['steps'];
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return undefined;
  const steps: TurnPlanStep[] = [];
  for (const item of rawSteps.slice(0, 12)) {
    if (!isRecord(item)) return undefined;
    const title = item['title'];
    const status = item['status'];
    if (typeof title !== 'string' || title.trim() === '' || !isStepStatus(status)) {
      return undefined;
    }
    steps.push({ title: title.trim(), status });
  }
  return steps.length > 0 ? steps : undefined;
}
