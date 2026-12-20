import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

/**
 * The artifact sweep unlinks every file it is not told to keep, so what it is
 * told to keep is the part worth pinning: a key that goes missing from that set
 * is a recording whose pixels are gone while its rows still point at them.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * A target the script refuses before it opens a connection. This process and
 * every child use it, set before the import below, so a broken direct-run guard
 * fails these tests instead of cleaning the developer's own database.
 */
const REFUSED_URL = 'postgresql://u:p@db.example.com:5432/crewaid';
process.env.DATABASE_URL = REFUSED_URL;

const { referencedArtifactKeys, sweepDir } = await import('./db-clean.mjs');

function inTempDir(body) {
  const dir = mkdtempSync(join(tmpdir(), 'db-clean-'));
  try {
    body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function write(dir, key) {
  mkdirSync(dirname(join(dir, key)), { recursive: true });
  writeFileSync(join(dir, key), 'x');
}

/** Run node with a controlled environment, never inheriting a real one. */
function node(args) {
  try {
    const output = execFileSync(process.execPath, args, {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, DATABASE_URL: REFUSED_URL },
    });
    return { code: 0, output };
  } catch (error) {
    return { code: error.status ?? 1, output: `${error.stdout ?? ''}${error.stderr ?? ''}` };
  }
}

test('collects screenshot keys under their own column name', () => {
  const keys = referencedArtifactKeys(
    [
      { storageKey: 'att/1.bin' },
      { storageKey: null },
      { storageKey: undefined },
      { storageKey: '' },
    ],
    [{ screenshotKey: '2026-12-01/shot-1.png' }, { screenshotKey: null }, {}],
  );
  assert.deepEqual([...keys].sort(), ['2026-12-01/shot-1.png', 'att/1.bin']);
});

test('keeps a file that an attachment and a screenshot both reference', () => {
  inTempDir((dir) => {
    write(dir, '2026-12-01/shared.png');
    const keys = referencedArtifactKeys(
      [{ storageKey: '2026-12-01/shared.png' }],
      [{ screenshotKey: '2026-12-01/shared.png' }],
    );
    assert.equal(sweepDir(dir, keys), 0);
    assert.ok(existsSync(join(dir, '2026-12-01/shared.png')));
  });
});

test('sweeps only unreferenced files and prunes folders left empty', () => {
  inTempDir((dir) => {
    write(dir, '2026-12-01/shot-1.png');
    write(dir, '2026-12-01/orphan.png');
    write(dir, '2026-12-02/gone.png');
    assert.equal(sweepDir(dir, new Set(['2026-12-01/shot-1.png'])), 2);
    assert.ok(existsSync(join(dir, '2026-12-01/shot-1.png')));
    assert.ok(!existsSync(join(dir, '2026-12-01/orphan.png')));
    assert.ok(!existsSync(join(dir, '2026-12-02')));
  });
});

test('importing the script does not run it', () => {
  const { code, output } = node([
    '--input-type=module',
    '-e',
    "await import('./scripts/db-clean.mjs')",
  ]);
  assert.equal(output, '');
  assert.equal(code, 0);
});

test('importing the script does not fail when argv[1] is not a path', () => {
  const { code, output } = node([
    '--input-type=module',
    '-e',
    "await import('./scripts/db-clean.mjs')",
    'not-a-filesystem-path',
  ]);
  assert.equal(output, '');
  assert.equal(code, 0);
});

test('still runs when executed through a symlinked path', () => {
  // Node resolves the entry module's own URL through symlinks but leaves
  // argv[1] as typed, so comparing the two raw would turn `pnpm db:clean` into
  // a silent success that cleaned nothing.
  inTempDir((dir) => {
    symlinkSync(join(ROOT, 'scripts'), join(dir, 'scripts'));
    const { code, output } = node([join(dir, 'scripts', 'db-clean.mjs')]);
    assert.equal(code, 1);
    assert.match(output, /not a local host/);
  });
});
