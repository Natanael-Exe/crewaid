import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';

import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';
import {
  claimedAttachmentLoader,
  providerContext,
} from '../src/agent/execution/provider-context.js';
import type { ArtifactStore } from '../src/attachments/artifact-store.js';
import { AttachmentsService } from '../src/attachments/attachments.service.js';
import { MAX_ATTACHMENT_TEXT_CHARS } from '../src/attachments/model-attachment-text.js';

describe('claimed attachments used as model input', () => {
  it('reads image bytes only for the owner, message, and vision model', async () => {
    const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const findMany = vi.fn(
      ({
        where,
      }: {
        where: {
          messageId: string;
          message: { conversation: { botId: string; bot: { userId: string } } };
        };
      }) =>
        Promise.resolve(
          where.messageId === 'message-1' &&
            where.message.conversation.botId === 'bot-1' &&
            where.message.conversation.bot.userId === 'owner-1'
            ? [{ id: 'image-1', filename: 'image.png', mimeType: 'image/png' }]
            : [],
        ),
    );
    // The download path's ownership read, which `forModel` reuses before
    // asking the store for bytes.
    const findFirst = vi.fn(() =>
      Promise.resolve({
        id: 'image-1',
        storageKey: '2026-10-13/image-1-image.png',
        messageId: 'message-1',
        deliverable: null,
        createdAt: new Date(),
      }),
    );
    const get = vi.fn((key: string) =>
      Promise.resolve(key === '2026-10-13/image-1-image.png' ? bytes : null),
    );
    const store: ArtifactStore = {
      kind: 'r2',
      put: vi.fn(),
      get,
      open: vi.fn(),
      delete: vi.fn(),
    };
    const service = new AttachmentsService(
      { attachment: { findMany, findFirst } } as never,
      {} as never,
      store,
    );

    expect(await service.forModel('owner-1', 'bot-1', 'message-1', true)).toEqual([
      { filename: 'image.png', mimeType: 'image/png', data: bytes },
    ]);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'image-1' }) }),
    );
    expect(get).toHaveBeenCalledWith('2026-10-13/image-1-image.png');

    get.mockClear();
    expect(await service.forModel('owner-1', 'bot-1', 'message-1', false)).toEqual([
      { filename: 'image.png', mimeType: 'image/png' },
    ]);
    expect(get).not.toHaveBeenCalled();

    expect(await service.forModel('another-owner', 'bot-1', 'message-1', true)).toEqual([]);
    expect(await service.forModel('owner-1', 'another-bot', 'message-1', true)).toEqual([]);
    expect(await service.forModel('owner-1', 'bot-1', 'another-message', true)).toEqual([]);
    expect(get).not.toHaveBeenCalled();
  });

  it('passes readable text through to a non-vision model and marks truncated content', async () => {
    const paste = 'A pasted document — ' + 'x'.repeat(MAX_ATTACHMENT_TEXT_CHARS);
    const open = vi.fn(async () => Readable.from([Buffer.from(paste)]));
    const stored = {
      id: 'attachment-1',
      messageId: 'message-1',
      storageKey: 'pasted.txt',
      filename: 'Pasted text.txt',
      mimeType: 'text/plain',
      kind: 'FILE',
    };
    const findMany = vi.fn(async () => [stored]);
    const service = new AttachmentsService({ attachment: { findMany } } as never, {} as never, {
      kind: 'r2',
      open,
      get: vi.fn(),
      put: vi.fn(),
      delete: vi.fn(),
    });
    const request = { model: { userId: 'owner-1' }, botId: 'bot-1', tools: {} } as ExecutionRequest;
    const middleware = providerContext(
      request,
      { kind: 'anthropic', vision: false },
      claimedAttachmentLoader(service),
    );
    const messages = [{ id: 'message-1', role: 'user', content: '' }];
    const result = await middleware.onConfig!({ phase: 'step' } as never, { messages } as never);

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          messageId: { in: ['message-1'] },
          message: { conversation: { botId: 'bot-1', bot: { userId: 'owner-1' } } },
        },
      }),
    );
    expect(open).toHaveBeenCalledWith('pasted.txt');
    expect(result?.providerMessages?.[0]?.content).toEqual([
      { type: 'text', content: 'The user attached files.' },
      {
        type: 'text',
        content:
          'Attachment "Pasted text.txt" (text/plain). Only the beginning fits in the attachment context.\n\n' +
          paste.slice(0, MAX_ATTACHMENT_TEXT_CHARS),
      },
    ]);
    expect(messages[0]?.content).toBe('');
  });
});
