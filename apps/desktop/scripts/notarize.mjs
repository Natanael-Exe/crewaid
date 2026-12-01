// electron-builder `afterSign` hook: notarize and staple each signed macOS app
// before electron-builder builds the DMG and the update zip from it, so the
// hashes in latest-mac.yml are those of the stapled bundle.
//
// This replaces electron-builder's own notarization (`mac.notarize` is false in
// electron-builder.yml). That one runs `notarytool submit --wait` with no
// timeout and prints nothing until Apple answers. A new team's first
// submissions sat "In Progress" for over 37 minutes, so every release job hit
// its time limit inside the Package step with no submission id to look up.
// Here the id is announced as soon as Apple has the upload, the wait is
// bounded, a rejection prints Apple's log, and stapling is retried.
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const NOTARY_VARS = /** @type {const} */ ([
  'APPLE_API_KEY',
  'APPLE_API_KEY_ID',
  'APPLE_API_ISSUER',
]);

// Two apps (arm64 and x64) wait one after the other in each macOS job, so this
// bound and the job's timeout-minutes in release-desktop.yml move together.
const WAIT_TIMEOUT = '30m';

// stapler fetches the ticket from Apple's CDN: the connection drops now and
// then (error 68), and a ticket can lag the Accepted verdict by a minute (65).
const STAPLE_ATTEMPTS = 6;
const STAPLE_RETRY_MS = 30_000;

/**
 * The App Store Connect key from the environment: undefined when none of it is
 * set (a pull request or local build), an error when only part of it is.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {{ key: string, keyId: string, issuer: string } | undefined}
 */
export function notaryCredentials(env) {
  const [key = '', keyId = '', issuer = ''] = NOTARY_VARS.map((name) => env[name] ?? '');
  if (key === '' && keyId === '' && issuer === '') return undefined;
  const missing = NOTARY_VARS.filter((name) => (env[name] ?? '') === '');
  if (missing.length > 0) {
    throw new Error(`Notarization needs ${NOTARY_VARS.join(', ')}; missing ${missing.join(', ')}`);
  }
  return { key, keyId, issuer };
}

/**
 * @typedef {{ code: number, stdout: string, stderr: string }} RunResult
 * @typedef {{
 *   run: (command: string, args: readonly string[]) => Promise<RunResult>,
 *   sleep: (ms: number) => Promise<void>,
 *   report: (level: 'info' | 'notice' | 'error', message: string) => void,
 * }} Io
 */

/**
 * Verify, submit, wait for and staple one signed app.
 *
 * @param {{ app: string, label: string, credentials: { key: string, keyId: string, issuer: string } }} target
 * @param {Io} [io]
 */
export async function notarizeApp({ app, label, credentials }, io = defaultIo) {
  const { run, sleep, report } = io;
  const name = `${path.basename(app)} (${label})`;
  const auth = [
    '--key',
    credentials.key,
    '--key-id',
    credentials.keyId,
    '--issuer',
    credentials.issuer,
  ];
  const fail = (message) => {
    report('error', message);
    return new Error(message);
  };

  // Apple accepts some signatures that Gatekeeper later refuses; check first.
  const verified = await run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app]);
  if (verified.code !== 0)
    throw fail(`${name} does not pass codesign --verify: ${lastLine(verified)}`);

  const dir = await mkdtemp(path.join(tmpdir(), 'crewaid-notarize-'));
  try {
    // The arch in the file name tells the two uploads apart in `notarytool history`.
    const zip = path.join(dir, `${path.basename(app, '.app')}-${label}.zip`);
    const zipped = await run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zip]);
    if (zipped.code !== 0) throw fail(`could not zip ${name}: ${lastLine(zipped)}`);

    const submitted = await run('xcrun', [
      'notarytool',
      'submit',
      zip,
      ...auth,
      '--no-wait',
      '--output-format',
      'json',
    ]);
    const id = submitted.code === 0 ? jsonField(submitted.stdout, 'id') : undefined;
    if (id === undefined) throw fail(`notarytool could not submit ${name}: ${lastLine(submitted)}`);
    report('notice', `${name} submitted to Apple as ${id}`);

    // `wait` exits non-zero on its timeout; `info` says where Apple actually is.
    const waited = await run('xcrun', [
      'notarytool',
      'wait',
      id,
      ...auth,
      '--timeout',
      WAIT_TIMEOUT,
    ]);
    if (waited.code !== 0) report('info', `notarytool wait ${id}: ${lastLine(waited)}`);
    const info = await run('xcrun', ['notarytool', 'info', id, ...auth, '--output-format', 'json']);
    const status = info.code === 0 ? jsonField(info.stdout, 'status') : undefined;

    if (status === undefined)
      throw fail(`could not read the notarization status of ${id} (${name}): ${lastLine(info)}`);
    if (status === 'In Progress') {
      throw fail(
        `Apple is still In Progress on ${name}, submission ${id}, after ${WAIT_TIMEOUT}. ` +
          `Check it with \`xcrun notarytool info ${id}\` and re-run the job once Apple is answering promptly again.`,
      );
    }
    if (status !== 'Accepted') {
      const log = await run('xcrun', ['notarytool', 'log', id, ...auth]);
      report(
        'info',
        log.code === 0 ? log.stdout : `could not fetch the notarization log: ${lastLine(log)}`,
      );
      throw fail(`Apple did not accept ${name}, submission ${id}: ${status}`);
    }
    report('info', `${name} notarized (${id})`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  for (let attempt = 1; ; attempt += 1) {
    const stapled = await run('xcrun', ['stapler', 'staple', app]);
    if (stapled.code === 0) break;
    if (attempt === STAPLE_ATTEMPTS)
      throw fail(
        `could not staple ${name} after ${STAPLE_ATTEMPTS} attempts: ${lastLine(stapled)}`,
      );
    report(
      'info',
      `stapling ${name} failed (attempt ${attempt} of ${STAPLE_ATTEMPTS}): ${lastLine(stapled)}`,
    );
    await sleep(STAPLE_RETRY_MS);
  }
  report('info', `${name} stapled`);
}

/**
 * @param {{ electronPlatformName: string, appOutDir: string, packager: { appInfo: { productFilename: string } } }} context
 */
export default async function afterSign(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const credentials = notaryCredentials(process.env);
  if (credentials === undefined) {
    defaultIo.report('info', 'skipped notarization: no App Store Connect key in the environment');
    return;
  }
  await notarizeApp({
    app: path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`),
    // `mac-arm64` or `mac` (x64), electron-builder's output directory per arch.
    label: path.basename(context.appOutDir),
    credentials,
  });
}

/** @type {Io} */
const defaultIo = {
  run: (command, args) =>
    new Promise((resolve) => {
      execFile(command, args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
        resolve({ code, stdout, stderr: stderr || (error?.message ?? '') });
      });
    }),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  // Annotations show on the run's summary page without signing in to GitHub;
  // the step log does not. Workflow commands are single-line.
  report: (level, message) => {
    if (level !== 'info' && process.env.GITHUB_ACTIONS === 'true') {
      console.log(`::${level} title=Notarization::${message.replaceAll('\n', ' ')}`);
    } else {
      console.log(`  • ${message}`);
    }
  },
};

/** @param {RunResult} result */
function lastLine(result) {
  const text = `${result.stderr}\n${result.stdout}`.trim();
  return text.split('\n').at(-1) || `exit code ${result.code}`;
}

/**
 * @param {string} text
 * @param {string} field
 */
function jsonField(text, field) {
  try {
    const value = JSON.parse(text)[field];
    return typeof value === 'string' && value !== '' ? value : undefined;
  } catch {
    return undefined;
  }
}
