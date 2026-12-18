import { loadImage } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';

import { renderPdfPages } from '../src/attachments/model-attachment-text.js';
import { makePdf, pdfLines } from './pdf-fixtures.js';

describe('renderPdfPages', () => {
  it('renders the requested textless pages to 1280px-wide JPEGs', async () => {
    const pdf = makePdf([
      pdfLines(['Text']),
      '0 0 1 rg 72 600 200 100 re f',
      '0 1 0 rg 72 72 100 100 re f',
    ]);
    const out = await renderPdfPages(pdf, [3, 2, 9]);
    expect(out.map((page) => page.page)).toEqual([2, 3]);
    for (const { jpeg } of out) {
      expect([...jpeg.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
      expect((await loadImage(Buffer.from(jpeg))).width).toBe(1280);
    }
  });

  it('scales a very tall page down to 4096px high', async () => {
    const tall = makePdf(['0 0 1 rg 0 0 100 100 re f'], { mediaBox: [0, 0, 612, 20000] });
    const [page] = await renderPdfPages(tall, [1]);
    const image = await loadImage(Buffer.from(page!.jpeg));
    expect(image.height).toBe(4096);
    expect(image.width).toBeLessThan(1280);
  });
});
