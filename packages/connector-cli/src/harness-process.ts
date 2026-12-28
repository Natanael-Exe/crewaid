import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import spawn from 'cross-spawn';

/**
 * Starts a coding harness with its three streams piped to this process.
 *
 * npm installs a command on Windows as a `.cmd` file, which Node neither finds
 * by its plain name nor runs without a command shell. `cross-spawn` finds it and
 * quotes the arguments for that shell; elsewhere it is Node's own `spawn`.
 */
export function spawnHarness(
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
): ChildProcessWithoutNullStreams {
  // Its types do not follow `stdio`: with `pipe`, all three streams exist.
  return spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: 'pipe',
  }) as ChildProcessWithoutNullStreams;
}
