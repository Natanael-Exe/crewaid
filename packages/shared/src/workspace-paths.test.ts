import { describe, expect, it } from 'vitest';
import { extractWorkspacePaths } from './workspace-paths.js';

describe('extractWorkspacePaths', () => {
  it('extracts wrapped and punctuated paths in unique appearance order', () => {
    expect(
      extractWorkspacePaths(
        'Saved `/home/bot/shared/demo-storyboards.md`. See (/home/bot/shared/press-list.md,) and ' +
          '"/home/bot/shared/demo-storyboards.md" or /home/bot/agents/bot123/report.pdf!',
      ),
    ).toEqual([
      '/home/bot/shared/demo-storyboards.md',
      '/home/bot/shared/press-list.md',
      '/home/bot/agents/bot123/report.pdf',
    ]);
  });

  it('ignores workspace roots and external paths', () => {
    expect(
      extractWorkspacePaths(
        '/home/bot, /home/bot/shared/, /home/bot/agents/abc, /home/bot/groups/grp1, /tmp/scratch.txt',
      ),
    ).toEqual([]);
  });
});
