/** A minimal valid PDF whose pages draw the given content streams, for extraction tests. */
export function makePdf(
  pageStreams: readonly string[],
  { mediaBox = [0, 0, 612, 792] }: { readonly mediaBox?: readonly number[] } = {},
): Buffer {
  const objs: string[] = [];
  const kids: string[] = [];
  const nextId = (): number => objs.length + 1;
  const catalogId = nextId();
  objs.push('');
  const pagesId = nextId();
  objs.push('');
  const fontId = nextId();
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (const contentStream of pageStreams) {
    const contentId = nextId();
    objs.push(`<< /Length ${contentStream.length} >>\nstream\n${contentStream}\nendstream`);
    const pageId = nextId();
    objs.push(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [${mediaBox.join(' ')}] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    kids.push(`${pageId} 0 R`);
  }
  objs[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objs[pagesId - 1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objs.length; i += 1) {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i += 1) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** A text content stream with one Helvetica line per entry. */
export function pdfLines(lines: readonly string[]): string {
  const escaped = (value: string): string => value.replace(/[\\()]/g, '\\$&');
  return (
    'BT /F1 12 Tf ' +
    lines.map((line, i) => `1 0 0 1 72 ${720 - (i % 50) * 12} Tm (${escaped(line)}) Tj`).join(' ') +
    ' ET'
  );
}
