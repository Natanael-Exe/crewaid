import { useMemo, useState } from 'react';
import {
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconCopy,
  IconMarkdown,
  IconSearch,
} from '@tabler/icons-react';
import { useT } from '../../i18n/i18n';
import { copyText } from '../copyText';
import { ExternalLink } from '../ExternalLink';
import { IconButtonTooltip } from '../ui';
import { tableToCsv, tableToMarkdown } from '../visuals/visualExport';
import { normalizeCsvTable, parseCsv } from './csv';

type SortState = { readonly col: number; readonly dir: 'asc' | 'desc' } | null;
type ColumnKind = 'numeric' | 'date' | 'text';

const NUMERIC_CELL = /^-?[$€£¥]?\s*\d[\d,]*(?:\.\d+)?%?$/;
const ISO_DATE_CELL = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?$/;
const URL_CELL = /^(?:https?:\/\/|javascript:|data:|vbscript:|file:|mailto:)\S+$/i;

function classifyColumns(
  body: readonly (readonly string[])[],
  columnCount: number,
): readonly ColumnKind[] {
  return Array.from({ length: columnCount }, (_, colIdx) => {
    const nonEmpty = body
      .map((row) => (row[colIdx] ?? '').trim())
      .filter((value) => value !== '');
    if (nonEmpty.length === 0) return 'text';
    if (nonEmpty.every((value) => NUMERIC_CELL.test(value))) return 'numeric';
    if (nonEmpty.every((value) => ISO_DATE_CELL.test(value))) return 'date';
    return 'text';
  });
}

function compareCsvCells(a: string | undefined, b: string | undefined): number {
  const aVal = (a ?? '').trim();
  const bVal = (b ?? '').trim();
  if (aVal === '' && bVal === '') return 0;
  if (aVal === '') return 1;
  if (bVal === '') return -1;
  if (NUMERIC_CELL.test(aVal) && NUMERIC_CELL.test(bVal)) {
    const aNum = Number(aVal.replace(/[$€£¥,\s%]/g, ''));
    const bNum = Number(bVal.replace(/[$€£¥,\s%]/g, ''));
    if (Number.isFinite(aNum) && Number.isFinite(bNum)) return aNum - bNum;
  }
  return aVal.localeCompare(bVal, undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * Shared CSV table renderer for both the full attachment preview modal
 * (sortable, filterable, copyable) and the compact Deliverables rail preview.
 */
export function CsvTable({
  text,
  variant = 'modal',
  textTruncated = false,
}: {
  readonly text: string;
  readonly variant?: 'modal' | 'rail';
  readonly textTruncated?: boolean;
}) {
  const t = useT();
  const [sort, setSort] = useState<SortState>(null);
  const [query, setQuery] = useState('');
  const [copied, setCopied] = useState<'csv' | 'md' | null>(null);

  const preparedText = useMemo(() => {
    if (!textTruncated) return text;
    // Drop a potentially split final line when the source was byte-sliced.
    const lastBreak = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r'));
    return lastBreak >= 0 ? text.slice(0, lastBreak) : text;
  }, [text, textTruncated]);

  const parsed = useMemo(() => parseCsv(preparedText), [preparedText]);
  const truncated = textTruncated || parsed.truncated;
  const { headers, body, columnCount } = useMemo(
    () => normalizeCsvTable(parsed.rows),
    [parsed.rows],
  );
  const columnKinds = useMemo(() => classifyColumns(body, columnCount), [body, columnCount]);

  const visibleRows = useMemo(() => {
    if (variant === 'rail') return body;
    const needle = query.trim().toLowerCase();
    const filtered =
      needle === ''
        ? body
        : body.filter((row) => row.some((cell) => cell.toLowerCase().includes(needle)));
    if (sort === null) return filtered;
    const factor = sort.dir === 'asc' ? 1 : -1;
    return [...filtered].sort((a, b) => compareCsvCells(a[sort.col], b[sort.col]) * factor);
  }, [body, query, sort, variant]);

  const toggleSort = (colIdx: number) => {
    setSort((prev) => {
      if (prev === null || prev.col !== colIdx) return { col: colIdx, dir: 'asc' };
      if (prev.dir === 'asc') return { col: colIdx, dir: 'desc' };
      return null;
    });
  };

  const handleCopy = async (kind: 'csv' | 'md') => {
    const exported =
      kind === 'csv'
        ? tableToCsv(headers, visibleRows)
        : tableToMarkdown({ kind: 'table', cols: headers, rows: visibleRows });
    const ok = await copyText(exported);
    if (!ok) return;
    setCopied(kind);
    window.setTimeout(() => setCopied((prev) => (prev === kind ? null : prev)), 1500);
  };

  if (text.trim() === '' || headers.length === 0 || columnCount === 0) {
    return (
      <div
        data-csv-table
        data-csv-variant={variant}
        className="rounded-[12px] border border-separator bg-surface px-4 py-6 text-center text-caption text-muted"
      >
        {t('attachments.error.empty')}
      </div>
    );
  }

  const isModal = variant === 'modal';
  const showFilter = isModal && body.length > 6;
  const maxCellWidth = isModal ? 'max-w-[22rem]' : 'max-w-[18rem]';
  const cellPad = isModal ? 'px-3 py-2' : 'px-2.5 py-1.5';

  return (
    <div data-csv-table data-csv-variant={variant} className="flex flex-col gap-2">
      {isModal ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {showFilter ? (
            <div className="relative flex items-center">
              <IconSearch
                aria-hidden
                className="pointer-events-none absolute start-2 size-3.5 text-muted"
              />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t('visuals.filterPlaceholder')}
                aria-label={t('visuals.filterLabel')}
                className="h-7 w-48 rounded-lg border border-field-border bg-field-background pe-2 ps-7 text-caption text-foreground placeholder:text-field-placeholder focus:outline-2 focus:outline-focus"
              />
            </div>
          ) : (
            <span className="flex-1" />
          )}
          <div className="flex items-center gap-1">
            <IconButtonTooltip
              label={copied === 'csv' ? t('visuals.copied') : t('visuals.copyCsv')}
              onPress={() => {
                void handleCopy('csv');
              }}
            >
              {copied === 'csv' ? (
                <IconCheck aria-hidden className="size-3.5 text-success" />
              ) : (
                <IconCopy aria-hidden className="size-3.5" />
              )}
            </IconButtonTooltip>
            <IconButtonTooltip
              label={copied === 'md' ? t('visuals.copied') : t('visuals.copyMarkdown')}
              onPress={() => {
                void handleCopy('md');
              }}
            >
              {copied === 'md' ? (
                <IconCheck aria-hidden className="size-3.5 text-success" />
              ) : (
                <IconMarkdown aria-hidden className="size-3.5" />
              )}
            </IconButtonTooltip>
          </div>
        </div>
      ) : null}

      <div
        className={
          isModal
            ? 'max-h-[70vh] w-[min(1080px,86vw)] overflow-auto rounded-[12px] border border-separator bg-surface'
            : 'max-h-[520px] overflow-auto'
        }
      >
        <table className="w-max min-w-full border-collapse text-caption">
          <thead className="sticky top-0 z-10 bg-surface-secondary">
            <tr className="border-b border-separator">
              {headers.map((header, colIdx) => {
                const kind = columnKinds[colIdx] ?? 'text';
                const align = kind === 'numeric' ? 'text-end' : 'text-start';
                const isSorted = isModal && sort?.col === colIdx;
                const displayHeader = header.trim() === '' ? '\u00A0' : header;
                const sortColumnLabel = header.trim() === '' ? String(colIdx + 1) : header;
                return (
                  <th
                    key={colIdx}
                    scope="col"
                    aria-sort={
                      isModal
                        ? isSorted
                          ? sort.dir === 'asc'
                            ? 'ascending'
                            : 'descending'
                          : 'none'
                        : undefined
                    }
                    className={`whitespace-nowrap ${cellPad} align-bottom font-medium text-muted ${align}`}
                  >
                    {isModal ? (
                      <button
                        type="button"
                        onClick={() => toggleSort(colIdx)}
                        aria-label={t('visuals.sortBy', { column: sortColumnLabel })}
                        className="inline-flex cursor-[var(--cursor-interactive)] items-center gap-1 font-medium text-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-focus"
                      >
                        <span>{displayHeader}</span>
                        {isSorted ? (
                          sort.dir === 'asc' ? (
                            <IconArrowUp aria-hidden className="size-3 text-foreground" />
                          ) : (
                            <IconArrowDown aria-hidden className="size-3 text-foreground" />
                          )
                        ) : null}
                      </button>
                    ) : (
                      displayHeader
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {visibleRows.length === 0 && isModal && query.trim() !== '' ? (
              <tr>
                <td
                  colSpan={headers.length}
                  className="px-3 py-4 text-center text-caption text-muted"
                >
                  {t('visuals.noMatchingRows')}
                </td>
              </tr>
            ) : (
              visibleRows.map((row, rowIdx) => (
                <tr
                  key={rowIdx}
                  className="border-b border-separator/70 last:border-b-0 hover:bg-surface-secondary/50"
                >
                  {headers.map((_, colIdx) => {
                    const cell = row[colIdx] ?? '';
                    const trimmed = cell.trim();
                    const kind = columnKinds[colIdx] ?? 'text';
                    const isUrl = !/\s/.test(trimmed) && URL_CELL.test(trimmed);
                    const align = kind === 'numeric' ? 'text-end' : 'text-start';
                    const nowrap = kind === 'numeric' || kind === 'date' ? 'whitespace-nowrap' : '';
                    const tabular = kind === 'numeric' || kind === 'date' ? 'tabular-nums' : '';
                    return (
                      <td
                        key={colIdx}
                        title={trimmed.length > 48 || isUrl ? trimmed : undefined}
                        className={`${cellPad} align-top text-foreground ${align} ${nowrap} ${tabular}`}
                      >
                        {trimmed === '' ? (
                          <span className="text-muted">—</span>
                        ) : isUrl ? (
                          <ExternalLink
                            href={trimmed}
                            className={`inline-block ${maxCellWidth} truncate align-bottom text-link underline decoration-link/40 underline-offset-2 hover:decoration-link`}
                          >
                            {trimmed}
                          </ExternalLink>
                        ) : kind === 'text' ? (
                          <span className={`line-clamp-3 ${maxCellWidth} break-words`}>{cell}</span>
                        ) : (
                          trimmed
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>
        {truncated ? (
          <p className="border-t border-separator px-3 py-2 text-micro text-muted">
            {t('work.deliverablePane.showingTheFirstRowsDownload')}
          </p>
        ) : null}
      </div>
    </div>
  );
}
