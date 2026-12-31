import { describe, expect, it } from 'vitest';
import {
  PRESENT_VISUAL_JSON_SCHEMA,
  PresentVisualInputSchema,
  VISUAL_INLINE_ACK,
  formatVisualSummary,
  hasVisualSource,
  resolveVisualForRender,
  summarizeResolvedVisualForModel,
  type PresentVisualInput,
  type VisualPayload,
  type VisualResolvedOutput,
} from './visuals.js';

describe('visuals shared contract', () => {
  it('validates all 6 opinionated block types inline', () => {
    const input: PresentVisualInput = {
      title: 'Q1 Growth Review',
      subtitle: 'Jan–Mar 2026',
      blocks: [
        {
          kind: 'metrics',
          items: [
            {
              label: 'ARR',
              value: '$420k',
              delta: '+18%',
              trend: 'up',
              sparkline: [320, 360, 420],
            },
            { label: 'Churn', value: '2.1%', delta: '-0.4%', trend: 'down' },
          ],
        },
        {
          kind: 'chart',
          chartType: 'bar',
          title: 'Revenue vs Cost',
          unit: '$k',
          x: ['Jan', 'Feb', 'Mar'],
          series: [
            { name: 'Revenue', y: [120, 140, 160] },
            { name: 'Cost', y: [80, 84, 90] },
          ],
        },
        {
          kind: 'table',
          title: 'Top Channels',
          cols: ['Channel', 'Signups', 'Active'],
          rows: [
            ['Organic', 420, true],
            ['Referral', 210, true],
          ],
          align: ['l', 'r', 'c'],
        },
        {
          kind: 'comparison',
          title: 'Hosting Options',
          options: [
            {
              name: 'Option A',
              badge: 'Best fit',
              highlight: true,
              pros: ['Fast'],
              cons: ['Pricey'],
            },
            { name: 'Option B', summary: 'Budget choice', pros: ['Cheap'], cons: ['Slower'] },
          ],
          criteria: [{ label: 'SOC2', values: [true, false] }],
        },
        {
          kind: 'timeline',
          title: 'Milestones',
          items: [
            { date: 'Jan 15', title: 'Beta', status: 'done' },
            { date: 'Mar 01', title: 'GA', detail: 'Public release', status: 'active' },
          ],
        },
        {
          kind: 'callout',
          tone: 'success',
          title: 'Key Takeaway',
          body: 'Organic acquisition drove 66% of net new ARR.',
          points: ['CAC fell 14%', 'Payback is now 5 months'],
        },
      ],
    };

    expect(PresentVisualInputSchema.safeParse(input).success).toBe(true);
    expect(hasVisualSource(input)).toBe(false);

    const resolved = resolveVisualForRender(input, VISUAL_INLINE_ACK);
    expect(resolved).not.toBeNull();
    expect(resolved?.blocks).toHaveLength(6);
  });

  it('validates checks blocks and formats crisp check summaries', () => {
    const input = {
      blocks: [
        {
          kind: 'checks' as const,
          items: [
            { label: 'Orders', result: '27 pulled' },
            { label: 'Payments', result: '27 matched', status: 'done' as const },
            { label: 'Packing list', result: '1 address missing', status: 'warning' as const },
          ],
        },
      ],
    };

    const parsed = PresentVisualInputSchema.safeParse(input);
    expect(parsed.success).toBe(true);
    const resolved = resolveVisualForRender(input, VISUAL_INLINE_ACK);
    expect(resolved).not.toBeNull();
    expect(resolved?.blocks[0]?.kind).toBe('checks');
    if (resolved?.blocks[0]?.kind === 'checks') {
      expect(resolved.blocks[0].items[0]?.status).toBe('done');
    }

    const summary = formatVisualSummary(resolved!);
    expect(summary).toContain('✓ Orders → 27 pulled');
    expect(summary).toContain('✓ Payments → 27 matched');
    expect(summary).toContain('⚠ Packing list → 1 address missing');
  });

  it('validates diff blocks and summarizes them as the patch, bounded for Telegram', () => {
    const diff = [
      '@@ -1,3 +1,3 @@',
      ' export function total(items: number[]) {',
      '-  return items.length;',
      '+  return items.reduce((sum, item) => sum + item, 0);',
      ' }',
      ...Array.from({ length: 30 }, (_, index) => `+// line ${index}`),
    ].join('\n');
    const input = { blocks: [{ kind: 'diff' as const, path: 'src/total.ts', diff }] };

    expect(PresentVisualInputSchema.safeParse(input).success).toBe(true);
    const resolved = resolveVisualForRender(input, VISUAL_INLINE_ACK);
    expect(resolved?.blocks[0]?.kind).toBe('diff');

    const summary = formatVisualSummary(resolved!);
    expect(summary.split('\n')[0]).toBe('src/total.ts');
    expect(summary).toContain('-  return items.length;');
    expect(summary).toContain('… (+15 more lines in Crewaid)');

    expect(
      PresentVisualInputSchema.safeParse({
        blocks: [{ kind: 'diff', path: 'src/total.ts', diff: 'x'.repeat(12_001) }],
      }).success,
    ).toBe(false);
  });

  it('rejects mismatched series lengths, row widths, and incomplete chart sources', () => {
    expect(
      PresentVisualInputSchema.safeParse({
        blocks: [
          {
            kind: 'chart',
            chartType: 'line',
            x: ['Q1', 'Q2'],
            series: [{ name: 'Rev', y: [10] }],
          },
        ],
      }).success,
    ).toBe(false);

    expect(
      PresentVisualInputSchema.safeParse({
        blocks: [
          {
            kind: 'chart',
            chartType: 'bar',
            source: { file: 'data.csv', x: 'month' },
          },
        ],
      }).success,
    ).toBe(false);

    expect(
      PresentVisualInputSchema.safeParse({
        blocks: [
          {
            kind: 'table',
            cols: ['A', 'B'],
            rows: [['only-one']],
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('rejects at input time every field the renderer would reject', () => {
    const chart = (extra: Record<string, unknown>) => ({
      blocks: [
        { kind: 'chart', chartType: 'bar', x: ['a'], series: [{ name: 's', y: [1] }], ...extra },
      ],
    });
    const rejected = [
      chart({ x: ['x'.repeat(81)] }),
      chart({ title: '' }),
      chart({ title: 't'.repeat(121) }),
      chart({ unit: 'requests per second (p95)' }),
      { blocks: [{ kind: 'table', title: 't'.repeat(121), cols: ['a'], rows: [[1]] }] },
      { blocks: [{ kind: 'table', cols: ['c'.repeat(81)], rows: [[1]] }] },
    ];
    for (const input of rejected) {
      expect(PresentVisualInputSchema.safeParse(input).success).toBe(false);
    }
    // At the limits, what the tool accepts is exactly what renders.
    const atLimit = chart({ x: ['x'.repeat(80)], title: 't'.repeat(120), unit: 'u'.repeat(20) });
    expect(PresentVisualInputSchema.safeParse(atLimit).success).toBe(true);
    expect(resolveVisualForRender(atLimit)).not.toBeNull();
  });

  it('rejects donuts that would silently drop data and oversized horizontal bar charts', () => {
    const chart = (block: Record<string, unknown>) => ({
      blocks: [{ kind: 'chart', ...block }],
    });
    const invalid = [
      chart({
        chartType: 'donut',
        x: ['a', 'b'],
        series: [
          { name: 'Plan', y: [1, 2] },
          { name: 'Actual', y: [1, 2] },
        ],
      }),
      chart({ chartType: 'donut', x: ['a', 'b'], series: [{ name: 's', y: [3, -1] }] }),
      chart({ chartType: 'donut', source: { file: 'd.csv', x: 'k', y: ['a', 'b'] } }),
      chart({
        chartType: 'hbar',
        x: Array.from({ length: 31 }, (_, i) => `c${i}`),
        series: [{ name: 's', y: Array.from({ length: 31 }, () => 1) }],
      }),
    ];
    for (const input of invalid) {
      expect(PresentVisualInputSchema.safeParse(input).success).toBe(false);
    }
    expect(
      PresentVisualInputSchema.safeParse(
        chart({
          chartType: 'hbar',
          x: Array.from({ length: 30 }, (_, i) => `c${i}`),
          series: [{ name: 's', y: Array.from({ length: 30 }, () => 1) }],
        }),
      ).success,
    ).toBe(true);
  });

  it('merges file-backed resolved outputs with inline blocks', () => {
    const input: PresentVisualInput = {
      title: 'Sales Report',
      blocks: [
        { kind: 'metrics', items: [{ label: 'Total', value: '$50k' }] },
        {
          kind: 'chart',
          chartType: 'area',
          title: 'Monthly Trend',
          source: { file: 'sales.csv', x: 'month', y: ['rev'] },
        },
      ],
    };
    expect(hasVisualSource(input)).toBe(true);
    expect(resolveVisualForRender(input, undefined)).toBeNull();

    const output: VisualResolvedOutput = {
      version: 1,
      resolved: {
        '1': {
          kind: 'chart',
          chartType: 'area',
          title: 'Monthly Trend',
          x: ['Jan', 'Feb'],
          series: [{ name: 'rev', y: [20, 30] }],
        },
      },
      sources: ['sales.csv'],
      notes: ['Showing first 2 of 10 rows from sales.csv.'],
    };

    const resolved = resolveVisualForRender(input, JSON.stringify(output));
    expect(resolved).not.toBeNull();
    expect(resolved?.sources).toEqual(['sales.csv']);
    expect(resolved?.notes).toEqual(['Showing first 2 of 10 rows from sales.csv.']);
    expect(resolved?.blocks[1]?.kind).toBe('chart');

    const modelSummary = summarizeResolvedVisualForModel(output);
    expect(modelSummary).toContain(VISUAL_INLINE_ACK);
    expect(modelSummary).toContain('min 20');
    expect(modelSummary).toContain('max 30');
    expect(modelSummary).toContain('total 50');
  });

  it('formats a readable mobile summary for Telegram across block types', () => {
    const payload: VisualPayload = {
      version: 1,
      title: 'Weekly Pulse',
      blocks: [
        {
          kind: 'metrics',
          items: [{ label: 'Signups', value: 1240, delta: '+9%', trend: 'up' }],
        },
        {
          kind: 'chart',
          chartType: 'bar',
          title: 'Daily',
          unit: '$',
          x: ['Mon', 'Tue'],
          series: [{ name: 'Rev', y: [400, 550] }],
        },
        {
          kind: 'table',
          cols: ['Plan', 'Users', 'MRR', 'Churn'],
          rows: [['Pro', 120, 4800, '1.2%']],
        },
        {
          kind: 'callout',
          tone: 'warning',
          title: 'Watchlist',
          body: 'Trial conversions dipped Tuesday.',
        },
      ],
    };

    const summary = formatVisualSummary(payload);
    expect(summary).toContain('── Weekly Pulse ──');
    expect(summary).toContain('• Signups: 1,240 (+9% ↑)');
    expect(summary).toContain('• Mon: $400');
    expect(summary).toContain('• Pro — Users: 120, MRR: 4,800, Churn: 1.2%');
    expect(summary).toContain('[WARNING] Watchlist');
  });

  it('accepts null optional fields, null sibling-kind keys, and numeric x labels and normalizes them', () => {
    const input = {
      title: null,
      subtitle: null,
      blocks: [
        {
          kind: 'metrics',
          title: null,
          items: [
            {
              label: 'Confirmed',
              value: 5,
              delta: null,
              trend: null,
              note: null,
              sparkline: null,
            },
          ],
        },
        {
          kind: 'chart',
          chartType: 'bar',
          title: null,
          unit: null,
          stacked: null,
          source: null,
          x: [2024, 2025],
          series: [{ name: 'Count', y: [3, 5] }],
          cols: null,
          rows: null,
          items: null,
          options: null,
          outcome: null,
          diff: null,
        },
        {
          kind: 'table',
          title: null,
          cols: ['Company', 'Status'],
          rows: [['Reddit', 'Confirmed']],
          align: null,
          source: null,
        },
        {
          kind: 'comparison',
          title: null,
          options: [
            { name: 'A', badge: null, highlight: null, summary: null, pros: null, cons: null },
            { name: 'B', badge: null, highlight: null, summary: null, pros: null, cons: null },
          ],
          criteria: null,
        },
        {
          kind: 'timeline',
          title: null,
          items: [{ date: '2026-12-10', title: 'Submitted', detail: null, status: null }],
        },
        {
          kind: 'handoff',
          revision: null,
          outcome: '5 confirmed.',
          readyToReview: [
            {
              label: 'summary.csv',
              deliverableId: null,
              attachmentId: null,
              status: null,
              owner: null,
              version: null,
              note: null,
            },
          ],
          stillOpen: [{ item: 'Verify captcha', owner: null, blocker: null }],
          waitingOnYou: [
            {
              id: 'd1',
              question: 'Retry?',
              recommendation: null,
              consequence: null,
              options: [{ label: 'Yes', replyText: 'Yes, retry.' }],
            },
          ],
        },
      ],
    };

    expect(PresentVisualInputSchema.safeParse(input).success).toBe(true);
    const resolved = resolveVisualForRender(input, VISUAL_INLINE_ACK);
    expect(resolved).not.toBeNull();
    expect(resolved?.title).toBeUndefined();
    expect(resolved?.subtitle).toBeUndefined();
    expect(resolved?.blocks[1]).toEqual({
      kind: 'chart',
      chartType: 'bar',
      x: ['2024', '2025'],
      series: [{ name: 'Count', y: [3, 5] }],
    });
    expect(resolved?.blocks[5]).toEqual({
      kind: 'handoff',
      outcome: '5 confirmed.',
      readyToReview: [{ label: 'summary.csv', status: 'published' }],
      stillOpen: [{ item: 'Verify captcha' }],
      waitingOnYou: [
        {
          id: 'd1',
          question: 'Retry?',
          options: [{ label: 'Yes', replyText: 'Yes, retry.' }],
        },
      ],
    });

    const nullChecks = PresentVisualInputSchema.safeParse({
      blocks: [
        {
          kind: 'checks',
          title: null,
          items: [{ label: 'Validate', result: null, status: null }],
        },
        {
          kind: 'callout',
          tone: 'info',
          title: 'Note',
          body: 'Done.',
          points: null,
        },
        {
          kind: 'diff',
          path: 'a.ts',
          language: null,
          diff: '+x\n',
        },
      ],
    });
    expect(nullChecks.success).toBe(true);
    const resolvedChecks = resolveVisualForRender(nullChecks.data, VISUAL_INLINE_ACK);
    expect(resolvedChecks?.blocks[0]).toEqual({
      kind: 'checks',
      items: [{ label: 'Validate', status: 'done' }],
    });
  });

  it('rejects non-null wrong-kind keys with allowed keys and rejects unknown keys even if null', () => {
    const schemaProps = (
      PRESENT_VISUAL_JSON_SCHEMA as {
        properties: { blocks: { items: { properties: Record<string, unknown> } } };
      }
    ).properties.blocks.items.properties;
    const allSchemaKeysNull = Object.fromEntries(
      Object.keys(schemaProps)
        .filter((k) => k !== 'kind' && k !== 'chartType' && k !== 'x' && k !== 'series')
        .map((k) => [k, null]),
    );
    expect(
      PresentVisualInputSchema.safeParse({
        blocks: [
          {
            kind: 'chart',
            chartType: 'bar',
            x: ['A'],
            series: [{ name: 'S', y: [1] }],
            ...allSchemaKeysNull,
          },
        ],
      }).success,
    ).toBe(true);

    const wrongKind = PresentVisualInputSchema.safeParse({
      blocks: [
        {
          kind: 'chart',
          chartType: 'bar',
          subtitle: 'Should be top-level',
          cols: ['A'],
          x: ['A'],
          series: [{ name: 'S', y: [1] }],
        },
      ],
    });
    expect(wrongKind.success).toBe(false);
    if (!wrongKind.success) {
      const msg = wrongKind.error.issues.map((i) => i.message).join(' ');
      expect(msg).toContain('"subtitle"');
      expect(msg).toContain('"cols"');
      expect(msg).toContain('Allowed keys:');
    }

    const unknownNull = PresentVisualInputSchema.safeParse({
      blocks: [
        {
          kind: 'chart',
          chartType: 'bar',
          x: ['A'],
          series: [{ name: 'S', y: [1] }],
          bogusProp: null,
        },
      ],
    });
    expect(unknownNull.success).toBe(false);
  });
});

it('lists a handoff question with its options in the text summary', () => {
  const payload = resolveVisualForRender(
    {
      blocks: [
        {
          kind: 'handoff',
          outcome: 'Packet ready.',
          waitingOnYou: [
            {
              id: 'd1',
              question: 'Confirm route',
              recommendation: 'Route B',
              options: [
                { label: 'Route A', replyText: 'Go with Route A.' },
                { label: 'Route B', replyText: 'Go with Route B.' },
              ],
            },
          ],
        },
      ],
    },
    VISUAL_INLINE_ACK,
  );
  expect(payload).not.toBeNull();
  if (payload === null) return;
  expect(formatVisualSummary(payload)).toContain(
    '• Confirm route\n  Recommendation: Route B\n  - Route A\n  - Route B',
  );
});
