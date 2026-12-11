import { baseMimeType } from '@crewaid/shared';

/** Rows past this are summarised, not rendered. */
export const CSV_PREVIEW_ROWS = 200;

export function isCsvAttachment(attachment: { mimeType: string; filename: string }): boolean {
  return (
    baseMimeType(attachment.mimeType) === 'text/csv' ||
    attachment.filename.toLowerCase().endsWith('.csv')
  );
}

/**
 * RFC 4180-ish: commas, double-quoted fields, doubled quotes inside them,
 * CRLF or LF, and optional leading UTF-8 BOM. Enough to show a bot's export
 * as a table; anything stranger still has Download.
 */
export function parseCsv(
  text: string,
  maxRows = CSV_PREVIEW_ROWS,
): { rows: string[][]; truncated: boolean } {
  const input = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (quoted) {
      if (char === '"' && input[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && input[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      if (rows.length > maxRows) return { rows: rows.slice(0, maxRows), truncated: true };
    } else field += char;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return { rows: rows.slice(0, maxRows), truncated: rows.length > maxRows };
}

export function normalizeCsvTable(rows: readonly (readonly string[])[]): {
  readonly headers: string[];
  readonly body: string[][];
  readonly columnCount: number;
} {
  if (rows.length === 0) return { headers: [], body: [], columnCount: 0 };
  const trimmed = [...rows];
  while (trimmed.length > 1) {
    const last = trimmed[trimmed.length - 1];
    if (last !== undefined && last.length === 1 && (last[0] ?? '').trim() === '') {
      trimmed.pop();
    } else {
      break;
    }
  }
  const columnCount = trimmed.reduce((max, row) => Math.max(max, row.length), 0);
  if (columnCount === 0) return { headers: [], body: [], columnCount: 0 };
  const pad = (row: readonly string[]): string[] =>
    Array.from({ length: columnCount }, (_, index) => row[index] ?? '');
  const [rawHead, ...rawBody] = trimmed;
  return {
    headers: rawHead === undefined ? [] : pad(rawHead),
    body: rawBody.map(pad),
    columnCount,
  };
}
