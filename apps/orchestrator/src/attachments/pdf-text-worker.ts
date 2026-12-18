import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { getDocument, VerbosityLevel, type PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PdfPages, PdfPageText } from './model-attachment-text.js';

const MAX_PDF_PAGES = 100;

async function readPage(
  page: PDFPageProxy,
  limit: number,
): Promise<{ readonly text: string; readonly truncated: boolean }> {
  // PDF.js types the stream without a chunk type, but its chunks use the
  // same items as getTextContent().
  type TextChunk = Pick<Awaited<ReturnType<PDFPageProxy['getTextContent']>>, 'items'>;
  const reader = (page.streamTextContent() as ReadableStream<TextChunk>).getReader();
  let text = '';
  let pendingSep = '';
  let finished = false;
  let truncated = false;
  try {
    while (!truncated) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      for (const item of value.items) {
        if (!('str' in item)) continue;
        if (item.str.trim() === '') {
          if (text.length > 0) {
            pendingSep = item.hasEOL ? '\n' : pendingSep || ' ';
          }
          continue;
        }
        const chunk = text.length === 0 ? item.str.trimStart() : item.str;
        if (text.length >= limit) {
          truncated = true;
          break;
        }
        const combined = (text.length > 0 ? pendingSep : '') + chunk;
        const remaining = limit - text.length;
        if (combined.length > remaining) {
          text += combined.slice(0, remaining);
          if (combined.slice(remaining).trim() !== '') {
            truncated = true;
            break;
          }
        } else {
          text += combined;
        }
        pendingSep = item.hasEOL ? '\n' : ' ';
      }
    }
    return {
      text: text.trimEnd().replace(/[\uD800-\uDBFF]$/u, ''),
      truncated,
    };
  } finally {
    // PDF.js asserts cancel(reason) receives an Error instance when the stream is still open.
    if (!finished) await reader.cancel(new Error('Reached attachment text limit'));
  }
}

/**
 * Each page's text, and the pages that have none.
 *
 * The page budget is counted as the assembled `## Page N` sections would use
 * it, so the parent never receives more text than it can send. Pages without
 * text are listed rather than skipped: they are the ones a vision model may
 * still be able to read from a rendered image.
 */
async function extract(bytes: Uint8Array, maxChars: number): Promise<PdfPages> {
  const pdfjs = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const task = getDocument({
    data: bytes,
    cMapUrl: join(pdfjs, 'cmaps/'),
    cMapPacked: true,
    standardFontDataUrl: join(pdfjs, 'standard_fonts/'),
    useWasm: false,
    verbosity: VerbosityLevel.ERRORS,
  });
  try {
    const doc = await task.promise;
    const pages: PdfPageText[] = [];
    const textless: number[] = [];
    let length = 0;
    let truncated = false;
    const pageLimit = Math.min(doc.numPages, MAX_PDF_PAGES);
    for (let number = 1; number <= pageLimit; number += 1) {
      const prefix = pages.length > 0 ? '\n\n' : '';
      const heading = `${prefix}## Page ${number}\n\n`;
      const remaining = maxChars - length - heading.length;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const page = await doc.getPage(number);
      const { text: body, truncated: pageTruncated } = await readPage(page, remaining);
      page.cleanup();
      if (body === '') {
        textless.push(number);
        continue;
      }
      pages.push({ page: number, text: body });
      length += heading.length + body.length;
      if (pageTruncated) {
        truncated = true;
        break;
      }
    }
    return { pages, textless, truncated: truncated || pageLimit < doc.numPages };
  } finally {
    await task.destroy();
  }
}

const { bytes, maxChars } = workerData as { bytes: Uint8Array; maxChars: number };
parentPort?.postMessage(await extract(bytes, maxChars));
