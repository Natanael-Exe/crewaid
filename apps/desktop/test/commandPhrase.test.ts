import { describe, expect, it } from 'vitest';
import { explainCommand } from '../src/renderer/components/tools/commandPhrase';

/**
 * An approval is a teammate asking someone who may never have opened a
 * terminal. The command stays one disclosure away; the face of the card says
 * what it is FOR, in a sentence.
 */
describe('explainCommand', () => {
  const cases: Array<[string, string]> = [
    [
      'cd /home/bot/agents/cmxoufmc601sf01oyscmmslkw && python3 -m http.server 8765 --bind 127.0.0.1',
      'It starts a small web server so I can preview the pages I’m building.',
    ],
    [
      'npx serve -l 3000 dist',
      'It starts a small web server so I can preview the pages I’m building.',
    ],
    ['pnpm dev', 'It starts the app I’m working on so I can try it out.'],
    ['npm run start', 'It starts the app I’m working on so I can try it out.'],
    ['pip install requests pandas', 'It installs software I need for this work.'],
    ['npm install', 'It installs software I need for this work.'],
    ['python3 -m pytest -q', 'It runs the tests to check my work.'],
    ['pnpm test', 'It runs the tests to check my work.'],
    ['npm run build', 'It builds the project to check that it works.'],
    ['git push origin main', 'It publishes my changes to a shared code project.'],
    ['git clone https://github.com/a/b.git', 'It downloads a copy of a code project to work on.'],
    [
      'curl -sSL https://example.com/data.csv -o data.csv',
      'It downloads something from the internet.',
    ],
    ['curl -X POST -d @body.json https://api.example.com/x', 'It sends information to a website.'],
    ['mkdir -p reports', 'It creates a folder.'],
    ['mv draft.md final.md', 'It moves or renames files.'],
    ['pkill -f chrome', 'It stops a program that is running.'],
    ['python3 scripts/post.py --dry-run', 'It runs the script post.py.'],
    ['ls -la ~/shared', 'It looks through files.'],
    ['ffmpeg -i in.mov out.mp4', 'It converts an image, video or audio file.'],
  ];
  for (const [command, sentence] of cases) {
    it(command, () => {
      expect(explainCommand(command)).toBe(sentence);
    });
  }

  it('says when files are deleted, alongside what else the command does', () => {
    expect(explainCommand('rm -rf node_modules && npm install')).toBe(
      'It deletes files. It installs software I need for this work.',
    );
  });

  it('does not call a command that writes a file a look', () => {
    expect(explainCommand('cat notes.md > summary.md')).toBe('It writes to a file.');
  });

  it('skips setup like cd, export and sudo to find the real step', () => {
    expect(explainCommand('export NODE_ENV=production; cd app && sudo npm ci')).toBe(
      'It installs software I need for this work.',
    );
  });

  it('answers nothing for a command it cannot honestly describe', () => {
    expect(explainCommand('xyzzy --frobnicate')).toBeUndefined();
    expect(explainCommand('')).toBeUndefined();
  });
});
