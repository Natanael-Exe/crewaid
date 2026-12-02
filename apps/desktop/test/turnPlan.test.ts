import { describe, expect, it } from 'vitest';
import { parseTurnPlan, TURN_PLAN_EVENT } from '../src/renderer/chat/turnPlan';

describe('parseTurnPlan', () => {
  it('parses valid crewaid.turn.plan custom event payloads', () => {
    expect(
      parseTurnPlan(TURN_PLAN_EVENT, {
        steps: [
          { title: '  Check schema  ', status: 'completed' },
          { title: 'Run tests', status: 'in_progress' },
        ],
      }),
    ).toEqual([
      { title: 'Check schema', status: 'completed' },
      { title: 'Run tests', status: 'in_progress' },
    ]);
  });

  it('ignores unrelated events or malformed payloads', () => {
    expect(
      parseTurnPlan('other.event', { steps: [{ title: 'A', status: 'pending' }] }),
    ).toBeUndefined();
    expect(parseTurnPlan(TURN_PLAN_EVENT, { steps: [] })).toBeUndefined();
    expect(
      parseTurnPlan(TURN_PLAN_EVENT, { steps: [{ title: 'A', status: 'invalid' }] }),
    ).toBeUndefined();
  });
});
