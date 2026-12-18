import type { AgentLoopState } from '@tanstack/ai';
import { expect, it } from 'vitest';
import { runLoopStrategy } from '../src/agent/execution/loop-strategy.js';

const state = (iterationCount: number, lastTurnToolCallCount: number): AgentLoopState => ({
  iterationCount,
  lastTurnToolCallCount,
  toolCallCount: lastTurnToolCallCount,
  finishReason: null,
  messages: [],
});

it('allows tool calls and leaves room for the closing step', () => {
  expect(runLoopStrategy(25)(state(0, 1))).toBe(true);
  expect(runLoopStrategy(25)(state(26, 1))).toBe(true);
});

it('stops when the model stops calling tools', () => {
  expect(runLoopStrategy(25)(state(3, 0))).toBe(false);
});

it('stops two steps past the configured ceiling even with pending tools', () => {
  expect(runLoopStrategy(25)(state(27, 1))).toBe(false);
  expect(runLoopStrategy(1)(state(3, 1))).toBe(false);
});
