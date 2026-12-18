import { z } from 'zod';

import {
  assemblePdfMarkdown,
  extractPdfPages,
  renderPdfPages,
  type AttachmentText,
} from './model-attachment-text.js';
import { readPdfPages, type PdfReaderSource } from './pdf-page-reader.js';

/** Bumped when the reading's shape or how it is made changes; older readings are rebuilt. */
export const PDF_READING_VERSION = 1;

/** Pages without text rendered and read per file; the rest are named to the bot as unread. */
export const MAX_PDF_IMAGE_PAGES = 30;

/** Where a PDF's reading is kept: beside the file, so it is found and deleted with it. */
export function pdfReadingKey(storageKey: string): string {
  return `${storageKey}.reading.json`;
}

const PageList = z.array(z.number().int().positive());
const StoredReading = z.object({
  version: z.literal(PDF_READING_VERSION),
  text: z.string(),
  truncated: z.boolean(),
  pagesWithoutText: z.number().int().nonnegative(),
  pagesRead: PageList.optional(),
  pagesOverLimit: PageList.optional(),
});

const ascending = (pages: Iterable<number>): number[] => [...pages].sort((a, b) => a - b);

/**
 * A PDF as Markdown: text pages extracted, pages without text rendered and
 * read by `source`'s model.
 *
 * `complete` says whether the result may be kept: every page that needed
 * reading was read (pages past the per-file limit are named, not attempted).
 * A page that failed, or no model that can see, leaves it incomplete so the
 * next turn tries again rather than inheriting the gap forever.
 */
export async function readPdf(
  data: Uint8Array,
  source: PdfReaderSource | undefined,
  options: {
    readonly signal?: AbortSignal;
    readonly onError?: (detail: string) => void;
  } = {},
): Promise<{ readonly text: AttachmentText; readonly complete: boolean }> {
  const pages = await extractPdfPages(data, options.signal);
  const wanted = pages.textless.slice(0, MAX_PDF_IMAGE_PAGES);
  const overLimit = pages.textless.slice(MAX_PDF_IMAGE_PAGES);
  if (wanted.length === 0) return { text: assemblePdfMarkdown(pages), complete: true };

  const reader = source === undefined ? null : await source();
  if (reader === null) {
    return {
      text: { ...assemblePdfMarkdown(pages), pagesNoVision: [...pages.textless] },
      complete: false,
    };
  }

  let read = new Map<number, string>();
  let failed: number[];
  try {
    const rendered = await renderPdfPages(data, wanted, options.signal);
    const result = await readPdfPages(reader, rendered, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      onPageError: (page, error) => {
        const detail = error instanceof Error ? error.message : String(error);
        options.onError?.(`page ${page} transcription failed: ${detail}`);
      },
    });
    read = result.read;
    const renderedPages = new Set(rendered.map((page) => page.page));
    failed = [...result.failed, ...wanted.filter((page) => !renderedPages.has(page))];
  } catch (error: unknown) {
    // Rendering itself failed (a platform without the canvas build, a page
    // the renderer cannot draw, or cancellation): every page it was asked for is unread.
    const detail = error instanceof Error ? error.message : String(error);
    options.onError?.(`PDF rendering failed: ${detail}`);
    failed = [...wanted];
  }
  const text: AttachmentText = {
    ...assemblePdfMarkdown(pages, read),
    ...(read.size > 0 ? { pagesRead: ascending(read.keys()) } : {}),
    ...(overLimit.length > 0 ? { pagesOverLimit: overLimit } : {}),
    ...(failed.length > 0 ? { pagesFailed: ascending(failed) } : {}),
  };
  return { text, complete: failed.length === 0 && options.signal?.aborted !== true };
}

/** The bytes a complete reading is kept as. */
export function serializeReading(text: AttachmentText): Buffer {
  return Buffer.from(
    JSON.stringify({
      version: PDF_READING_VERSION,
      text: text.text,
      truncated: text.truncated,
      pagesWithoutText: text.pagesWithoutText ?? 0,
      ...(text.pagesRead === undefined ? {} : { pagesRead: text.pagesRead }),
      ...(text.pagesOverLimit === undefined ? {} : { pagesOverLimit: text.pagesOverLimit }),
    }),
  );
}

/** A kept reading, or null when it is unreadable or from another version (rebuilt, never sent). */
export function parseStoredReading(bytes: Buffer): AttachmentText | null {
  let json: unknown;
  try {
    json = JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
  const parsed = StoredReading.safeParse(json);
  if (!parsed.success) return null;
  const { text, truncated, pagesWithoutText, pagesRead, pagesOverLimit } = parsed.data;
  return {
    text,
    truncated,
    pagesWithoutText,
    ...(pagesRead === undefined ? {} : { pagesRead }),
    ...(pagesOverLimit === undefined ? {} : { pagesOverLimit }),
  };
}
