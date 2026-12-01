import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { Browser, BrowserContext, Frame, Page } from 'playwright-core';

import { playwrightBrowserPage } from '../src/agent/browser-page.js';
import { AttachmentsService } from '../src/attachments/attachments.service.js';
import { providerContext } from '../src/agent/execution/provider-context.js';
import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import type { ArtifactStore } from '../src/attachments/artifact-store.js';

describe('P0 Commit 4: browser subframe ref guard and vanished historical attachments', () => {
  describe('playwrightBrowserPage framenavigated guard', () => {
    function makeFakeBrowser() {
      const pageEmitter = new EventEmitter();
      const contextEmitter = new EventEmitter();
      const browserEmitter = new EventEmitter();
      const mainFrame = { name: () => 'main' } as unknown as Frame;
      const childFrame = { name: () => 'ads-iframe' } as unknown as Frame;
      const clicked: string[] = [];

      const page = {
        on: pageEmitter.on.bind(pageEmitter),
        mainFrame: () => mainFrame,
        isClosed: () => false,
        url: () => 'https://app.example.com/dashboard',
        ariaSnapshot: async () => '- button "Submit" [ref=e1]',
        locator: (selector: string) => ({
          click: async () => {
            clicked.push(selector);
          },
          fill: async () => undefined,
        }),
        screenshot: async () => Buffer.from([1, 2, 3]),
      } as unknown as Page;

      const context = {
        pages: () => [page],
        on: contextEmitter.on.bind(contextEmitter),
      } as unknown as BrowserContext;

      const browser = {
        isConnected: () => true,
        on: browserEmitter.on.bind(browserEmitter),
      } as unknown as Browser;

      return { browser, context, pageEmitter, mainFrame, childFrame, clicked };
    }

    it('keeps snapshot refs valid when a child iframe navigates, and invalidates on main-frame navigation', async () => {
      const fake = makeFakeBrowser();
      const bp = playwrightBrowserPage(
        fake.browser,
        fake.context,
        () => ({ epoch: 1, mode: 'agent' }),
        { seatId: 'seat_1', browserGeneration: 1 },
      );

      const snapshot = await bp.read();
      const match = /\[ref=([^\]]+)\]/.exec(snapshot);
      expect(match?.[1]).toBeDefined();
      const ref = match![1]!;

      // Subframe navigation (ads / analytics / widget iframe) must NOT wipe refs.
      fake.pageEmitter.emit('framenavigated', fake.childFrame);
      await expect(bp.click(ref)).resolves.toBeUndefined();
      expect(fake.clicked).toEqual(['aria-ref=e1']);

      // Main-frame navigation MUST invalidate refs.
      fake.pageEmitter.emit('framenavigated', fake.mainFrame);
      await expect(bp.click(ref)).rejects.toThrow(/STALE_REFERENCE/);
    });
  });

  describe('vanished historical attachment resilience', () => {
    it('returns an unavailable metadata entry from AttachmentsService.forModel instead of throwing 500', async () => {
      const prisma = {
        attachment: {
          findMany: vi.fn(async () => [
            { id: 'att_1', filename: 'old-shot.png', mimeType: 'image/png', kind: 'FILE' },
          ]),
          findFirst: vi.fn(async () => ({
            id: 'att_1',
            filename: 'old-shot.png',
            mimeType: 'image/png',
            kind: 'FILE',
            storageKey: '2026-01-01/missing.png',
            messageId: 'msg_1',
            deliverable: null,
            createdAt: new Date(),
          })),
        },
      } as unknown as PrismaService;
      const artifacts = {
        get: vi.fn(async () => null),
      } as unknown as ArtifactStore;

      const service = new AttachmentsService(prisma, {} as never, artifacts);
      const result = await service.forModel('user_1', 'bot_1', 'msg_1', true);
      expect(result).toEqual([
        {
          filename: 'old-shot.png',
          mimeType: 'image/png',
          kind: 'FILE',
          unavailable: true,
        },
      ]);
    });

    it('renders a clear unavailable text stub in providerContext instead of claiming Vision is disabled', async () => {
      const middleware = providerContext(
        {
          model: { userId: 'u1', modelRef: 'm1' },
          botId: 'b1',
          threadId: 't1',
          runId: 'r1',
          triggerMessageId: 'msg_1',
          instructions: { botPrompt: 'Hi' },
          tools: {},
          policy: {} as never,
        } as ExecutionRequest,
        { kind: 'anthropic', vision: true },
        async () =>
          new Map([
            [
              'msg_1',
              [
                {
                  filename: 'old-shot.png',
                  mimeType: 'image/png',
                  kind: 'FILE' as const,
                  unavailable: true,
                },
              ],
            ],
          ]),
      );

      const result = await middleware.onConfig!(
        { phase: 'step' } as never,
        {
          messages: [{ id: 'msg_1', role: 'user', content: 'Look at this screenshot' }],
        } as never,
      );

      const content = JSON.stringify(result?.providerMessages);
      expect(content).toContain('old-shot.png');
      expect(content).toContain('no longer available');
      expect(content).not.toContain('Vision is disabled');
    });
  });
});
