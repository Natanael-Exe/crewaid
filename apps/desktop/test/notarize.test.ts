import { afterEach, describe, expect, it, vi } from 'vitest';

import afterSign, { notarizeApp, notaryCredentials } from '../scripts/notarize.mjs';

type Run = (command: string, args: readonly string[]) => Promise<RunResult>;
type RunResult = { code: number; stdout: string; stderr: string };

const credentials = {
  key: '/tmp/key-fixture.p8',
  keyId: 'key-id-fixture',
  issuer: 'issuer-fixture',
};
const app = '/release/mac-arm64/Crewaid.app';
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
const failed = (stderr: string): RunResult => ({ code: 1, stdout: '', stderr });

/**
 * A fake `run` that answers each tool by name. `staple` lists the stapler's
 * answers in order, so a test can make the first attempts fail.
 */
function fakeTools(options: {
  codesign?: RunResult;
  status?: string;
  wait?: RunResult;
  staple?: RunResult[];
}): { run: ReturnType<typeof vi.fn<Run>>; calls: () => string[] } {
  const staple = [...(options.staple ?? [ok()])];
  const run = vi.fn<Run>(async (command, args) => {
    const [tool, verb] = command === 'xcrun' ? [args[0], args[1]] : [command, undefined];
    switch (tool) {
      case 'codesign':
        return options.codesign ?? ok();
      case 'ditto':
        return ok();
      case 'notarytool':
        if (verb === 'submit')
          return ok(
            JSON.stringify({ id: 'submission-fixture', message: 'Successfully uploaded file' }),
          );
        if (verb === 'wait') return options.wait ?? ok();
        if (verb === 'info')
          return ok(
            JSON.stringify({ id: 'submission-fixture', status: options.status ?? 'Accepted' }),
          );
        if (verb === 'log') return ok('{"issues":[{"message":"The binary is not signed."}]}');
        break;
      case 'stapler':
        return staple.shift() ?? ok();
    }
    throw new Error(`unexpected command ${command} ${args.join(' ')}`);
  });
  const calls = () =>
    run.mock.calls.map(([command, args]) => [command, ...args].slice(0, 3).join(' '));
  return { run, calls };
}

function io(run: Run) {
  return { run, sleep: vi.fn(async () => {}), report: vi.fn() };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('notaryCredentials', () => {
  it('is undefined when no App Store Connect key is configured', () => {
    expect(notaryCredentials({})).toBeUndefined();
    expect(
      notaryCredentials({ APPLE_API_KEY: '', APPLE_API_KEY_ID: '', APPLE_API_ISSUER: '' }),
    ).toBeUndefined();
  });

  it('refuses a partial key rather than silently shipping an unnotarized build', () => {
    expect(() =>
      notaryCredentials({ APPLE_API_KEY: '/tmp/key.p8', APPLE_API_KEY_ID: 'id' }),
    ).toThrow(/APPLE_API_ISSUER/);
  });

  it('returns all three values when they are set', () => {
    expect(
      notaryCredentials({
        APPLE_API_KEY: '/tmp/key.p8',
        APPLE_API_KEY_ID: 'id',
        APPLE_API_ISSUER: 'issuer',
      }),
    ).toEqual({ key: '/tmp/key.p8', keyId: 'id', issuer: 'issuer' });
  });
});

describe('notarizeApp', () => {
  it('submits without blocking, waits with a bound, then staples', async () => {
    const tools = fakeTools({});
    const deps = io(tools.run);

    await notarizeApp({ app, label: 'mac-arm64', credentials }, deps);

    expect(tools.calls()).toEqual([
      'codesign --verify --deep',
      'ditto -c -k',
      'xcrun notarytool submit',
      'xcrun notarytool wait',
      'xcrun notarytool info',
      'xcrun stapler staple',
    ]);
    const submit = tools.run.mock.calls.find(([, args]) => args[1] === 'submit')?.[1] ?? [];
    expect(submit).toContain('--no-wait');
    expect(submit).not.toContain('--wait');
    expect(submit).toEqual(
      expect.arrayContaining(['--key', credentials.key, '--key-id', credentials.keyId]),
    );
    expect(submit.some((arg) => arg.endsWith('Crewaid-mac-arm64.zip'))).toBe(true);
    const wait = tools.run.mock.calls.find(([, args]) => args[1] === 'wait')?.[1] ?? [];
    expect(wait).toEqual(expect.arrayContaining(['submission-fixture', '--timeout']));
    // The id is announced before the wait, so a cancelled job still names it.
    expect(deps.report).toHaveBeenCalledWith(
      'notice',
      expect.stringContaining('submission-fixture'),
    );
  });

  it('never uploads an app whose signature does not verify', async () => {
    const tools = fakeTools({ codesign: failed('a sealed resource is missing or invalid') });

    await expect(
      notarizeApp({ app, label: 'mac-arm64', credentials }, io(tools.run)),
    ).rejects.toThrow(/sealed resource is missing/);
    expect(tools.calls()).toEqual(['codesign --verify --deep']);
  });

  it("prints Apple's log and fails when the submission is rejected", async () => {
    const tools = fakeTools({ status: 'Invalid' });
    const deps = io(tools.run);

    await expect(notarizeApp({ app, label: 'mac-arm64', credentials }, deps)).rejects.toThrow(
      /submission-fixture.*Invalid/,
    );
    expect(tools.calls()).toContain('xcrun notarytool log');
    expect(tools.calls()).not.toContain('xcrun stapler staple');
    expect(deps.report).toHaveBeenCalledWith(
      'info',
      expect.stringContaining('The binary is not signed.'),
    );
  });

  it('fails with the submission id when Apple is still working after the wait', async () => {
    const tools = fakeTools({ status: 'In Progress', wait: failed('Timeout of 30m reached') });

    await expect(
      notarizeApp({ app, label: 'mac-arm64', credentials }, io(tools.run)),
    ).rejects.toThrow(/still In Progress.*submission-fixture/);
    expect(tools.calls()).not.toContain('xcrun stapler staple');
  });

  it('retries the staple while the ticket propagates', async () => {
    const tools = fakeTools({
      staple: [
        failed('Error 65'),
        failed('Error 68'),
        ok('The staple and validate action worked!'),
      ],
    });
    const deps = io(tools.run);

    await notarizeApp({ app, label: 'mac-arm64', credentials }, deps);

    expect(tools.calls().filter((call) => call === 'xcrun stapler staple')).toHaveLength(3);
    expect(deps.sleep).toHaveBeenCalledTimes(2);
  });

  it('gives up after six staple attempts', async () => {
    const tools = fakeTools({ staple: Array.from({ length: 6 }, () => failed('Error 68')) });
    const deps = io(tools.run);

    await expect(notarizeApp({ app, label: 'mac-arm64', credentials }, deps)).rejects.toThrow(
      /6 attempts/,
    );
    expect(deps.sleep).toHaveBeenCalledTimes(5);
  });
});

describe('afterSign hook', () => {
  const context = (electronPlatformName: string) => ({
    electronPlatformName,
    appOutDir: '/release/mac-arm64',
    packager: { appInfo: { productFilename: 'Crewaid' } },
  });

  it('ignores Windows and Linux builds', async () => {
    vi.stubEnv('APPLE_API_KEY', '/tmp/key.p8');
    await expect(afterSign(context('win32'))).resolves.toBeUndefined();
  });

  it('skips macOS builds that have no App Store Connect key', async () => {
    vi.stubEnv('APPLE_API_KEY', '');
    vi.stubEnv('APPLE_API_KEY_ID', '');
    vi.stubEnv('APPLE_API_ISSUER', '');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(afterSign(context('darwin'))).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('skipped notarization'));
  });
});
