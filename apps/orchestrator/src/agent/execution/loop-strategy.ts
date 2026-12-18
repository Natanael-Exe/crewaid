import { combineStrategies, maxIterations, type AgentLoopStrategy } from '@tanstack/ai';

export function runLoopStrategy(maxSteps: number): AgentLoopStrategy {
  return combineStrategies([
    maxIterations(maxSteps + 2),
    ({ lastTurnToolCallCount }) => lastTurnToolCallCount > 0,
  ]);
}
