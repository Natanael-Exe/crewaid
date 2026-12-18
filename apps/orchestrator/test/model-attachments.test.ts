import { Readable } from 'node:stream';
import { PayloadTooLargeException, UnsupportedMediaTypeException } from '@nestjs/common';
import { ATTACHMENT_MAX_BYTES } from '@crewaid/shared';
import { describe, expect, it, vi } from 'vitest';

import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';
import {
  claimedAttachmentLoader,
  formatPageList,
  providerContext,
  type ClaimedAttachmentLoader,
} from '../src/agent/execution/provider-context.js';
import type { ArtifactStore } from '../src/attachments/artifact-store.js';
import { AttachmentsService } from '../src/attachments/attachments.service.js';
import type { AttachmentText } from '../src/attachments/model-attachment-text.js';
import {
  assemblePdfMarkdown,
  extractPdfPages,
  extractPdfText,
  MAX_ATTACHMENT_TEXT_CHARS,
} from '../src/attachments/model-attachment-text.js';
import type { PdfReaderSource } from '../src/attachments/pdf-page-reader.js';
import { makePdf, pdfLines } from './pdf-fixtures.js';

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

  it('omits older text attachments beyond the three-file hydration cap', async () => {
    const rows = ['a1', 'a2', 'a3', 'a4'].map((id, i) => ({
      id,
      messageId: `m${i + 1}`,
      storageKey: `${id}.txt`,
      filename: `${id}.txt`,
      mimeType: 'text/plain',
      kind: 'FILE',
    }));
    const open = vi.fn(async (key: string) => Readable.from([Buffer.from(`content:${key}`)]));
    const service = new AttachmentsService(
      { attachment: { findMany: vi.fn(async () => rows) } } as never,
      {} as never,
      { kind: 'r2', open, get: vi.fn(), put: vi.fn(), delete: vi.fn() },
    );

    const loaded = await service.forModelBatch('owner-1', 'bot-1', ['m1', 'm2', 'm3', 'm4'], {
      includeImages: false,
    });

    expect(open).toHaveBeenCalledTimes(3);
    expect(loaded.get('m1')?.[0]).toEqual({
      filename: 'a1.txt',
      mimeType: 'text/plain',
      kind: 'FILE',
      omitted: true,
    });
    expect(loaded.get('m4')?.[0]?.text).toEqual({ text: 'content:a4.txt', truncated: false });
  });

  it('caches extracted PDF text by storageKey across turns and logs corrupt PDF failures', async () => {
    const goodPdf = makePdf([pdfLines(['Quarterly summary'])]);
    const badPdf = Buffer.from('not a real pdf');
    const get = vi.fn(async (key: string) => (key === 'good.pdf' ? goodPdf : badPdf));
    const service = new AttachmentsService(
      {
        attachment: {
          findMany: vi.fn(async () => [
            {
              id: 'pdf-1',
              messageId: 'm1',
              storageKey: 'good.pdf',
              filename: 'report.pdf',
              mimeType: 'application/pdf',
              kind: 'FILE',
            },
            {
              id: 'pdf-2',
              messageId: 'm1',
              storageKey: 'bad.pdf',
              filename: 'corrupt.pdf',
              mimeType: 'application/pdf',
              kind: 'FILE',
            },
          ]),
          findFirst: vi.fn(async () => ({ id: 'pdf-1' })),
        },
      } as never,
      {} as never,
      { kind: 'r2', get, open: vi.fn(), put: vi.fn(), delete: vi.fn() },
    );
    const warn = vi.spyOn(
      (service as unknown as { logger: { warn: (msg: string) => void } }).logger,
      'warn',
    );

    const first = await service.forModelBatch('owner-1', 'bot-1', ['m1'], { includeImages: false });
    const second = await service.forModelBatch('owner-1', 'bot-1', ['m1'], {
      includeImages: false,
    });

    expect(first.get('m1')?.[0]?.text).toEqual({
      text: '## Page 1\n\nQuarterly summary',
      truncated: false,
      pagesWithoutText: 0,
    });
    expect(first.get('m1')?.[1]).toEqual({
      filename: 'corrupt.pdf',
      mimeType: 'application/pdf',
      kind: 'FILE',
      textExtractionFailed: true,
    });
    expect(second.get('m1')?.[0]?.text).toEqual(first.get('m1')?.[0]?.text);
    // good.pdf was cached after the first turn; bad.pdf was not cached.
    expect(get.mock.calls.filter(([key]) => key === 'good.pdf')).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/pdf-2:.+/));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('[object Object]'));
  });
});

describe('PDF pages read from images', () => {
  const PAINTED = '0 0 1 rg 72 600 200 100 re f';
  const deckPdf = makePdf([pdfLines(['Cover']), PAINTED]);

  /** A reader source that answers with `fn(page)` and records every page it was asked for. */
  function readerOf(fn: (page: number) => string): PdfReaderSource & { readonly calls: number[] } {
    const calls: number[] = [];
    const source: PdfReaderSource = async () => ({
      read: async ({ page }) => {
        calls.push(page);
        return fn(page);
      },
    });
    return Object.assign(source, { calls });
  }

  function serviceWith(
    files: Record<string, Buffer>,
    overrides: Partial<Pick<ArtifactStore, 'get' | 'put' | 'delete'>> = {},
  ) {
    const store: ArtifactStore = {
      kind: 'r2',
      get: vi.fn(async (key: string) => files[key] ?? null),
      put: vi.fn(async () => undefined),
      open: vi.fn(),
      delete: vi.fn(async () => undefined),
      ...overrides,
    };
    const rows = Object.keys(files)
      .filter((key) => key.endsWith('.pdf'))
      .map((key, index) => ({
        id: `pdf-${index}`,
        messageId: 'm1',
        storageKey: key,
        filename: key,
        mimeType: 'application/pdf',
        kind: 'FILE',
      }));
    const service = new AttachmentsService(
      {
        attachment: {
          findMany: vi.fn(async () => rows),
          findFirst: vi.fn(async () => ({ id: rows[0]?.id ?? 'pdf-0' })),
        },
        artifactDeletion: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      } as never,
      {} as never,
      store,
    );
    return { service, store };
  }

  const load = (service: AttachmentsService, pdfReader?: PdfReaderSource) =>
    service
      .forModelBatch('owner-1', 'bot-1', ['m1'], {
        includeImages: false,
        ...(pdfReader === undefined ? {} : { pdfReader }),
      })
      .then((out) => out.get('m1')?.[0]?.text);

  it('reads a textless page with the reader and saves the reading beside the file', async () => {
    const put = vi.fn(async () => undefined);
    const { service } = serviceWith({ 'deck.pdf': deckPdf }, { put });
    expect(
      await load(
        service,
        readerOf((page) => `# Slide ${page}`),
      ),
    ).toMatchObject({
      text: '## Page 1\n\nCover\n\n## Page 2\n\n# Slide 2',
      pagesRead: [2],
    });
    expect(put).toHaveBeenCalledWith(
      'deck.pdf.reading.json',
      expect.any(Buffer),
      'application/json',
    );
  });

  it('reuses a saved reading in a fresh service without calling the reader', async () => {
    const saved = Buffer.from(
      JSON.stringify({
        version: 1,
        text: '## Page 1\n\nCover\n\n## Page 2\n\n# Slide 2',
        truncated: false,
        pagesWithoutText: 1,
        pagesRead: [2],
      }),
    );
    const { service, store } = serviceWith({ 'deck.pdf': deckPdf, 'deck.pdf.reading.json': saved });
    const reader = readerOf(() => 'unused');
    expect(await load(service, reader)).toEqual({
      text: '## Page 1\n\nCover\n\n## Page 2\n\n# Slide 2',
      truncated: false,
      pagesWithoutText: 1,
      pagesRead: [2],
    });
    expect(reader.calls).toEqual([]);
    expect(store.get).not.toHaveBeenCalledWith('deck.pdf');
  });

  it('does not save when a page fails, and retries it next turn', async () => {
    const put = vi.fn(async () => undefined);
    const { service } = serviceWith({ 'deck.pdf': deckPdf }, { put });
    const reader = readerOf(() => {
      throw new Error('model error');
    });
    expect(await load(service, reader)).toMatchObject({ pagesFailed: [2] });
    expect(put).not.toHaveBeenCalled();
    await load(service, reader);
    expect(reader.calls).toEqual([2, 2]);
  });

  it('names textless pages as unreadable without a reader and saves nothing', async () => {
    const put = vi.fn(async () => undefined);
    const { service } = serviceWith({ 'deck.pdf': deckPdf }, { put });
    expect(await load(service)).toEqual({
      text: '## Page 1\n\nCover',
      truncated: false,
      pagesWithoutText: 1,
      pagesNoVision: [2],
    });
    expect(put).not.toHaveBeenCalled();
  });

  it('reads 30 textless pages and lists the rest as over the limit', async () => {
    const pages = Array.from({ length: 31 }, () => PAINTED);
    const { service } = serviceWith({ 'deck.pdf': makePdf(pages) });
    const reader = readerOf((page) => `p${page}`);
    const text = await load(service, reader);
    expect(text?.pagesRead).toEqual(Array.from({ length: 30 }, (_, index) => index + 1));
    expect(text?.pagesOverLimit).toEqual([31]);
    expect(reader.calls).toHaveLength(30);
  }, 20_000);

  it('transcribes each page once when two turns load the same PDF together', async () => {
    const { service } = serviceWith({ 'deck.pdf': deckPdf });
    const reader = readerOf((page) => `# Slide ${page}`);
    const [first, second] = await Promise.all([load(service, reader), load(service, reader)]);
    expect(first).toEqual(second);
    expect(reader.calls).toEqual([2]);
  });

  it('rebuilds a corrupt or older-version saved reading', async () => {
    for (const saved of [
      Buffer.from('not json'),
      Buffer.from(
        JSON.stringify({ version: 0, text: 'old', truncated: false, pagesWithoutText: 1 }),
      ),
    ]) {
      const put = vi.fn(async () => undefined);
      const { service } = serviceWith(
        { 'deck.pdf': deckPdf, 'deck.pdf.reading.json': saved },
        { put },
      );
      const reader = readerOf((page) => `# Slide ${page}`);
      expect(await load(service, reader)).toMatchObject({ pagesRead: [2] });
      expect(reader.calls).toEqual([2]);
      expect(put).toHaveBeenCalledWith(
        'deck.pdf.reading.json',
        expect.any(Buffer),
        'application/json',
      );
    }
  });

  it('deletes the saved reading with the file', async () => {
    const { service, store } = serviceWith({ 'deck.pdf': deckPdf });
    await service.removeStoredFiles(['deck.pdf']);
    expect(store.delete).toHaveBeenCalledWith('deck.pdf');
    expect(store.delete).toHaveBeenCalledWith('deck.pdf.reading.json');
  });

  it('does not coalesce a vision-enabled PDF read onto an in-flight non-vision read', async () => {
    let releaseGet!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    const get = vi.fn(async (key: string) => {
      if (key === 'deck.pdf') await gate;
      return key === 'deck.pdf' ? deckPdf : null;
    });
    const { service } = serviceWith({ 'deck.pdf': deckPdf }, { get });
    const reader = readerOf((page) => `# Slide ${page}`);
    const withoutVision = load(service);
    const withVision = load(service, reader);
    releaseGet();
    const [blind, seen] = await Promise.all([withoutVision, withVision]);
    expect(blind?.pagesNoVision).toEqual([2]);
    expect(seen?.pagesRead).toEqual([2]);
  });

  it('starts no conversion for a turn that is already cancelled', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const { service, store } = serviceWith({ 'deck.pdf': deckPdf });
      const read = service.forModelBatch('owner', 'bot', ['m1'], {
        includeImages: false,
        pdfReader: readerOf((page) => `# Slide ${page}`),
        signal: AbortSignal.abort(),
      });
      expect((await read).get('m1')?.[0]?.textExtractionFailed).toBe(true);
      expect(store.get).not.toHaveBeenCalled();
      // Node reports an unhandled rejection only after the microtask queue drains.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('reads afresh for a turn that starts while a cancelled read is winding down', async () => {
    let releaseFirst!: () => void;
    const firstRead = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let reads = 0;
    const get = vi.fn(async (key: string) => {
      if (key !== 'deck.pdf') return null;
      reads += 1;
      if (reads === 1) await firstRead;
      return deckPdf;
    });
    const { service } = serviceWith({ 'deck.pdf': deckPdf }, { get });
    const reader = readerOf((page) => `# Slide ${page}`);
    const stopped = new AbortController();
    const cancelled = service.forModelBatch('owner', 'bot', ['m1'], {
      includeImages: false,
      pdfReader: reader,
      signal: stopped.signal,
    });
    await vi.waitFor(() => expect(reads).toBe(1));
    stopped.abort();
    const resent = load(service, reader);
    releaseFirst();
    expect((await cancelled).get('m1')?.[0]?.textExtractionFailed).toBe(true);
    expect((await resent)?.pagesRead).toEqual([2]);
  });

  it('does not persist a sidecar reading if the attachment row was deleted mid-conversion', async () => {
    const put = vi.fn(async () => undefined);
    const store: ArtifactStore = {
      kind: 'r2',
      get: vi.fn(async (key: string) => (key === 'deck.pdf' ? deckPdf : null)),
      put,
      open: vi.fn(),
      delete: vi.fn(async () => undefined),
    };
    const findFirst = vi.fn(async () => null);
    const service = new AttachmentsService(
      {
        attachment: {
          findMany: vi.fn(async () => [
            {
              id: 'pdf-0',
              messageId: 'm1',
              storageKey: 'deck.pdf',
              filename: 'deck.pdf',
              mimeType: 'application/pdf',
              kind: 'FILE',
            },
          ]),
          findFirst,
        },
        artifactDeletion: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      } as never,
      {} as never,
      store,
    );
    const text = await load(
      service,
      readerOf(() => '# Slide 2'),
    );
    expect(text?.pagesRead).toEqual([2]);
    expect(findFirst).toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });
});

describe('what the model is told about pages read from images', () => {
  const request = { model: { userId: 'owner-1' }, botId: 'bot-1', tools: {} } as ExecutionRequest;

  async function contentFor(text: AttachmentText): Promise<string> {
    const load: ClaimedAttachmentLoader = async () =>
      new Map([
        ['m1', [{ filename: 'deck.pdf', mimeType: 'application/pdf', kind: 'FILE', text }]],
      ]);
    const middleware = providerContext(request, { kind: 'anthropic', vision: true }, load);
    const messages = [{ id: 'm1', role: 'user', content: 'Read this' }];
    const result = await middleware.onConfig!({ phase: 'step' } as never, { messages } as never);
    const content = result?.providerMessages?.[0]?.content;
    const part = Array.isArray(content) ? content[1] : undefined;
    return part?.type === 'text' ? part.content : '';
  }

  it('formats page lists with ranges', () => {
    expect(formatPageList([2])).toBe('2');
    expect(formatPageList([2, 5, 6, 7, 9])).toBe('2, 5–7, 9');
  });

  it('tells the model which pages were read from images and which were not', async () => {
    const sent = await contentFor({
      text: '## Page 2\n\n# Team',
      truncated: false,
      pagesWithoutText: 3,
      pagesRead: [2],
      pagesFailed: [4, 5],
    });
    expect(sent).toContain('Page 2 was read from a page image.');
    expect(sent).toContain('Pages 4–5 are images that could not be read.');
    expect(sent).not.toContain('had no extractable text');
  });

  it('names pages over the limit and pages no model could see', async () => {
    const over = await contentFor({
      text: '## Page 1\n\nCover',
      truncated: false,
      pagesWithoutText: 12,
      pagesRead: [2, 3],
      pagesOverLimit: [31, 32, 33],
    });
    expect(over).toContain('Pages 2–3 were read from page images.');
    expect(over).toContain('Pages 31–33 are images and were not read (limit 30 per file).');
    const blind = await contentFor({
      text: '',
      truncated: false,
      pagesWithoutText: 12,
      pagesNoVision: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    });
    expect(blind).toContain(
      '12 pages are images and no model available to you can see images, so they were not read.',
    );
    const one = await contentFor({
      text: '## Page 1\n\nCover',
      truncated: false,
      pagesWithoutText: 1,
      pagesNoVision: [2],
    });
    expect(one).toContain(
      '1 page is an image and no model available to you can see images, so it was not read.',
    );
  });

  it('passes the turn’s PDF reader through providerContext to the attachment loader', async () => {
    const load = vi.fn<ClaimedAttachmentLoader>(async () => new Map());
    const pdfReader = async () => null;
    const middleware = providerContext(
      request,
      { kind: 'anthropic', vision: true, pdfReader },
      load,
    );
    await middleware.onConfig!(
      { phase: 'step' } as never,
      { messages: [{ id: 'm1', role: 'user', content: 'hi' }] } as never,
    );
    expect(load).toHaveBeenCalledWith(request, ['m1'], true, pdfReader);
  });

  it('hands the PDF reader from the loader to forModelBatch', async () => {
    const forModelBatch = vi.fn(async () => new Map());
    const pdfReader = async () => null;
    await claimedAttachmentLoader({ forModelBatch } as never)(request, ['m1'], false, pdfReader);
    expect(forModelBatch).toHaveBeenCalledWith('owner-1', 'bot-1', ['m1'], {
      includeImages: false,
      pdfReader,
    });
  });
});

describe('a conversation file read for its bot', () => {
  function storeWith(get: ArtifactStore['get']): ArtifactStore {
    return { kind: 'r2', get, put: vi.fn(), open: vi.fn(), delete: vi.fn() };
  }
  const scope = { message: { conversation: { botId: 'bot-1', bot: { userId: 'owner-1' } } } };

  it('finds the newest same-named file only in this owner’s conversation with this bot', async () => {
    const findFirst = vi.fn(async () => ({
      id: 'att-2',
      filename: 'deck.pdf',
      mimeType: 'application/pdf',
      storageKey: 'k2',
    }));
    const get = vi.fn(async (key: string) => (key === 'k2' ? Buffer.from('%PDF') : null));
    const service = new AttachmentsService(
      { attachment: { findFirst, findMany: vi.fn() } } as never,
      {} as never,
      storeWith(get),
    );
    expect(await service.readForBot('owner-1', 'bot-1', 'deck.pdf')).toEqual({
      kind: 'found',
      id: 'att-2',
      filename: 'deck.pdf',
      mimeType: 'application/pdf',
      data: Buffer.from('%PDF'),
    });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { filename: 'deck.pdf', kind: { not: 'VOICE_NOTE' }, ...scope },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
    );
  });

  it('lists up to ten distinct names when no file has that name', async () => {
    const names = ['a', 'b', 'a', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'].map((n) => ({
      filename: `${n}.pdf`,
    }));
    const findMany = vi.fn(async () => names);
    const get = vi.fn(async () => null);
    const service = new AttachmentsService(
      { attachment: { findFirst: vi.fn(async () => null), findMany } } as never,
      {} as never,
      storeWith(get),
    );
    expect(await service.readForBot('owner-1', 'bot-1', 'deck.pdf')).toEqual({
      kind: 'missing',
      available: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].map((n) => `${n}.pdf`),
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { kind: { not: 'VOICE_NOTE' }, ...scope },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 50,
      }),
    );
    expect(get).not.toHaveBeenCalled();
  });

  it('reports a file whose bytes are gone', async () => {
    const findFirst = vi.fn(async () => ({
      id: 'att-2',
      filename: 'deck.pdf',
      mimeType: 'application/pdf',
      storageKey: 'k2',
    }));
    const service = new AttachmentsService(
      { attachment: { findFirst, findMany: vi.fn() } } as never,
      {} as never,
      storeWith(vi.fn(async () => null)),
    );
    expect(await service.readForBot('owner-1', 'bot-1', 'deck.pdf')).toEqual({
      kind: 'gone',
      filename: 'deck.pdf',
    });
  });

  it('names an image attachment so the bot can copy it to its computer', async () => {
    const bytes = Buffer.from([137, 80, 78, 71]);
    const load: ClaimedAttachmentLoader = async () =>
      new Map([
        ['m1', [{ filename: 'photo.png', mimeType: 'image/png', kind: 'FILE', data: bytes }]],
      ]);
    const request = { model: { userId: 'owner-1' }, botId: 'bot-1', tools: {} } as ExecutionRequest;
    const middleware = providerContext(request, { kind: 'anthropic', vision: true }, load);
    const messages = [{ id: 'm1', role: 'user', content: 'Look' }];
    const result = await middleware.onConfig!({ phase: 'step' } as never, { messages } as never);
    expect(result?.providerMessages?.[0]?.content).toEqual([
      { type: 'text', content: 'Look' },
      { type: 'text', content: 'Image attachment "photo.png".' },
      {
        type: 'image',
        source: { type: 'data', mimeType: 'image/png', value: bytes.toString('base64') },
      },
    ]);
  });
});

describe('extractPdfText worker extraction', () => {
  it('returns text pages and textless page numbers separately', async () => {
    const pdf = makePdf([pdfLines(['Page one']), '', pdfLines(['Page three'])]);
    expect(await extractPdfPages(pdf)).toEqual({
      pages: [
        { page: 1, text: 'Page one' },
        { page: 3, text: 'Page three' },
      ],
      textless: [2],
      truncated: false,
    });
  });

  it('interleaves read pages in page order under their headings', () => {
    const pages = { pages: [{ page: 1, text: 'Cover' }], textless: [2, 3], truncated: false };
    expect(
      assemblePdfMarkdown(
        pages,
        new Map([
          [3, '# Pricing'],
          [2, '# Team'],
        ]),
      ),
    ).toEqual({
      text: '## Page 1\n\nCover\n\n## Page 2\n\n# Team\n\n## Page 3\n\n# Pricing',
      truncated: false,
      pagesWithoutText: 2,
    });
  });

  it('cuts assembled Markdown at MAX_ATTACHMENT_TEXT_CHARS without a dangling heading', () => {
    const pages = {
      pages: [{ page: 1, text: 'a'.repeat(MAX_ATTACHMENT_TEXT_CHARS - 20) }],
      textless: [2, 3],
      truncated: false,
    };
    const out = assemblePdfMarkdown(
      pages,
      new Map([
        [2, 'b'.repeat(500)],
        [3, 'c'.repeat(500)],
      ]),
    );
    expect(out.text.length).toBeLessThanOrEqual(MAX_ATTACHMENT_TEXT_CHARS);
    expect(out.truncated).toBe(true);
    expect(out.text).not.toMatch(/## Page \d+\s*$/);
    expect(out.text).not.toContain('## Page 3');
  });

  it('formats multi-page PDFs as Markdown and counts scanned pages without text', async () => {
    const pdf = makePdf([pdfLines(['Page one']), '', pdfLines(['Page three'])]);
    const result = await extractPdfText(pdf);
    expect(result).toEqual({
      text: '## Page 1\n\nPage one\n\n## Page 3\n\nPage three',
      truncated: false,
      pagesWithoutText: 1,
    });
  });

  it('truncates mid-page past MAX_ATTACHMENT_TEXT_CHARS without failing cancellation', async () => {
    const longPage = pdfLines([...Array(350).fill('a'.repeat(49)), 'TAIL_BEYOND_LIMIT']);
    const result = await extractPdfText(makePdf([longPage]));
    expect(result.truncated).toBe(true);
    expect(result.text.length).toBeLessThanOrEqual(MAX_ATTACHMENT_TEXT_CHARS);
    expect(result.text.startsWith('## Page 1\n\n')).toBe(true);
    expect(result.text).not.toContain('TAIL_BEYOND_LIMIT');
  });

  it('keeps truncated accurate for exact-fit, trailing-whitespace truncation, and leading spaces', async () => {
    // 1) Exact 16,000 chars: "## Page 1\n\n" (11) + 319 * 50 ("a"*49 + "\n") + 39 = 16,000.
    const exact = makePdf([pdfLines([...Array(319).fill('a'.repeat(49)), 'a'.repeat(39)])]);
    const exactRes = await extractPdfText(exact);
    expect(exactRes.text.length).toBe(MAX_ATTACHMENT_TEXT_CHARS);
    expect(exactRes.truncated).toBe(false);

    // 2) Truncation landing on the line separator before the next item still reports truncated: true after trimEnd.
    const wsBoundary = makePdf([
      pdfLines([...Array(319).fill('a'.repeat(49)), 'a'.repeat(38), 'SECRET_TAIL']),
    ]);
    const wsRes = await extractPdfText(wsBoundary);
    expect(wsRes.truncated).toBe(true);
    expect(wsRes.text.length).toBeLessThan(MAX_ATTACHMENT_TEXT_CHARS);
    expect(wsRes.text).not.toContain('SECRET_TAIL');

    // 3) Leading whitespace items do not consume budget or miscount the page as scanned.
    const leadingSpaces = makePdf([pdfLines([...Array(500).fill('   '), 'VISIBLE_TEXT'])]);
    const spacesRes = await extractPdfText(leadingSpaces);
    expect(spacesRes).toEqual({
      text: '## Page 1\n\nVISIBLE_TEXT',
      truncated: false,
      pagesWithoutText: 0,
    });
  });

  it('never emits a dangling page heading when the page number adds a digit at the limit', async () => {
    // Pages 1..8: each is "## Page N\n\n" (11) + 1950 + "\n\n" (2) = 1963 chars (p1 has no leading \n\n -> 15,702).
    // Page 9: "\n\n## Page 9\n\n" (13) + 273 = 286 -> total 15,988. Remaining = 12, less than "\n\n## Page 10\n\n" (14).
    const pageBody = (len: number): string => {
      const lines: string[] = [];
      let rem = len;
      while (rem > 50) {
        lines.push('b'.repeat(49));
        rem -= 50;
      }
      if (rem > 0) lines.push('b'.repeat(rem));
      return pdfLines(lines);
    };
    const pages = [...Array(8).fill(pageBody(1950)), pageBody(273), pdfLines(['Page ten text'])];
    const result = await extractPdfText(makePdf(pages));
    expect(result.truncated).toBe(true);
    expect(result.text.length).toBeLessThanOrEqual(MAX_ATTACHMENT_TEXT_CHARS);
    expect(result.text).not.toContain('## Page 10');
  });
});

describe('AttachmentsService.store validation', () => {
  function makeStoreService() {
    const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: 'att-1',
      ...data,
    }));
    const reaper = {
      reapIfStale: vi.fn(async () => undefined),
      reserveUploadCapacity: vi.fn(
        async (_userId: string, _bytes: number, fn: (tx: unknown) => Promise<unknown>) =>
          fn({ attachment: { create } }),
      ),
    };
    const artifacts: ArtifactStore = {
      kind: 'r2',
      put: vi.fn(async () => undefined),
      get: vi.fn(),
      open: vi.fn(),
      delete: vi.fn(),
    };
    return { service: new AttachmentsService({} as never, reaper as never, artifacts), create };
  }

  it('rejects unsupported types with 415 and oversized files with 413', async () => {
    const { service } = makeStoreService();
    await expect(
      service.store(
        { userId: 'u1' },
        {
          originalname: 'malware.exe',
          mimetype: 'application/x-msdownload',
          buffer: Buffer.from('x'),
        },
      ),
    ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);

    await expect(
      service.store(
        { userId: 'u1' },
        {
          originalname: 'sheet.xls',
          mimetype: 'application/vnd.ms-excel',
          buffer: Buffer.from('x'),
        },
      ),
    ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);

    await expect(
      service.store(
        { userId: 'u1' },
        {
          originalname: 'big.txt',
          mimetype: 'text/plain',
          buffer: Buffer.alloc(ATTACHMENT_MAX_BYTES + 1, 0x61),
        },
      ),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);
  });

  it('accepts extension-inferred markdown, Windows CSV MIME alias, and non-Latin filenames cleanly', async () => {
    const { service } = makeStoreService();
    const md = await service.store(
      { userId: 'u1' },
      {
        originalname: 'notes.md',
        mimetype: 'application/octet-stream',
        buffer: Buffer.from('# hi'),
      },
    );
    expect(md.mimeType).toBe('text/markdown');

    const csv = await service.store(
      { userId: 'u1' },
      {
        originalname: 'sales.csv',
        mimetype: 'application/vnd.ms-excel',
        buffer: Buffer.from('a,b'),
      },
    );
    expect(csv.mimeType).toBe('text/csv');

    const nonLatin = await service.store(
      { userId: 'u1' },
      { originalname: 'レポート.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-') },
    );
    expect(nonLatin.filename).toBe('attachment.pdf');
  });
});
