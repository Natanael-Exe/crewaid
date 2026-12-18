import type { RenderedPdfPage } from './model-attachment-text.js';

/** Turns one rendered PDF page into Markdown. */
export interface PdfPageReader {
  read(page: RenderedPdfPage, signal: AbortSignal): Promise<string>;
}

/**
 * The reader a turn can offer, resolved only when a PDF actually has pages
 * without text: most turns carry no such PDF and must not resolve a model for it.
 */
export type PdfReaderSource = () => Promise<PdfPageReader | null>;

const PDF_READ_CONCURRENCY = 4;
const PDF_PAGE_TIMEOUT_MS = 60_000;

function timedOut(signal: AbortSignal): Promise<never> {
  if (signal.aborted) {
    return Promise.reject(new Error('page read aborted'));
  }
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('page read timed out')), {
      once: true,
    });
  });
}

/**
 * Every page read, a few at a time, each under its own deadline. A page whose
 * call fails or overruns is reported, not thrown: the other pages still count.
 * The deadline is raced as well as passed down, so a reader that ignores the
 * signal still cannot hold the turn.
 */
export async function readPdfPages(
  reader: PdfPageReader,
  pages: readonly RenderedPdfPage[],
  options: {
    readonly concurrency?: number;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly onPageError?: (page: number, error: unknown) => void;
  } = {},
): Promise<{ readonly read: Map<number, string>; readonly failed: number[] }> {
  const concurrency = Math.max(1, options.concurrency ?? PDF_READ_CONCURRENCY);
  const timeoutMs = options.timeoutMs ?? PDF_PAGE_TIMEOUT_MS;
  const read = new Map<number, string>();
  const failed: number[] = [];
  let next = 0;
  const work = async (): Promise<void> => {
    for (let index = next++; index < pages.length; index = next++) {
      const page = pages[index];
      if (page === undefined) continue;
      if (options.signal?.aborted) {
        failed.push(page.page);
        continue;
      }
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal =
        options.signal === undefined ? timeout : AbortSignal.any([timeout, options.signal]);
      try {
        read.set(page.page, await Promise.race([reader.read(page, signal), timedOut(signal)]));
      } catch (error: unknown) {
        options.onPageError?.(page.page, error);
        failed.push(page.page);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, pages.length) }, work));
  return { read, failed };
}
