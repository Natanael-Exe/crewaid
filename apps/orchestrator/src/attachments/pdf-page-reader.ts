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
  options: { readonly concurrency?: number; readonly timeoutMs?: number } = {},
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
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        read.set(page.page, await Promise.race([reader.read(page, signal), timedOut(signal)]));
      } catch {
        failed.push(page.page);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, pages.length) }, work));
  return { read, failed };
}
