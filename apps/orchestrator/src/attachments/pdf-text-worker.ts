import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { getDocument, VerbosityLevel, type PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { AttachmentText } from './model-attachment-text.js';

const MAX_PDF_PAGES = 100;

async function readPage(page: PDFPageProxy, limit: number): Promise<string> {
  // PDF.js types the stream without a chunk type, but its chunks use the
  // same items as getTextContent().
  type TextChunk = Pick<Awaited<ReturnType<PDFPageProxy['getTextContent']>>, 'items'>;
  const reader = (page.streamTextContent() as ReadableStream<TextChunk>).getReader();
  let text = '';
  try {
    while (text.length < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const item of value.items) {
        if (!('str' in item)) continue;
        text += item.str.slice(0, limit - text.length) + (item.hasEOL ? '\n' : ' ');
        if (text.length >= limit) break;
      }
    }
    return text.trim();
  } finally {
    await reader.cancel();
  }
}

async function extract(bytes: Uint8Array, maxChars: number): Promise<AttachmentText> {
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
    const pages: string[] = [];
    let length = 0;
    let pagesWithoutText = 0;
    const pageLimit = Math.min(doc.numPages, MAX_PDF_PAGES);
    for (let number = 1; number <= pageLimit; number += 1) {
      const page = await doc.getPage(number);
      const heading = `## Page ${number}\n\n`;
      const body = await readPage(page, maxChars + 1 - length - heading.length);
      page.cleanup();
      if (body === '') {
        pagesWithoutText += 1;
        continue;
      }
      const markdown = `${heading}${body}\n\n`;
      pages.push(markdown);
      length += markdown.length;
      if (length >= maxChars || maxChars - length <= heading.length) {
        return {
          text: pages
            .join('')
            .slice(0, maxChars)
            .replace(/[\uD800-\uDBFF]$/u, '')
            .trimEnd(),
          truncated: length > maxChars || number < doc.numPages,
          pagesWithoutText,
        };
      }
    }
    return {
      text: pages.join('').trimEnd(),
      truncated: pageLimit < doc.numPages,
      pagesWithoutText,
    };
  } finally {
    await task.destroy();
  }
}

const { bytes, maxChars } = workerData as { bytes: Uint8Array; maxChars: number };
parentPort?.postMessage(await extract(bytes, maxChars));
