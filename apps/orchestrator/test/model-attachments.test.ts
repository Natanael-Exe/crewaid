import { Readable } from 'node:stream';
import { PayloadTooLargeException, UnsupportedMediaTypeException } from '@nestjs/common';
import { ATTACHMENT_MAX_BYTES } from '@crewaid/shared';
import { describe, expect, it, vi } from 'vitest';

import type { ExecutionRequest } from '../src/agent/execution/execution-backend.port.js';
import {
  claimedAttachmentLoader,
  providerContext,
} from '../src/agent/execution/provider-context.js';
import type { ArtifactStore } from '../src/attachments/artifact-store.js';
import { AttachmentsService } from '../src/attachments/attachments.service.js';
import {
  assemblePdfMarkdown,
  extractPdfPages,
  extractPdfText,
  MAX_ATTACHMENT_TEXT_CHARS,
} from '../src/attachments/model-attachment-text.js';

function makePdf(pageStreams: readonly string[]): Buffer {
  const objs: string[] = [];
  const kids: string[] = [];
  const nextId = (): number => objs.length + 1;
  const catalogId = nextId();
  objs.push('');
  const pagesId = nextId();
  objs.push('');
  const fontId = nextId();
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (const contentStream of pageStreams) {
    const contentId = nextId();
    objs.push(`<< /Length ${contentStream.length} >>\nstream\n${contentStream}\nendstream`);
    const pageId = nextId();
    objs.push(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    kids.push(`${pageId} 0 R`);
  }
  objs[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objs[pagesId - 1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objs.length; i += 1) {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i += 1) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function pdfLines(lines: readonly string[]): string {
  const escaped = (value: string): string => value.replace(/[\\()]/g, '\\$&');
  return (
    'BT /F1 12 Tf ' +
    lines.map((line, i) => `1 0 0 1 72 ${720 - (i % 50) * 12} Tm (${escaped(line)}) Tj`).join(' ') +
    ' ET'
  );
}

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
    const goodPdf = makePdf([pdfLines(['Quarterly summary']), '']);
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
      pagesWithoutText: 1,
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
