import { expect, test, type ElectronApplication } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launchDesktop } from './launchDesktop';
import { chatMessage, routeChat, routeSocket } from './stubChat';
import { startStubAuthServer } from './stubAuthServer';
import type { CrewaidBridge } from '../src/preload.js';

const bot = {
  id: 'bot_files',
  userId: 'usr_crewaid_singleton_v1',
  name: 'Quill',
  role: 'Writer',
  avatarColor: '#7B5CE0',
  avatarShape: null,
  avatarUrl: null,
  systemPrompt: '',
  modelId: 'default',
  status: 'IDLE',
  sortOrder: 0,
  pinned: false,
  hiddenFromSidebar: false,
  autoReviewRules: [],
  createdAt: '2026-10-01T12:00:00Z',
  updatedAt: '2026-10-01T12:00:00Z',
  sandboxId: null,
  sandbox: null,
  thread: { id: 'files-thread', preview: null },
};

function files(messageId: string, entries: ReadonlyArray<readonly [string, string]>) {
  return entries.map(([filename, mimeType], index) => ({
    id: `${messageId}-${index}`,
    kind: 'FILE' as const,
    filename,
    mimeType,
    sizeBytes: 270_000,
    durationMs: null,
  }));
}

/** A tall phone screenshot, the shape that used to fill the transcript. */
const SCREENSHOT = `<svg xmlns="http://www.w3.org/2000/svg" width="390" height="844"><rect width="390" height="844" fill="#fff"/><rect width="390" height="90" fill="#555"/><rect x="24" y="130" width="300" height="28" fill="#223"/><rect x="24" y="190" width="340" height="300" fill="#dde3f5"/><rect x="24" y="520" width="160" height="44" rx="22" fill="#3454d1"/></svg>`;

/** Wide enough to scroll sideways, long enough to earn the filter field. */
const WIDE_CSV = [
  Array.from({ length: 24 }, (_, column) => `Long column heading ${column}`).join(','),
  ...Array.from({ length: 10 }, (_, row) =>
    Array.from({ length: 24 }, (_, column) => `value ${row}-${column}`).join(','),
  ),
].join('\n');

test('a message with many files folds, opens in place, and steps through its previews', async () => {
  test.setTimeout(90_000);
  const auth = await startStubAuthServer(0);
  const profile = await mkdtemp(path.join(tmpdir(), 'crewaid-files-'));
  let app: ElectronApplication | undefined;
  const downloaded = new Set<string>();
  const history = [
    ...Array.from({ length: 12 }, (_, index) =>
      chatMessage({
        id: `earlier-${index}`,
        text: `Earlier message ${index}. `.repeat(12),
        createdAt: `2026-10-12T11:${String(10 + index)}:00Z`,
        crewaid: { author: index % 2 === 0 ? 'USER' : 'BOT' },
      }),
    ),
    chatMessage({
      id: 'mixed',
      text: 'Here is everything I made.',
      createdAt: '2026-10-12T12:00:00Z',
      crewaid: {
        author: 'BOT',
        attachments: files('mixed', [
          ['brief.pdf', 'application/pdf'],
          ['source.zip', 'application/zip'],
          ['notes.md', 'text/markdown'],
          ['jobs.csv', 'text/csv'],
        ]),
      },
    }),
    chatMessage({
      id: 'shots',
      text: 'Do I match this job?',
      createdAt: '2026-10-12T12:01:00Z',
      crewaid: {
        author: 'USER',
        attachments: files(
          'shots',
          Array.from({ length: 12 }, (_, index) => [`IMG_${index + 1}.png`, 'image/png'] as const),
        ),
      },
    }),
  ];
  try {
    app = await launchDesktop(profile);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(1440, 900));
    const page = await app.firstWindow();
    await page.route('**/api/v1/bots', (route) => route.fulfill({ json: [bot] }));
    for (const endpoint of ['routines', 'bot-groups', 'goals', 'tasks', 'tools', 'projects'])
      await page.route(`**/api/v1/${endpoint}*`, (route) => route.fulfill({ json: [] }));
    await page.route('**/api/v1/deliverables*', (route) =>
      route.fulfill({ json: { items: [], nextCursor: null, total: 0 } }),
    );
    await page.route('**/api/v1/models', (route) =>
      route.fulfill({
        json: {
          models: [
            {
              id: 'cmodel000000000000000000001',
              connectionId: 'cconnection000000000000001',
              connectionName: 'Test',
              kind: 'anthropic',
              upstreamModelId: 'claude-sonnet-4',
              label: 'Claude Sonnet 4',
              contextWindow: 200000,
              capabilities: { tools: true, vision: true, reasoning: true },
              available: true,
              connectionState: 'ACTIVE',
            },
          ],
          defaultModelId: 'cmodel000000000000000000001',
        },
      }),
    );
    await routeSocket(page);
    await routeChat(page, { threads: { 'files-thread': history } });
    await page.route('**/api/v1/attachments/*/download', (route) => {
      const id = new URL(route.request().url()).pathname.split('/').at(-2)!;
      downloaded.add(id);
      if (id.startsWith('shots'))
        return route.fulfill({ contentType: 'image/svg+xml', body: SCREENSHOT });
      return id === 'mixed-3'
        ? route.fulfill({ contentType: 'text/csv', body: WIDE_CSV })
        : route.fulfill({ contentType: 'text/markdown', body: '# Notes' });
    });
    await page.evaluate(async (baseUrl) => {
      await (window as unknown as { crewaid: CrewaidBridge }).crewaid.token.set({
        orchestratorBaseUrl: baseUrl,
        orchestratorToken: 'files-test-token',
      });
    }, auth.baseUrl);

    for (const theme of ['light', 'dark']) {
      await page.evaluate(
        (value) => localStorage.setItem('crewaid.appearance.theme', value),
        theme,
      );
      downloaded.clear();
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute(
        'data-theme',
        theme === 'dark' ? 'crewaid-dark' : 'crewaid',
      );
      const shots = page.locator('[data-message="shots"]');
      const cards = shots.locator('[data-attachment-card]');
      const toggle = shots.getByText('See all 12', { exact: true });
      await expect(toggle).toBeInViewport();
      await expect(cards).toHaveCount(1);
      await expect(cards.locator('img')).toBeVisible();
      expect([...downloaded].filter((id) => id.startsWith('shots'))).toEqual(['shots-0']);
      await page.screenshot({ path: test.info().outputPath(`files-folded-${theme}.png`) });

      await toggle.focus();
      await page.keyboard.press('Enter');
      const close = shots.getByRole('button', { name: 'Show less' });
      await expect(close).toBeFocused();
      await expect(cards).toHaveCount(12);
      // Outlast the entrance and any follow-the-bottom scroll it could trigger.
      await page.waitForTimeout(500);
      await expect.soft(close, 'the toggle stays on screen').toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: test.info().outputPath(`files-open-${theme}.png`) });

      await shots.getByRole('button', { name: 'Show IMG_2.png at full size' }).click();
      const stepper = page.locator('[data-preview-stepper]');
      await expect(stepper).toContainText('2 of 12');
      await page.keyboard.press('ArrowRight');
      await expect(stepper).toContainText('3 of 12');
      await expect(page.getByRole('dialog', { name: 'Preview of IMG_3.png' })).toBeVisible();
      await page.screenshot({ path: test.info().outputPath(`files-preview-${theme}.png`) });
      await page.keyboard.press('Escape');
      await expect(stepper).toHaveCount(0);

      await close.click();
      await expect(cards).toHaveCount(1);

      // The front tile opens the stack too, and hands focus to the toggle.
      const mixed = page.locator('[data-message="mixed"]');
      await mixed.scrollIntoViewIfNeeded();
      await mixed.locator('[data-attachment-card] button').first().click();
      await expect(mixed.getByRole('button', { name: 'Show less' })).toBeFocused();
      await expect(mixed.getByRole('button', { name: 'Download source.zip' })).toBeVisible();
      await page.waitForTimeout(300);
      await page.screenshot({ path: test.info().outputPath(`files-mixed-${theme}.png`) });

      // Arrows belong to the filter field and to a table that scrolls sideways.
      await mixed.getByRole('button', { name: 'Preview jobs.csv' }).click();
      const sheet = page.getByRole('dialog', { name: 'Preview of jobs.csv' });
      await sheet.locator('input').first().fill('value');
      await page.keyboard.press('ArrowLeft');
      await expect(sheet).toBeVisible();
      await sheet.locator('[data-csv-table] th button').first().focus();
      await page.keyboard.press('ArrowLeft');
      await expect.soft(sheet, 'a wide table keeps its arrows').toBeVisible({ timeout: 1_000 });

      // Stepping from the dialog to the reader still ends on the file last read.
      if (await sheet.isVisible())
        await page.getByRole('button', { name: 'Previous file' }).click();
      await expect(page.getByRole('dialog', { name: /Notes/ })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect
        .soft(mixed.getByRole('button', { name: 'Preview notes.md' }), 'focus returns to the file')
        .toBeFocused({ timeout: 2_000 });

      await page.emulateMedia({ contrast: 'more', reducedMotion: 'reduce' });
      await page.screenshot({ path: test.info().outputPath(`files-contrast-${theme}.png`) });
      await page.emulateMedia({ contrast: null, reducedMotion: null });
    }
  } finally {
    await app?.close();
    await auth.close();
    await rm(profile, { recursive: true, force: true });
  }
});
