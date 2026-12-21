import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import { createCanvas } from '@napi-rs/canvas';
import { getDocument, VerbosityLevel } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { RenderedPdfPage } from './model-attachment-text.js';

interface RenderJob {
  readonly bytes: Uint8Array;
  readonly pages: readonly number[];
  readonly widthPx: number;
  readonly maxHeightPx: number;
  readonly quality: number;
}

/**
 * The largest picture inside a page that is drawn; a larger one is left out.
 * It is unpacked whole before the page is scaled down, at four bytes a pixel,
 * whatever it takes up on disk. An A4 page scanned at 600 dpi is 35 million.
 */
const MAX_PICTURE_PIXELS = 40_000_000;

/**
 * Pictures of the listed pages, for a model that can see but cannot take a PDF.
 *
 * Each page is scaled to the target width unless that would make it taller
 * than the height cap, in which case the whole page is scaled down to the cap:
 * a long receipt or infographic must not allocate a canvas tens of thousands of
 * pixels high.
 */
async function render(job: RenderJob): Promise<RenderedPdfPage[]> {
  const pdfjs = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const task = getDocument({
    data: job.bytes,
    cMapUrl: join(pdfjs, 'cmaps/'),
    cMapPacked: true,
    standardFontDataUrl: join(pdfjs, 'standard_fonts/'),
    // Scanned PDFs often embed CCITTFax, JBIG2, or JPEG 2000 XObjects; pdf.js
    // imports its JS fallback decoders relative to wasmUrl when useWasm is false.
    wasmUrl: pathToFileURL(join(pdfjs, 'wasm/')).href,
    useWasm: false,
    maxImageSize: MAX_PICTURE_PIXELS,
    verbosity: VerbosityLevel.ERRORS,
  });
  try {
    const doc = await task.promise;
    const wanted = [...new Set(job.pages)]
      .filter((page) => Number.isInteger(page) && page >= 1 && page <= doc.numPages)
      .sort((a, b) => a - b);
    const out: RenderedPdfPage[] = [];
    for (const number of wanted) {
      const page = await doc.getPage(number);
      try {
        const natural = page.getViewport({ scale: 1 });
        if (!(natural.width > 0) || !(natural.height > 0)) continue;
        const scale = Math.min(job.widthPx / natural.width, job.maxHeightPx / natural.height);
        const viewport = page.getViewport({ scale });
        const width = Math.max(1, Math.round(viewport.width));
        const height = Math.max(1, Math.round(viewport.height));
        const canvas = createCanvas(width, height);
        const context = canvas.getContext('2d');
        // JPEG has no alpha: paint the page white so transparent areas are not black.
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({
          canvas: null,
          // The napi canvas implements the 2D context pdf.js draws with. The
          // orchestrator compiles without the DOM library, so pdf.js's DOM
          // context type does not constrain this argument.
          canvasContext: context,
          viewport,
        }).promise;
        const jpeg = await canvas.encode('jpeg', job.quality);
        // A copy the worker owns outright, so its buffer can be transferred.
        out.push({ page: number, jpeg: Uint8Array.from(jpeg) });
      } catch {
        // Isolate a single corrupt page so the rest of the PDF still renders;
        // readPdf marks missing page numbers as failed.
      } finally {
        page.cleanup();
      }
    }
    return out;
  } finally {
    await task.destroy();
  }
}

const rendered = await render(workerData as RenderJob);
parentPort?.postMessage(
  rendered,
  rendered.map((page) => page.jpeg.buffer as ArrayBuffer),
);
