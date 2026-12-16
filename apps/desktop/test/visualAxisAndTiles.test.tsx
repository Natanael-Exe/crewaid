import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { VisualChartBlock, VisualMetricsBlock } from '@crewaid/shared';
import {
  axisLabelMargin,
  axisUnit,
  formatAxisTick,
  trailingTotalIndex,
} from '../src/renderer/components/ui/charts/chartMath';
import { ChartBlock } from '../src/renderer/components/visuals/ChartBlock';
import { MetricsBlock } from '../src/renderer/components/visuals/MetricsBlock';

/**
 * A daily-applications chart came out with its axis labels hanging past the
 * card's left edge, a TOTAL bar dwarfing every day, one metric tile out of line
 * with its row and a fourth tile alone on a second row.
 */
const byDay: VisualChartBlock = {
  kind: 'chart',
  chartType: 'bar',
  title: 'Confirmed applications by day',
  unit: 'applications',
  x: ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13', 'TOTAL'],
  series: [{ name: 'Confirmed', y: [25, 3, 3, 5, 52, 88] }],
};

function texts(html: string): string[] {
  return [...html.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((match) => match[1] ?? '');
}

describe('value axes', () => {
  it('says a word unit once instead of on every tick', () => {
    expect(axisUnit('applications')).toBe('applications');
    expect(formatAxisTick(100, 'applications')).toBe('100');
    // Symbols are short enough to stay on the tick.
    expect(axisUnit('$')).toBeUndefined();
    expect(axisUnit('%')).toBeUndefined();
    expect(formatAxisTick(1_200_000, '$')).toBe('$1.2M');
    expect(formatAxisTick(40, '%')).toBe('40%');
    expect(axisUnit(undefined)).toBeUndefined();
  });

  it('keeps a margin wide enough for the widest tick label', () => {
    expect(axisLabelMargin(['0', '25', '50'])).toBe(28);
    expect(axisLabelMargin(['$0', '$1.2M'])).toBe(42);
    expect(axisLabelMargin(['0', '100,000'])).toBeGreaterThanOrEqual(7 * 6);
  });

  it('draws numbers on the axis and names the unit above the chart', () => {
    const html = renderToStaticMarkup(<ChartBlock block={byDay} />);
    expect(html).toContain('data-chart-unit');
    expect(html).toMatch(/data-chart-unit[^>]*>applications</);
    const ticks = texts(html);
    expect(ticks).toContain('40');
    expect(ticks.some((text) => text.includes('applications'))).toBe(false);
  });
});

describe('a total row', () => {
  it('is recognised only as the last of at least three categories', () => {
    expect(trailingTotalIndex(['a', 'b', 'TOTAL'])).toBe(2);
    expect(trailingTotalIndex(['a', 'b', ' Grand total '])).toBe(2);
    expect(trailingTotalIndex(['a', 'b', 'Sum'])).toBe(2);
    expect(trailingTotalIndex(['Total', 'a', 'b'])).toBe(-1);
    expect(trailingTotalIndex(['a', 'Total'])).toBe(-1);
    expect(trailingTotalIndex(['a', 'b', 'Total revenue'])).toBe(-1);
  });

  it('is left out of the chart, so it cannot dwarf the days it sums', () => {
    const html = renderToStaticMarkup(<ChartBlock block={byDay} />);
    const labels = texts(html);
    expect(labels).toContain('2026-12-13');
    expect(labels).not.toContain('TOTAL');
    // The scale follows the real days (max 52), not the total (88).
    expect(labels).toContain('60');
    expect(labels).not.toContain('100');
  });
});

describe('metric tiles', () => {
  const tiles = (count: number): VisualMetricsBlock => ({
    kind: 'metrics',
    items: Array.from({ length: count }, (_, i) => ({ label: `Metric ${i}`, value: i })),
  });

  it('chooses columns that leave no tile alone on a row', () => {
    const four = renderToStaticMarkup(<MetricsBlock block={tiles(4)} />);
    expect(four).toContain('@container');
    expect(four).toContain('@min-[298px]:grid-cols-2');
    expect(four).toContain('@min-[606px]:grid-cols-4');
    expect(four).not.toContain('grid-cols-3');
    const many = renderToStaticMarkup(<MetricsBlock block={tiles(8)} />);
    expect(many).toContain('auto-fit');
  });

  it('stacks each tile from the top, so values line up across a row', () => {
    const html = renderToStaticMarkup(<MetricsBlock block={tiles(2)} />);
    expect(html).toContain('justify-start');
    expect(html).not.toMatch(/data-slot="kpi"[^>]*justify-between/);
  });
});
