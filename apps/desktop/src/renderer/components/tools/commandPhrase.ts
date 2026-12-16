import { t } from '../../i18n/i18n';

/**
 * What a shell command is FOR, as a sentence the bot says to the person
 * approving it.
 *
 * The person answering an approval is a teammate's manager, not necessarily
 * someone who reads shell. `cd /home/bot/agents/… && python3 -m http.server`
 * tells them nothing they can decide on; "It starts a small web server so I
 * can preview the pages I'm building" does. The command itself stays on the
 * card, under Technical details, for anyone who wants to check it.
 *
 * Only shapes recognised exactly get a sentence. Anything else answers
 * `undefined` and the card says the step is technical rather than guessing —
 * a confident wrong sentence on an approval is worse than an honest shrug.
 */

type Kind =
  | 'delete'
  | 'publish'
  | 'install'
  | 'webServer'
  | 'devServer'
  | 'test'
  | 'build'
  | 'clone'
  | 'commit'
  | 'update'
  | 'send'
  | 'download'
  | 'script'
  | 'remote'
  | 'containers'
  | 'media'
  | 'archive'
  | 'move'
  | 'copy'
  | 'edit'
  | 'permissions'
  | 'stop'
  | 'writeFile'
  | 'folder'
  | 'git'
  | 'read';

/** Most consequential first: what the approver most needs to hear leads. */
const PRIORITY: readonly Kind[] = [
  'delete',
  'publish',
  'install',
  'webServer',
  'devServer',
  'test',
  'build',
  'clone',
  'commit',
  'update',
  'send',
  'download',
  'script',
  'remote',
  'containers',
  'media',
  'archive',
  'move',
  'copy',
  'edit',
  'permissions',
  'stop',
  'writeFile',
  'folder',
  'git',
  'read',
];

/** Words in front of the program that change how it runs, not what it does. */
const PREFIXES = new Set(['sudo', 'nohup', 'exec', 'time', 'env', 'command', 'nice', 'timeout']);
/** Steps that only set up the real one. */
const SETUP = new Set([
  'cd',
  'export',
  'source',
  '.',
  'set',
  'true',
  'sleep',
  'unset',
  'pushd',
  'popd',
]);
const READERS = new Set([
  'ls',
  'cat',
  'head',
  'tail',
  'grep',
  'rg',
  'find',
  'wc',
  'less',
  'tree',
  'du',
  'df',
  'stat',
  'file',
  'pwd',
  'echo',
  'printf',
  'which',
  'jq',
]);
const INSTALLERS = new Set(['pip', 'pip3', 'apt', 'apt-get', 'brew', 'gem', 'poetry']);
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const WEB_SERVERS = new Set(['serve', 'http-server', 'live-server']);
const INTERPRETERS = new Set([
  'python',
  'python3',
  'node',
  'ruby',
  'bash',
  'sh',
  'zsh',
  'deno',
  'tsx',
  'perl',
]);
const TEST_RUNNERS = new Set(['pytest', 'jest', 'vitest', 'mocha', 'playwright']);

function basename(path: string): string {
  const parts = path.split('/').filter((segment) => segment !== '');
  return parts[parts.length - 1] ?? path;
}

/** Whitespace words of one step, quotes stripped, setup prefixes dropped. */
function wordsOf(step: string): string[] {
  const words = step
    .trim()
    .split(/\s+/)
    .map((word) => word.replace(/^['"]|['"]$/g, ''))
    .filter((word) => word !== '');
  while (words.length > 0) {
    const first = words[0] ?? '';
    if (PREFIXES.has(first) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) {
      words.shift();
      continue;
    }
    break;
  }
  return words;
}

function scriptName(words: readonly string[]): string | undefined {
  return words.slice(1).find((word) => !word.startsWith('-') && /\.[A-Za-z0-9]+$/.test(word));
}

/** What one npm-style script name usually means. */
function packageScript(name: string | undefined): Kind | undefined {
  if (name === undefined) return undefined;
  if (/^(dev|start|serve|preview)(:|$)/.test(name)) return 'devServer';
  if (/^test(:|$)/.test(name)) return 'test';
  if (/^build(:|$)/.test(name)) return 'build';
  if (/^(install|i|add|ci)$/.test(name)) return 'install';
  return undefined;
}

function classify(step: string): { kind: Kind; name?: string } | undefined {
  const words = wordsOf(step);
  const program = basename(words[0] ?? '');
  const sub = words[1];
  if (program === '' || SETUP.has(program)) return undefined;
  // A redirect writes whatever the program was going to print.
  const writes = /(^|[^>&0-9])>>?\s*[^&\s]/.test(step);

  if (program === 'rm' || program === 'rmdir' || program === 'unlink') return { kind: 'delete' };
  if (program === 'git') {
    if (sub === 'push') return { kind: 'publish' };
    if (sub === 'clone') return { kind: 'clone' };
    if (sub === 'commit') return { kind: 'commit' };
    if (sub === 'pull' || sub === 'fetch') return { kind: 'update' };
    return { kind: 'git' };
  }
  if (INSTALLERS.has(program)) {
    return sub === 'install' || sub === 'add' ? { kind: 'install' } : undefined;
  }
  if (program === 'uv' && words.includes('install')) return { kind: 'install' };
  if (PACKAGE_MANAGERS.has(program)) {
    if (sub === undefined || sub === 'install' || sub === 'i' || sub === 'ci' || sub === 'add') {
      return { kind: 'install' };
    }
    const script = sub === 'run' ? words[2] : sub;
    const kind = packageScript(script);
    if (kind !== undefined) return { kind };
    if (sub === 'run' && script !== undefined) return { kind: 'script', name: script };
    return undefined;
  }
  if (program === 'npx' || program === 'pnpx' || program === 'bunx') {
    const tool = words.slice(1).find((word) => !word.startsWith('-'));
    if (tool !== undefined && WEB_SERVERS.has(tool)) return { kind: 'webServer' };
    if (tool !== undefined && TEST_RUNNERS.has(tool)) return { kind: 'test' };
    if (tool === 'vite' || tool === 'next') {
      return words.includes('build') ? { kind: 'build' } : { kind: 'devServer' };
    }
    return undefined;
  }
  if (WEB_SERVERS.has(program)) return { kind: 'webServer' };
  if (program === 'php' && sub === '-S') return { kind: 'webServer' };
  if (TEST_RUNNERS.has(program)) return { kind: 'test' };
  if (program === 'vite' || program === 'next') {
    return words.includes('build') ? { kind: 'build' } : { kind: 'devServer' };
  }
  if (program === 'tsc' || program === 'make' || program === 'webpack') {
    return words.includes('test') ? { kind: 'test' } : { kind: 'build' };
  }
  if (program === 'cargo' || program === 'go') {
    if (sub === 'test') return { kind: 'test' };
    if (sub === 'build') return { kind: 'build' };
    if (sub === 'run') return { kind: 'devServer' };
    if (sub === 'add' || sub === 'get' || sub === 'install') return { kind: 'install' };
    return undefined;
  }
  if (program.startsWith('python') && sub === '-m') {
    const module = words[2];
    if (module === 'http.server' || module === 'SimpleHTTPServer') return { kind: 'webServer' };
    if (module === 'pytest' || module === 'unittest') return { kind: 'test' };
    if (module === 'pip') return words.includes('install') ? { kind: 'install' } : undefined;
    return module === undefined ? undefined : { kind: 'script', name: module };
  }
  if (INTERPRETERS.has(program)) {
    const name = scriptName(words);
    return name === undefined ? undefined : { kind: 'script', name: basename(name) };
  }
  if (program === 'curl' || program === 'wget') {
    const sends = words.some((word) =>
      /^(-d|--data.*|-F|--form|--json|-T|--upload-file)$/.test(word),
    );
    const method = words.findIndex((word) => word === '-X' || word === '--request');
    const verb = method >= 0 ? (words[method + 1] ?? '').toUpperCase() : '';
    return sends || (verb !== '' && verb !== 'GET') ? { kind: 'send' } : { kind: 'download' };
  }
  if (program === 'ssh' || program === 'scp' || program === 'sftp') return { kind: 'remote' };
  if (program === 'docker' || program === 'podman') return { kind: 'containers' };
  if (program === 'ffmpeg' || program === 'convert' || program === 'magick')
    return { kind: 'media' };
  if (['zip', 'unzip', 'tar', 'gzip', 'gunzip'].includes(program)) return { kind: 'archive' };
  if (program === 'mv') return { kind: 'move' };
  if (program === 'cp' || program === 'rsync') return { kind: 'copy' };
  if ((program === 'sed' || program === 'perl') && words.some((w) => w.startsWith('-i'))) {
    return { kind: 'edit' };
  }
  if (program === 'chmod' || program === 'chown') return { kind: 'permissions' };
  if (program === 'kill' || program === 'pkill' || program === 'killall') return { kind: 'stop' };
  if (program === 'mkdir') return { kind: 'folder' };
  if (program === 'touch') return { kind: 'writeFile' };
  if (READERS.has(program)) return writes ? { kind: 'writeFile' } : { kind: 'read' };
  return undefined;
}

function sentence(kind: Kind, name: string | undefined): string {
  switch (kind) {
    case 'delete':
      return t('tools.why.delete');
    case 'publish':
      return t('tools.why.publish');
    case 'install':
      return t('tools.why.install');
    case 'webServer':
      return t('tools.why.webServer');
    case 'devServer':
      return t('tools.why.devServer');
    case 'test':
      return t('tools.why.test');
    case 'build':
      return t('tools.why.build');
    case 'clone':
      return t('tools.why.clone');
    case 'commit':
      return t('tools.why.commit');
    case 'update':
      return t('tools.why.update');
    case 'send':
      return t('tools.why.send');
    case 'download':
      return t('tools.why.download');
    case 'script':
      return t('tools.why.script', { name: name ?? '' });
    case 'remote':
      return t('tools.why.remote');
    case 'containers':
      return t('tools.why.containers');
    case 'media':
      return t('tools.why.media');
    case 'archive':
      return t('tools.why.archive');
    case 'move':
      return t('tools.why.move');
    case 'copy':
      return t('tools.why.copy');
    case 'edit':
      return t('tools.why.edit');
    case 'permissions':
      return t('tools.why.permissions');
    case 'stop':
      return t('tools.why.stop');
    case 'writeFile':
      return t('tools.why.writeFile');
    case 'folder':
      return t('tools.why.folder');
    case 'git':
      return t('tools.why.git');
    case 'read':
      return t('tools.why.read');
  }
}

/**
 * One or two sentences on what `command` does, or undefined when it is not a
 * shape this recognises. Two only when one of them is a deletion: an approver
 * must hear that files go, and should still hear what the command is for.
 */
export function explainCommand(command: string): string | undefined {
  const found = new Map<Kind, string | undefined>();
  for (const step of command.split(/&&|\|\||[;|\n]/)) {
    const match = classify(step);
    if (match !== undefined && !found.has(match.kind)) found.set(match.kind, match.name);
  }
  const ranked = PRIORITY.filter((kind) => found.has(kind));
  const first = ranked[0];
  if (first === undefined) return undefined;
  const chosen = first === 'delete' && ranked[1] !== undefined ? [first, ranked[1]] : [first];
  return chosen.map((kind) => sentence(kind, found.get(kind))).join(' ');
}
