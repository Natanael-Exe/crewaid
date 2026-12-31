import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launchDesktop } from './launchDesktop';
import { chatMessage, routeChat, routeSocket } from './stubChat';
import { startStubAuthServer } from './stubAuthServer';
import type { CrewaidBridge } from '../src/preload.js';

/**
 * The message box in the real renderer: real key presses, real fonts, real
 * layout. What it draws while typing must not change what is sent, nor move
 * the box.
 */

const BOT = 'clxquill000000000000000001';
const THREAD = 'thr_quill';
const screenshotDir = path.resolve(import.meta.dirname, '../../../.artifacts/composer-markdown');

const bot = {
  id: BOT,
  userId: 'usr_e2e_singleton',
  kind: 'STANDARD',
  groupId: null,
  name: 'Quill',
  role: 'Writer',
  avatarColor: '#7B5CE0',
  avatarShape: null,
  avatarUrl: null,
  systemPrompt: '',
  modelId: 'default',
  approvalMode: 'ASK',
  status: 'IDLE',
  sortOrder: 0,
  pinned: false,
  hiddenFromSidebar: false,
  autoReviewRules: [],
  createdAt: '2026-12-30T10:00:00.000Z',
  updatedAt: '2026-12-30T10:00:00.000Z',
  sandboxId: null,
  sandbox: null,
  unreadCount: 0,
  thread: { id: THREAD, preview: null, openQuestion: false },
};

/** What the person sees, line by line. */
const seenIn = (box: Locator) =>
  box.evaluate((element) =>
    [...element.querySelectorAll('.cm-line')].map((line) => line.textContent).join('\n'),
  );
/** The draft itself. Its markers are not on the page, so it is asked of the editor. */
const draftOf = (box: Locator) =>
  box.evaluate((element) =>
    (
      element as unknown as {
        cmTile: { root: { view: { state: { doc: { toString(): string } } } } };
      }
    ).cmTile.root.view.state.doc.toString(),
  );
const heightOf = (box: Locator) =>
  box.evaluate((element) => element.closest('.cm-editor')!.getBoundingClientRect().height);
const weightOf = (box: Locator, words: string) =>
  box
    .getByText(words, { exact: true })
    .evaluate((element) => Number(getComputedStyle(element).fontWeight));

async function openChat(page: Page, baseUrl: string, sent: string[]): Promise<Locator> {
  await page.route('**/api/v1/bots', (route) => route.fulfill({ json: [bot] }));
  for (const endpoint of ['groups', 'routines', 'goals', 'tasks', 'tools', 'projects'])
    await page.route(`**/api/v1/${endpoint}*`, (route) => route.fulfill({ json: [] }));
  await page.route('**/api/v1/deliverables*', (route) =>
    route.fulfill({ json: { items: [], nextCursor: null, total: 0 } }),
  );
  await page.route('**/api/v1/bots/*/workflows', (route) =>
    route.fulfill({ json: { chains: [] } }),
  );
  await routeSocket(page);
  await routeChat(page, {
    threads: {
      [THREAD]: [
        chatMessage({
          id: 'hello',
          text: 'What should I work on?',
          createdAt: '2026-12-30T12:00:00Z',
          crewaid: { author: 'BOT' },
        }),
      ],
    },
    reply: ['On it.'],
  });
  await page.route('**/api/v1/bots/*/chat*', async (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as { messages?: { content?: string }[] };
      sent.push(body.messages?.at(-1)?.content ?? '');
    }
    await route.fallback();
  });
  await page.evaluate(async (orchestratorBaseUrl) => {
    await (window as unknown as { crewaid: CrewaidBridge }).crewaid.token.set({
      orchestratorBaseUrl,
      orchestratorToken: 'composer-markdown-e2e-token',
    });
    localStorage.setItem('crewaid.appearance.theme', 'light');
  }, baseUrl);
  await page.reload();
  await page.locator('[data-pane="sidebar"]').getByText('Quill', { exact: true }).click();
  const box = page.getByRole('textbox', { name: 'Message Quill' });
  await expect(box).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return box;
}

test('the message box draws Markdown as it is typed, and sends what was typed', async () => {
  test.setTimeout(90_000);
  await mkdir(screenshotDir, { recursive: true });
  const auth = await startStubAuthServer(0);
  const profile = await mkdtemp(path.join(tmpdir(), 'crewaid-composer-'));
  const sent: string[] = [];
  let app: ElectronApplication | undefined;

  try {
    app = await launchDesktop(profile);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(1280, 900));
    const page = await app.firstWindow();
    const box = await openChat(page, auth.baseUrl, sent);
    const clear = async () => {
      await box.press('ControlOrMeta+a');
      await box.press('Delete');
      await expect.poll(() => draftOf(box)).toBe('');
    };

    await test.step('one line is as tall as the controls, formatted or not', async () => {
      await box.click();
      expect(await heightOf(box)).toBe(36);
      await box.pressSequentially('Check **the budget** and `ls -a` *today* ~~now~~');
      expect(await weightOf(box, 'the budget')).toBe(600);
      await expect(box.getByText('today', { exact: true })).toHaveCSS('font-style', 'italic');
      expect(await heightOf(box)).toBe(36);
      expect(await draftOf(box)).toBe('Check **the budget** and `ls -a` *today* ~~now~~');
      expect(await seenIn(box)).toBe('Check the budget and ls -a today now');
      await clear();
      await box.pressSequentially('- one item');
      expect(await seenIn(box)).toBe('•one item');
      expect(await heightOf(box)).toBe(36);
      await clear();
    });

    await test.step('a title and a list, without a marker in sight', async () => {
      await box.press('ControlOrMeta+b');
      await box.pressSequentially('big plan');
      await box.press('Shift+Enter');
      await box.pressSequentially('- ');
      expect(await seenIn(box)).toBe('big plan\n•');
      await box.pressSequentially('option 1');
      await box.press('Shift+Enter');
      await box.pressSequentially('option 2');
      await box.press('Shift+Enter');
      expect(await seenIn(box)).toBe('big plan\n•option 1\n•option 2\n•');
      expect(await draftOf(box)).toBe('**big plan**\n- option 1\n- option 2\n- ');
      await page.screenshot({ path: path.join(screenshotDir, 'title-and-list.png') });
      await box.press('Shift+Enter');
      await box.pressSequentially('after');
      expect(await draftOf(box)).toBe('**big plan**\n- option 1\n- option 2\n\nafter');
      await clear();
    });

    await test.step('the caret goes by what is on screen', async () => {
      await box.pressSequentially('a **big** b');
      for (let i = 0; i < 2; i += 1) await box.press('ArrowLeft');
      await box.press('Backspace');
      await box.pressSequentially('n');
      expect(await draftOf(box)).toBe('a **bin** b');
      for (let i = 0; i < 3; i += 1) await box.press('ArrowLeft');
      await box.pressSequentially('x');
      expect(await draftOf(box)).toBe('a **xbin** b');
      // Right after the last bold letter, where the browser has two places for it.
      await clear();
      await box.pressSequentially('**big**');
      await box.pressSequentially('ger');
      expect(await draftOf(box)).toBe('**big**ger');
      expect(await weightOf(box, 'big')).toBe(600);
      await clear();
      await box.pressSequentially('**big** word');
      await box.getByText('big', { exact: true }).dblclick();
      await box.pressSequentially('small');
      expect(await draftOf(box)).toBe('**small** word');
      await clear();
    });

    await test.step('a checkbox is checked with a click', async () => {
      await box.pressSequentially('- [ ] milk');
      await box.getByRole('checkbox').click();
      expect(await draftOf(box)).toBe('- [x] milk');
      await expect(box.getByRole('checkbox')).toBeChecked();
      await box.getByRole('checkbox').click();
      expect(await draftOf(box)).toBe('- [ ] milk');
      await clear();
    });

    await test.step('starting a list does not make the line above jump to bold', async () => {
      await box.pressSequentially('Groceries');
      await box.press('Shift+Enter');
      await box.pressSequentially('-');
      expect(
        await box
          .locator('.cm-line')
          .first()
          .evaluate((line) => getComputedStyle(line.querySelector('span') ?? line).fontWeight),
      ).toBe('400');
      await box.pressSequentially(' milk');
      await box.press('Shift+Enter');
      await box.pressSequentially('eggs');
      await box.press('Tab');
      expect(await draftOf(box)).toBe('Groceries\n- milk\n  - eggs');
      await box.press('Shift+Enter');
      await box.press('Shift+Tab');
      await box.press('Shift+Enter');
      expect(await draftOf(box)).toBe('Groceries\n- milk\n  - eggs\n\n');
      await clear();
    });

    await test.step('shortcuts, and an address pasted over words', async () => {
      await box.pressSequentially('read the docs');
      for (let i = 0; i < 4; i += 1) await box.press('Shift+ArrowLeft');
      await box.press('ControlOrMeta+b');
      expect(await draftOf(box)).toBe('read the **docs**');
      await box.press('ControlOrMeta+b');
      await app!.evaluate(({ clipboard }) => clipboard.writeText('https://a.example'));
      await box.press('ControlOrMeta+v');
      expect(await draftOf(box)).toBe('read the [docs](https://a.example)');
      await clear();
    });

    await test.step('characters chosen through an input method arrive whole', async () => {
      const session = await page.context().newCDPSession(page);
      await box.pressSequentially('**');
      for (const text of ['に', 'にほ', 'にほん'])
        await session.send('Input.imeSetComposition', {
          text,
          selectionStart: text.length,
          selectionEnd: text.length,
        });
      await session.send('Input.insertText', { text: '日本' });
      await box.pressSequentially('**');
      expect(await draftOf(box)).toBe('**日本**');
      expect(await weightOf(box, '日本')).toBe(600);
      await clear();
      // The same with the shortcut, which waits for the characters to be chosen.
      await box.press('ControlOrMeta+b');
      for (const text of ['に', 'にほ', 'にほん'])
        await session.send('Input.imeSetComposition', {
          text,
          selectionStart: text.length,
          selectionEnd: text.length,
        });
      await session.send('Input.insertText', { text: '日本' });
      await expect.poll(() => draftOf(box)).toBe('**日本**');
      await box.pressSequentially('語');
      expect(await draftOf(box)).toBe('**日本語**');
      expect(sent).toEqual([]);
      await clear();
    });

    await test.step('a dropped file is attached, not typed', async () => {
      await box.pressSequentially('see this');
      const files = await page.evaluateHandle(() => {
        const data = new DataTransfer();
        data.items.add(new File(['secret words'], 'notes.txt', { type: 'text/plain' }));
        return data;
      });
      await box.dispatchEvent('drop', { dataTransfer: files });
      const chip = page.getByText('notes.txt').first();
      await expect(chip).toBeVisible();
      await page.waitForTimeout(150);
      expect(await draftOf(box)).toBe('see this');
      await page.getByRole('button', { name: /Remove.*notes\.txt/ }).click();
      await clear();
    });

    await test.step('a long line moves to its own row once, and back once', async () => {
      await page.evaluate(() => {
        const pill = document.querySelector('.crewaid-composer-pill')!;
        const changes: boolean[] = [];
        new MutationObserver(() =>
          changes.push(pill.hasAttribute('data-composer-stacked')),
        ).observe(pill, { attributeFilter: ['data-composer-stacked'] });
        Object.assign(window, { stackChanges: changes });
      });
      const changes = () =>
        page.evaluate(() => (window as unknown as { stackChanges: boolean[] }).stackChanges);
      const line = 'one **two** three four '.repeat(6);
      await box.pressSequentially(line);
      expect(await changes()).toEqual([true]);
      const shown = (await seenIn(box)).length;
      for (let i = 0; i < shown; i += 1) await box.press('Backspace');
      expect(await draftOf(box)).toBe('');
      expect(await changes()).toEqual([true, false]);
    });

    const message = [
      '# Launch',
      'Ship the **new** page, not `*.ts` or __init__:',
      '',
      '1. Draft',
      '   - keep *it* short',
      '2. Send to [the list](https://a.example)',
      '',
      '> as you said',
      '',
      '```ts',
      'const a = "**x**";',
      '```',
    ].join('\n');

    await test.step('a long draft scrolls inside the box, in both themes', async () => {
      await box.fill(message);
      expect(await draftOf(box)).toBe(message);
      expect(await heightOf(box)).toBe(160);
      for (const theme of ['crewaid', 'crewaid-dark']) {
        await page.locator('html').evaluate((node, value) => {
          node.setAttribute('data-theme', value);
        }, theme);
        const scroller = page.locator('.crewaid-composer-editor .cm-scroller');
        for (const [name, top] of [
          ['top', 0],
          ['end', 1_000],
        ] as const) {
          await scroller.evaluate((element, value) => element.scrollTo(0, value), top);
          await page.waitForTimeout(100);
          await page.screenshot({ path: path.join(screenshotDir, `${theme}-${name}.png`) });
        }
      }
    });

    await test.step('Enter sends it byte for byte, and undo leaves the box empty', async () => {
      await box.press('Enter');
      await expect.poll(() => sent).toEqual([message]);
      expect(await draftOf(box)).toBe('');
      expect(await heightOf(box)).toBe(36);
      await box.press('ControlOrMeta+z');
      expect(await draftOf(box)).toBe('');
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(screenshotDir, 'sent.png') });
    });

    await test.step('a queued message is edited from its end, on as many lines as it has', async () => {
      // A reply that never comes keeps the bot busy, so the next message waits.
      await page.route('**/api/v1/bots/*/chat*', async (route) => {
        if (route.request().method() !== 'POST') await route.fallback();
      });
      await box.fill('Start');
      await box.press('Enter');
      await expect(page.getByRole('button', { name: 'Stop generating' })).toBeVisible();
      await box.fill('Then:\n- check **pricing**');
      await box.press('Enter');
      await page.getByRole('button', { name: /^Edit "/ }).click();
      const field = page.getByRole('textbox', { name: 'Edit queued message' });
      await expect(field).toBeFocused();
      await page.keyboard.type(' again');
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type('- send');
      await expect(field).toHaveValue('Then:\n- check **pricing** again\n- send');
      await page.keyboard.press('Enter');
      await expect(field).toHaveCount(0);
      await expect(page.locator('[data-queued-message] span[title]')).toHaveAttribute(
        'title',
        'Then:\n- check **pricing** again\n- send',
      );
    });
  } finally {
    await app?.close();
    await auth.close();
    await rm(profile, { recursive: true, force: true });
  }
});
