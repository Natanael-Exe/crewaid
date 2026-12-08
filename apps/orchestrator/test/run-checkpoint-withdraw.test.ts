import { describe, expect, it } from 'vitest';
import type { ModelMessage } from '@tanstack/ai';
import { CrashCheckpointTracker } from '../src/agent/execution/run-checkpoint.js';
import type { TanStackExecutionPersistence } from '../src/agent/execution/run-execution-state.js';

function capturingPersistence(saved: ModelMessage[][]): TanStackExecutionPersistence {
  return {
    assertLive: async () => {},
    persistence: {
      stores: {
        messages: {
          saveThread: async (_threadId: string, messages: ModelMessage[]) => {
            saved.push(messages);
          },
        },
      },
    },
  } as unknown as TanStackExecutionPersistence;
}

describe('CrashCheckpointTracker', () => {
  it('keeps only what the live view kept after streamed text is taken back', async () => {
    const saved: ModelMessage[][] = [];
    const persistence = capturingPersistence(saved);
    const tracker = new CrashCheckpointTracker();
    tracker.onTextStart('m1');
    await tracker.onTextDelta('m1', 'Let me plan this first.', persistence, 't1');
    tracker.onTextWithdraw('m1', 'Let me plan this first.'.length);
    await tracker.onTextDelta('m1', 'Hello.', persistence, 't1');
    await tracker.flushForClose(persistence, 't1');
    expect(saved.at(-1)?.map((message) => message.content)).toEqual(['Hello.']);
  });

  it('ignores a withdrawal for a message it is not tracking', async () => {
    const saved: ModelMessage[][] = [];
    const persistence = capturingPersistence(saved);
    const tracker = new CrashCheckpointTracker();
    tracker.onTextStart('m1');
    await tracker.onTextDelta('m1', 'Kept.', persistence, 't1');
    tracker.onTextWithdraw('other', 3);
    await tracker.flushForClose(persistence, 't1');
    expect(saved.at(-1)?.map((message) => message.content)).toEqual(['Kept.']);
  });
});
