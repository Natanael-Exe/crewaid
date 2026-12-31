import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ASK_USER_ACK, type ServerFrame } from '@crewaid/shared';
import { launchDesktop } from './launchDesktop';
import { chatMessage, routeChat, routeSocket, type StubSocket } from './stubChat';
import { startStubAuthServer } from './stubAuthServer';
import type { CrewaidBridge } from '../src/preload.js';

/**
 * A bot's questions, answered on their card in the real renderer.
 *
 * Each bot's thread ends on one form of the card, so one window covers them
 * all, and every message that leaves the window is counted: a double click, a
 * pending approval and an unfinished form are about what is NOT sent.
 */

const GROUP = 'grp_launch';
const screenshotDir = path.resolve(import.meta.dirname, '../../../.artifacts/question-card');

const DRAFTS = {
  question: 'Which draft goes first?',
  options: [
    { label: 'Draft 1', description: 'Opens with a real admission.', recommended: true },
    { label: 'Draft 2' },
    { label: 'Draft 3' },
    { label: 'Draft 4' },
  ],
};
const PLACES = {
  question: 'Where should I post it?',
  multiple: true,
  options: [{ label: 'LinkedIn' }, { label: 'X' }, { label: 'Reddit' }],
};
const WHEN = { question: 'When?', options: [{ label: 'Today' }, { label: 'Tomorrow' }] };

const ASKING = [
  { name: 'Single', questions: [DRAFTS] },
  { name: 'Twice', questions: [DRAFTS] },
  { name: 'Several', questions: [PLACES] },
  { name: 'Typed', questions: [DRAFTS] },
  { name: 'Pair', questions: [PLACES, WHEN] },
  { name: 'Gated', questions: [DRAFTS], status: 'AWAITING_APPROVAL' },
] as const;
type Asking = (typeof ASKING)[number]['name'];

const idOf = (name: string) => `clx${name.toLowerCase().padEnd(21, '0')}1`;
const threadOf = (name: string) => `thr_${name.toLowerCase()}`;

const bots = ASKING.map((entry, sortOrder) => ({
  id: idOf(entry.name),
  userId: 'usr_e2e_singleton',
  kind: 'STANDARD',
  groupId: GROUP,
  name: entry.name,
  role: 'Writer',
  avatarColor: '#7B5CE0',
  avatarShape: null,
  avatarUrl: null,
  systemPrompt: '',
  modelId: 'default',
  approvalMode: 'ASK',
  status: 'status' in entry ? entry.status : 'IDLE',
  sortOrder,
  pinned: false,
  hiddenFromSidebar: false,
  autoReviewRules: [],
  createdAt: '2026-12-30T10:00:00.000Z',
  updatedAt: '2026-12-30T10:00:00.000Z',
  sandboxId: null,
  sandbox: null,
  unreadCount: 0,
  thread: { id: threadOf(entry.name), preview: null, openQuestion: true },
}));

/** The person's request, then a step that says a line and asks. */
function history(name: string, questions: readonly unknown[]): Record<string, unknown>[] {
  return [
    chatMessage({
      id: `${name}-request`,
      text: 'Post the launch update.',
      createdAt: '2026-12-30T12:00:00Z',
      crewaid: { author: 'USER' },
    }),
    {
      ...chatMessage({
        id: `${name}-asked`,
        text: 'Four drafts are ready.',
        createdAt: '2026-12-30T12:00:05Z',
        crewaid: { author: 'BOT' },
      }),
      toolCalls: [
        {
          id: `${name}-call`,
          type: 'function',
          function: { name: 'ask_user', arguments: JSON.stringify({ questions }) },
        },
      ],
    },
    {
      id: `${name}-result`,
      role: 'tool',
      toolCallId: `${name}-call`,
      content: ASK_USER_ACK,
    },
  ];
}

async function open(page: Page, name: Asking) {
  await page.locator('[data-pane="sidebar"]').getByText(name, { exact: true }).click();
  const transcript = page.getByRole('region', { name: 'Transcript' });
  await expect(transcript.getByText('Four drafts are ready.')).toBeVisible();
  return transcript;
}

test('a question card sends exactly what was chosen, once, and never over an approval', async () => {
  test.setTimeout(120_000);
  await mkdir(screenshotDir, { recursive: true });
  const auth = await startStubAuthServer(0);
  const profile = await mkdtemp(path.join(tmpdir(), 'crewaid-question-'));
  let app: ElectronApplication | undefined;
  const sent: Array<{ bot: string; text: string }> = [];
  const sentBy = (name: Asking) =>
    sent.filter((entry) => entry.bot === idOf(name)).map((entry) => entry.text);
  let socket: StubSocket | undefined;

  try {
    app = await launchDesktop(profile);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(1280, 900));
    const page = await app.firstWindow();
    await page.route('**/api/v1/bots', (route) => route.fulfill({ json: bots }));
    await page.route('**/api/v1/groups*', (route) =>
      route.fulfill({
        json: [
          {
            id: GROUP,
            userId: 'usr_e2e_singleton',
            name: 'Launch',
            instructions: '',
            sortOrder: 0,
            collapsed: false,
            createdAt: '2026-12-30T10:00:00.000Z',
            updatedAt: '2026-12-30T10:00:00.000Z',
          },
        ],
      }),
    );
    for (const endpoint of ['routines', 'goals', 'tasks', 'tools', 'projects'])
      await page.route(`**/api/v1/${endpoint}*`, (route) => route.fulfill({ json: [] }));
    await page.route('**/api/v1/deliverables*', (route) =>
      route.fulfill({ json: { items: [], nextCursor: null, total: 0 } }),
    );
    await page.route('**/api/v1/bots/*/workflows', (route) =>
      route.fulfill({ json: { chains: [] } }),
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
    socket = await routeSocket(page);
    await routeChat(page, {
      threads: Object.fromEntries(
        ASKING.map(({ name, questions }) => [threadOf(name), history(name, questions)]),
      ),
      reply: ['On it.'],
    });
    await page.route('**/api/v1/bots/*/chat*', async (route) => {
      const request = route.request();
      if (request.method() === 'POST') {
        const body = request.postDataJSON() as { messages?: Array<{ content?: string }> };
        sent.push({
          bot: /bots\/([^/]+)\/chat/.exec(request.url())?.[1] ?? '',
          text: body.messages?.at(-1)?.content ?? '',
        });
      }
      await route.fallback();
    });
    await page.evaluate(async (baseUrl) => {
      await (window as unknown as { crewaid: CrewaidBridge }).crewaid.token.set({
        orchestratorBaseUrl: baseUrl,
        orchestratorToken: 'question-card-e2e-token',
      });
      localStorage.setItem('crewaid.transcript.showBotWork', 'false');
    }, auth.baseUrl);

    // Every form in both themes, before anything is answered.
    for (const theme of ['dark', 'light']) {
      await page.evaluate(
        (value) => localStorage.setItem('crewaid.appearance.theme', value),
        theme,
      );
      await page.reload();
      for (const name of ['Single', 'Several', 'Pair', 'Gated'] as const) {
        const transcript = await open(page, name);
        const card = transcript.locator('[data-question-card]');
        await expect(card).toBeVisible();
        await card.scrollIntoViewIfNeeded();
        await page.mouse.move(10, 10);
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({
          path: path.join(screenshotDir, `${name.toLowerCase()}-${theme}.png`),
        });
      }
    }

    // One question: a click sends the choice, and the draft being typed stays.
    const composer = page.getByRole('textbox').last();
    let transcript = await open(page, 'Single');
    await composer.fill('Also check the pricing page.');
    await transcript.getByRole('button', { name: 'Draft 3' }).click();
    await expect(transcript.locator('[data-questions-closed="answered"]')).toBeVisible();
    await expect(transcript.locator('[data-question-card]')).toHaveCount(0);
    await expect(composer).toHaveValue('Also check the pricing page.');
    expect(sentBy('Single')).toEqual(['Draft 3']);
    await page.screenshot({ path: path.join(screenshotDir, 'answered-light.png') });

    // A double click is still one answer.
    transcript = await open(page, 'Twice');
    await transcript.getByRole('button', { name: 'Draft 2' }).dblclick();
    await expect(transcript.locator('[data-questions-closed="answered"]')).toBeVisible();
    await expect(transcript.getByText('On it.')).toBeVisible();
    expect(sentBy('Twice')).toEqual(['Draft 2']);

    // Any number of choices wait for Send.
    transcript = await open(page, 'Several');
    const send = transcript.locator('[data-question-send]');
    await expect(send).toBeDisabled();
    await transcript.getByText('X', { exact: true }).click();
    await transcript.getByText('LinkedIn', { exact: true }).click();
    await expect(transcript.getByRole('checkbox', { name: 'LinkedIn' })).toBeChecked();
    await page.screenshot({ path: path.join(screenshotDir, 'several-chosen-light.png') });
    expect(sentBy('Several')).toEqual([]);
    await send.click();
    await expect(transcript.locator('[data-questions-closed="answered"]')).toBeVisible();
    expect(sentBy('Several')).toEqual(['LinkedIn, X']);

    // An answer nobody listed, sent with Enter.
    transcript = await open(page, 'Typed');
    await transcript.getByRole('button', { name: 'Other…' }).click();
    const other = transcript.locator('[data-question-other-input]');
    await expect(other).toBeFocused();
    await other.press('Enter');
    await other.fill('Neither, start over');
    await page.screenshot({ path: path.join(screenshotDir, 'other-light.png') });
    expect(sentBy('Typed')).toEqual([]);
    await other.press('Enter');
    await expect(transcript.locator('[data-questions-closed="answered"]')).toBeVisible();
    expect(sentBy('Typed')).toEqual(['Neither, start over']);

    // Several questions go out as one message, a line for each.
    transcript = await open(page, 'Pair');
    await transcript.getByText('LinkedIn', { exact: true }).click();
    await expect(transcript.locator('[data-question-send]')).toBeDisabled();
    await transcript.getByText('Tomorrow', { exact: true }).click();
    await transcript.locator('[data-question-send]').click();
    await expect(transcript.locator('[data-questions-closed="answered"]')).toBeVisible();
    expect(sentBy('Pair')).toEqual(['Where should I post it? LinkedIn\nWhen? Tomorrow']);

    // A message sent now would decline the tool that waits for approval.
    transcript = await open(page, 'Gated');
    await expect(transcript.locator('[data-question-blocked]')).toBeVisible();
    await expect(transcript.getByRole('button', { name: 'Draft 1' })).toBeDisabled();
    await transcript.getByRole('button', { name: 'Draft 1' }).click({ force: true });
    await transcript.locator('[data-question-skip]').click({ force: true });
    expect(sentBy('Gated')).toEqual([]);

    // The draft is still there, and nothing was sent beyond the five answers.
    await open(page, 'Single');
    await expect(composer).toHaveValue('Also check the pricing page.');
    expect(sent).toHaveLength(5);

    // The sidebar still counts every bot until the server says who was answered.
    const needsYou = page.locator('[data-needs-you]');
    await expect(needsYou).toHaveAttribute('data-needs-you-count', '6');
    for (const name of ['Single', 'Twice', 'Several', 'Typed'] as const) {
      socket.send({
        id: '3f1a5c2e-9b47-4d81-a6f2-0e5c7b8d1234',
        type: 'run.settled',
        botId: idOf(name),
        ts: Date.now(),
        payload: {
          botId: idOf(name),
          threadId: threadOf(name),
          runId: `run-${name}`,
          messageIds: [`${name}-request`],
          outcome: 'completed',
          reply: 'On it.',
          openQuestion: false,
        },
      } satisfies ServerFrame);
    }
    await expect(needsYou).toHaveAttribute('data-needs-you-count', '2');
    await needsYou.click();
    await expect(page.locator(`[data-needs-you-bot="${idOf('Pair')}"]`)).toContainText(
      'Asked you a question',
    );
    await expect(page.locator(`[data-needs-you-bot="${idOf('Gated')}"]`)).toContainText(
      'Waiting for approval',
    );
    await page.screenshot({ path: path.join(screenshotDir, 'needs-you-light.png') });
  } finally {
    await app?.close();
    await auth.close();
    await rm(profile, { recursive: true, force: true });
  }
});
