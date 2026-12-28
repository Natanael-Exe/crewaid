import { constants, deflateRawSync, deflateSync } from 'node:zlib';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';

import { extractPdfPages, renderPdfPages } from '../src/attachments/model-attachment-text.js';
import { makePdf, pdfLines } from './pdf-fixtures.js';

/** A one-page PDF of the given objects, numbered from 3: the page, then what it uses. */
function onePagePdf(objects: readonly (Buffer | string)[]): Buffer {
  const all = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    ...objects,
  ];
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  let length = parts[0]!.length;
  let xref = `xref\n0 ${all.length + 1}\n0000000000 65535 f \n`;
  for (const [index, object] of all.entries()) {
    const body = Buffer.concat([
      Buffer.from(`${index + 1} 0 obj\n`, 'latin1'),
      typeof object === 'string' ? Buffer.from(object, 'latin1') : object,
      Buffer.from('\nendobj\n', 'latin1'),
    ]);
    xref += `${String(length).padStart(10, '0')} 00000 n \n`;
    parts.push(body);
    length += body.length;
  }
  xref += `trailer\n<< /Size ${all.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`;
  return Buffer.concat([...parts, Buffer.from(xref, 'latin1')]);
}

function pdfStream(dictionary: string, data: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(`<< ${dictionary} /Length ${data.length} >>\nstream\n`, 'latin1'),
    data,
    Buffer.from('\nendstream', 'latin1'),
  ]);
}

/** A page that is one picture, edge to edge. */
function picturePdf(picture: Buffer): Buffer {
  return onePagePdf([
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
      '/Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>',
    picture,
    pdfStream('', Buffer.from('q 612 0 0 792 0 0 cm /Im0 Do Q', 'latin1')),
  ]);
}

/** Minimal PDF with a 1-bit black CCITTFaxDecode Group 3 1D XObject covering the page. */
function makeCcittBlackPdf(): Buffer {
  // CCITT Group 3 1D (K=0, EncodedByteAlign=true, BlackIs1=false), 8x8 all-black:
  // Each row = white run 0 (00110101 = 0x35) + black run 8 (000101 + 00 pad = 0x14).
  // Under DeviceGray with BlackIs1=false, CCITT black bits decode to 0 (black).
  const faxRow = Buffer.from([0x35, 0x14]);
  return picturePdf(
    pdfStream(
      '/Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 1 ' +
        '/Filter /CCITTFaxDecode /DecodeParms << /K 0 /Columns 8 /Rows 8 /EncodedByteAlign true /BlackIs1 false >>',
      Buffer.concat(Array.from({ length: 8 }, () => faxRow)),
    ),
  );
}

/** A page whose drawing commands are a gigabyte of spaces, packed into about a megabyte. */
function inflatingPdf(): Buffer {
  // Compressed once and repeated: a full flush ends on a byte and needs nothing before it.
  const spaces = deflateRawSync(Buffer.alloc(1024 * 1024, ' '), {
    finishFlush: constants.Z_FULL_FLUSH,
  });
  return onePagePdf([
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>',
    pdfStream(
      '/Filter /FlateDecode',
      Buffer.concat([
        Buffer.from([0x78, 0x9c]),
        ...Array.from({ length: 1024 }, () => spaces),
        Buffer.from([0x03, 0x00]),
      ]),
    ),
  ]);
}

async function middlePixel(jpeg: Uint8Array): Promise<number[]> {
  const image = await loadImage(Buffer.from(jpeg));
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0);
  const x = Math.floor(image.width / 2);
  const y = Math.floor(image.height / 2);
  return [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)];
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
    for (const channel of await middlePixel(page!.jpeg)) expect(channel).toBeLessThan(32);
  });

  it('leaves out a picture too large to unpack, and draws the rest of the page', async () => {
    // Black, and about 20 kB on disk.
    const side = 12_000;
    const picture = pdfStream(
      `/Type /XObject /Subtype /Image /Width ${side} /Height ${side} ` +
        '/ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /FlateDecode',
      deflateSync(Buffer.alloc((side / 8) * side)),
    );
    const [page] = await renderPdfPages(picturePdf(picture), [1]);
    expect(await middlePixel(page!.jpeg)).toEqual([255, 255, 255]);
  });

  it('stops a PDF that unpacks to more memory than reading one may take', async () => {
    const pdf = inflatingPdf();
    expect(pdf.length).toBeLessThan(2 * 1024 * 1024);
    await expect(renderPdfPages(pdf, [1])).rejects.toThrow(
      'PDF page rendering took too much memory',
    );
    await expect(extractPdfPages(pdf)).rejects.toThrow('PDF text extraction took too much memory');
    // Two workers each unpack hundreds of megabytes, which a busy machine does slowly.
  }, 40_000);

  it('rejects promptly when aborted by the caller signal', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(
      renderPdfPages(makePdf(['0 0 1 rg 0 0 100 100 re f']), [1], controller.signal),
    ).rejects.toThrow(/aborted|cancelled/i);
  });
});
