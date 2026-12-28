import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform);
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('starting a coding harness', () => {
  it('runs the .cmd launcher npm installs on Windows, which only a command shell can', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crewaid-harness-'));
    try {
      const launcher = path.join(dir, 'claude-agent-acp.CMD');
      writeFileSync(launcher, '');
      chmodSync(launcher, 0o755);
      Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' });
      const started = vi
        .spyOn(childProcess, 'spawn')
        .mockReturnValue(new EventEmitter() as childProcess.ChildProcess);
      const { spawnHarness } = await import('./harness-process.js');

      spawnHarness('claude-agent-acp', ['--flag', 'two words'], {
        cwd: dir,
        env: { PATH: dir, PATHEXT: '.EXE;.CMD' },
      });

      const [command, args, options] = started.mock.calls[0]!;
      expect(command).toMatch(/cmd\.exe$/i);
      expect(args.slice(0, -1)).toContain('/c');
      expect(args.at(-1)).toContain('claude-agent-acp.CMD');
      expect(args.at(-1)).toMatch(/two.+words/);
      expect(options).toMatchObject({ cwd: dir, windowsVerbatimArguments: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
