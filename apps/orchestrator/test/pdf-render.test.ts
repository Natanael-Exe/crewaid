import { createCanvas, loadImage } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';

import { renderPdfPages } from '../src/attachments/model-attachment-text.js';
import { makePdf, pdfLines } from './pdf-fixtures.js';

/** Minimal PDF with a 1-bit black CCITTFaxDecode Group 3 1D XObject covering the page. */
function makeCcittBlackPdf(): Buffer {
  // CCITT Group 3 1D (K=0, EncodedByteAlign=true, BlackIs1=false), 8x8 all-black:
  // Each row = white run 0 (00110101 = 0x35) + black run 8 (000101 + 00 pad = 0x14).
  // Under DeviceGray with BlackIs1=false, CCITT black bits decode to 0 (black).
  const faxRow = Buffer.from([0x35, 0x14]);
  const faxBytes = Buffer.concat(Array.from({ length: 8 }, () => faxRow));
  const content = 'q 612 0 0 792 0 0 cm /Im0 Do Q';
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets: number[] = [0];
  let len = parts[0]!.length;
  const pushObj = (id: number, body: Buffer | string) => {
    offsets[id] = len;
    const head = Buffer.from(`${id} 0 obj\n`, 'latin1');
    const tail = Buffer.from('\nendobj\n', 'latin1');
    const mid = typeof body === 'string' ? Buffer.from(body, 'latin1') : body;
    parts.push(head, mid, tail);
    len += head.length + mid.length + tail.length;
  };
  pushObj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  pushObj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  pushObj(
    3,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
      '/Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>',
  );
  pushObj(
    4,
    Buffer.concat([
      Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 1 ` +
          `/Filter /CCITTFaxDecode /DecodeParms << /K 0 /Columns 8 /Rows 8 /EncodedByteAlign true /BlackIs1 false >> ` +
          `/Length ${faxBytes.length} >>\nstream\n`,
        'latin1',
      ),
      faxBytes,
      Buffer.from('\nendstream', 'latin1'),
    ]),
  );
  pushObj(5, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const xrefOffset = len;
  let xref = `xref\n0 6\n0000000000 65535 f \n`;
  for (let i = 1; i <= 5; i += 1) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}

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

  it('renders scanned CCITTFaxDecode image XObjects instead of blank white pages', async () => {
    const [page] = await renderPdfPages(makeCcittBlackPdf(), [1]);
    expect(page).toBeDefined();
    const image = await loadImage(Buffer.from(page!.jpeg));
    const canvas = createCanvas(image.width, image.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    const [r, g, b] = ctx.getImageData(
      Math.floor(image.width / 2),
      Math.floor(image.height / 2),
      1,
      1,
    ).data;
    expect(r).toBeLessThan(32);
    expect(g).toBeLessThan(32);
    expect(b).toBeLessThan(32);
  });

  it('rejects promptly when aborted by the caller signal', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(
      renderPdfPages(makePdf(['0 0 1 rg 0 0 100 100 re f']), [1], controller.signal),
    ).rejects.toThrow(/aborted|cancelled/i);
  });
});
