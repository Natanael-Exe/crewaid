import type { Readable } from 'node:stream';
import { Worker } from 'node:worker_threads';

export const MAX_ATTACHMENT_TEXT_CHARS = 16_000;
const PDF_EXTRACTION_TIMEOUT_MS = 8_000;
const PDF_WORKER_URL = new URL(
  import.meta.url.endsWith('.ts') ? './pdf-text-worker.ts' : './pdf-text-worker.js',
  import.meta.url,
);

const PDF_RENDER_TIMEOUT_MS = 30_000;
const PDF_RENDER_MAX_TIMEOUT_MS = 120_000;
const PDF_RENDER_MS_PER_PAGE = 4_000;
const PDF_RENDER_WORKER_URL = new URL(
  import.meta.url.endsWith('.ts') ? './pdf-render-worker.ts' : './pdf-render-worker.js',
  import.meta.url,
);
/** Rendered page width: legible slide text at a modest JPEG size. */
export const PDF_RENDER_WIDTH_PX = 1280;
/** Rendered page height cap; a taller page is scaled down whole. */
export const PDF_RENDER_MAX_HEIGHT_PX = 4096;
const PDF_RENDER_JPEG_QUALITY = 80;
/**
 * The most memory reading one PDF may take outside the worker's heap. An A4
 * page scanned in color at 600 dpi takes 220 MB.
 */
const PDF_MAX_BUFFER_BYTES = 512 * 1024 * 1024;
const PDF_MEMORY_CHECK_MS = 100;

const TEXT_MIME_TYPES = new Set(['text/plain', 'text/markdown', 'text/csv', 'application/json']);

export interface AttachmentText {
  readonly text: string;
  readonly truncated: boolean;
  readonly pagesWithoutText?: number;
  /** Pages without a text layer that a vision model transcribed from an image. */
  readonly pagesRead?: readonly number[];
  /** Pages without a text layer past the per-file limit on image reading. */
  readonly pagesOverLimit?: readonly number[];
  /** Pages without a text layer whose image could not be read this time. */
  readonly pagesFailed?: readonly number[];
  /** Pages without a text layer left unread because no model available can see images. */
  readonly pagesNoVision?: readonly number[];
}

/** One PDF page's extracted text. */
export interface PdfPageText {
  readonly page: number;
  readonly text: string;
}

/** One PDF page rendered to a JPEG. */
export interface RenderedPdfPage {
  readonly page: number;
  readonly jpeg: Uint8Array;
}

/** A PDF's text pages, the pages with no text layer, and whether reading stopped early. */
export interface PdfPages {
  readonly pages: readonly PdfPageText[];
  readonly textless: readonly number[];
  readonly truncated: boolean;
}

export function isTextAttachment(mimeType: string): boolean {
  return mimeType === 'application/pdf' || TEXT_MIME_TYPES.has(mimeType);
}

export async function readAttachmentText(stream: Readable): Promise<AttachmentText> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of stream as AsyncIterable<Uint8Array>) {
    text += decoder.decode(chunk, { stream: true });
    if (text.length > MAX_ATTACHMENT_TEXT_CHARS) return limitText(text);
  }
  return limitText(text + decoder.decode());
}

function limitText(text: string): AttachmentText {
  return {
    text: text.slice(0, MAX_ATTACHMENT_TEXT_CHARS).replace(/[\uD800-\uDBFF]$/u, ''),
    truncated: text.length > MAX_ATTACHMENT_TEXT_CHARS,
  };
}

export async function extractPdfText(data: Uint8Array): Promise<AttachmentText> {
  return assemblePdfMarkdown(await extractPdfPages(data));
}

/**
 * The pages as one Markdown document: every text page and every page in
 * `read`, in page order, each under `## Page N`.
 *
 * Cut at MAX_ATTACHMENT_TEXT_CHARS by whole sections; the first section that
 * does not fit keeps as much of its body as fits, and is dropped entirely when
 * not even its heading and one character would, so the text never ends on a
 * heading with nothing under it.
 */
export function assemblePdfMarkdown(
  pages: PdfPages,
  read: ReadonlyMap<number, string> = new Map(),
): AttachmentText {
  const bodies = new Map<number, string>(read);
  for (const { page, text } of pages.pages) bodies.set(page, text);
  const order = [...bodies.keys()].sort((a, b) => a - b);
  let text = '';
  let truncated = pages.truncated;
  for (const page of order) {
    const heading = `${text === '' ? '' : '\n\n'}## Page ${page}\n\n`;
    const body = bodies.get(page) ?? '';
    const room = MAX_ATTACHMENT_TEXT_CHARS - text.length - heading.length;
    if (body.length <= room) {
      text += heading + body;
      continue;
    }
    if (room > 0) text += heading + body.slice(0, room).replace(/[\uD800-\uDBFF]$/u, '');
    truncated = true;
    break;
  }
  return { text, truncated, pagesWithoutText: pages.textless.length };
}

/**
 * Runs one PDF job in its own worker, which bounds what a hostile or huge file
 * can cost: it never blocks the event loop, and it ends on a timeout, on
 * cancellation, or when it takes too much memory.
 *
 * The worker's heap limit does not see that memory. pdf.js unpacks streams and
 * pictures into buffers outside the heap, and a megabyte of PDF can unpack to
 * gigabytes, so the buffers are measured from here while the worker runs.
 */
async function runPdfWorker<T>(
  url: URL,
  job: { readonly bytes: Uint8Array<ArrayBuffer> } & Readonly<Record<string, unknown>>,
  what: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<T> {
  const worker = new Worker(url, {
    workerData: job,
    transferList: [job.bytes.buffer],
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 128 },
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let watch: ReturnType<typeof setInterval> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error(`${what} timed out`)), timeoutMs);
      let measuring = false;
      watch = setInterval(() => {
        if (measuring) return;
        measuring = true;
        worker
          .getHeapStatistics()
          .then(
            ({ external_memory: bytes }) => {
              if (bytes > PDF_MAX_BUFFER_BYTES) reject(new Error(`${what} took too much memory`));
            },
            // Not started yet, or already gone; its own events say which.
            () => undefined,
          )
          .finally(() => {
            measuring = false;
          });
      }, PDF_MEMORY_CHECK_MS);
      if (signal !== undefined) {
        onAbort = () => reject(new Error(`${what} aborted`));
        signal.addEventListener('abort', onAbort, { once: true });
      }
      worker.once('message', resolve);
      // Keep an error listener attached until termination so a late error cannot go uncaught.
      worker.on('error', reject);
      worker.once('exit', () => reject(new Error(`${what} ended without a result`)));
    });
  } finally {
    clearTimeout(timeout);
    clearInterval(watch);
    if (signal !== undefined && onAbort !== undefined) signal.removeEventListener('abort', onAbort);
    await worker.terminate();
  }
}

export async function extractPdfPages(data: Uint8Array, signal?: AbortSignal): Promise<PdfPages> {
  if (signal?.aborted) throw new Error('PDF text extraction aborted');
  return runPdfWorker<PdfPages>(
    PDF_WORKER_URL,
    { bytes: Uint8Array.from(data), maxChars: MAX_ATTACHMENT_TEXT_CHARS },
    'PDF text extraction',
    PDF_EXTRACTION_TIMEOUT_MS,
    signal,
  );
}

/** JPEGs of the listed pages that exist, in page order. */
export async function renderPdfPages(
  data: Uint8Array,
  pages: readonly number[],
  signal?: AbortSignal,
): Promise<RenderedPdfPage[]> {
  if (signal?.aborted) throw new Error('PDF page rendering aborted');
  return runPdfWorker<RenderedPdfPage[]>(
    PDF_RENDER_WORKER_URL,
    {
      bytes: Uint8Array.from(data),
      pages: [...pages],
      widthPx: PDF_RENDER_WIDTH_PX,
      maxHeightPx: PDF_RENDER_MAX_HEIGHT_PX,
      quality: PDF_RENDER_JPEG_QUALITY,
    },
    'PDF page rendering',
    Math.min(
      PDF_RENDER_MAX_TIMEOUT_MS,
      Math.max(PDF_RENDER_TIMEOUT_MS, pages.length * PDF_RENDER_MS_PER_PAGE),
    ),
    signal,
  );
}
