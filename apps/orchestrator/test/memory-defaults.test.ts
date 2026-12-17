import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MEMORY_BUDGET_CHARS,
  readMemoryBudgetChars,
} from '../src/agent/agent-loop.config.js';

describe('memory budget', () => {
  it('defaults to 16,000 characters', () => {
    expect(DEFAULT_MEMORY_BUDGET_CHARS).toBe(16_000);
    expect(readMemoryBudgetChars(undefined)).toBe(16_000);
  });

  it('respects an explicit budget, including zero to disable memory injection', () => {
    expect(readMemoryBudgetChars('2600')).toBe(2_600);
    expect(readMemoryBudgetChars('0')).toBe(0);
  });
});
