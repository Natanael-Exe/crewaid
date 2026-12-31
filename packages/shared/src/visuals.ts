import { z } from 'zod';

/** Shared bounds for `present_visual` inputs and server-resolved file blocks. */
export const VISUAL_MAX_BLOCKS = 6;
export const VISUAL_MAX_CHART_POINTS = 120;
/** One row per category, so a horizontal bar chart grows downward with every point. */
export const VISUAL_MAX_HBAR_POINTS = 30;
export const VISUAL_MAX_SERIES = 6;
export const VISUAL_MAX_TABLE_ROWS = 100;
export const VISUAL_MAX_TABLE_COLS = 12;
export const VISUAL_MAX_NOTE_CHARS = 240;
export const VISUAL_MAX_DIFF_CHARS = 12_000;
export const VISUAL_INLINE_ACK = 'Visual shown in chat.';

// One set of field bounds for both the model's input and the rendered payload:
// an input the tool accepts must never be one the renderer then rejects, or the
// model is told the visual was shown while the user sees an error.
const BlockTitleSchema = z.string().min(1).max(120);
const UnitSchema = z.string().min(1).max(20);
const LabelSchema = z.string().min(1).max(80);

const VisualCellSchema = z.union([z.string(), z.number().finite(), z.boolean(), z.null()]);
export type VisualCell = z.infer<typeof VisualCellSchema>;

const VisualAlignSchema = z.enum(['l', 'c', 'r']);
export type VisualAlign = z.infer<typeof VisualAlignSchema>;

const VisualChartTypeSchema = z.enum(['bar', 'hbar', 'line', 'area', 'donut']);
export type VisualChartType = z.infer<typeof VisualChartTypeSchema>;

const VisualTrendSchema = z.enum(['up', 'down', 'neutral']);
export type VisualTrend = z.infer<typeof VisualTrendSchema>;

const VisualToneSchema = z.enum(['info', 'success', 'warning', 'danger']);
export type VisualTone = z.infer<typeof VisualToneSchema>;

const VisualTimelineStatusSchema = z.enum(['done', 'active', 'upcoming', 'blocked']);
export type VisualTimelineStatus = z.infer<typeof VisualTimelineStatusSchema>;

/** Workspace CSV/TSV or JSON array reference resolved server-side by `present_visual`. */
export const VisualSourceSchema = z
  .object({
    file: z.string().min(1).max(240),
    x: z.string().min(1).nullish(),
    y: z.array(z.string().min(1)).min(1).max(VISUAL_MAX_SERIES).nullish(),
    cols: z.array(z.string().min(1)).min(1).max(VISUAL_MAX_TABLE_COLS).nullish(),
    limit: z.number().int().min(1).max(VISUAL_MAX_CHART_POINTS).nullish(),
  })
  .strict();
export type VisualSource = z.infer<typeof VisualSourceSchema>;

const PRESENT_VISUAL_BLOCK_KEY_LIST = [
  'kind',
  'title',
  'items',
  'chartType',
  'unit',
  'stacked',
  'x',
  'series',
  'cols',
  'rows',
  'align',
  'source',
  'options',
  'criteria',
  'tone',
  'body',
  'points',
  'outcome',
  'revision',
  'readyToReview',
  'stillOpen',
  'waitingOnYou',
  'path',
  'language',
  'diff',
] as const;

const PRESENT_VISUAL_BLOCK_KEYS: ReadonlySet<string> = new Set(PRESENT_VISUAL_BLOCK_KEY_LIST);

/**
 * Check keys on a flat-schema block input without transforming or stripping
 * supplied values (D-175). Unused sibling-kind keys from the flat JSON schema
 * are tolerated only when `null`; non-null wrong-kind keys and unknown keys fail
 * with a message naming the rejected keys and the block's allowed keys.
 */
function checkBlockKeys(
  block: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  ctx: z.RefinementCtx,
): void {
  const rejected: string[] = [];
  for (const [key, value] of Object.entries(block)) {
    if (allowedKeys.has(key)) continue;
    if (PRESENT_VISUAL_BLOCK_KEYS.has(key) && value === null) continue;
    rejected.push(key);
  }
  if (rejected.length > 0) {
    ctx.addIssue({
      code: 'custom',
      message: `Unrecognized key${rejected.length === 1 ? '' : 's'} for "${String(block['kind'])}" block: ${rejected.map((k) => `"${k}"`).join(', ')}. Allowed keys: ${[...allowedKeys].join(', ')}.`,
    });
  }
}

const METRICS_BLOCK_KEYS = new Set(['kind', 'title', 'items']);
const CHART_BLOCK_KEYS = new Set([
  'kind',
  'chartType',
  'title',
  'unit',
  'stacked',
  'x',
  'series',
  'source',
]);
const TABLE_BLOCK_KEYS = new Set(['kind', 'title', 'cols', 'rows', 'align', 'source']);
const COMPARISON_BLOCK_KEYS = new Set(['kind', 'title', 'options', 'criteria']);
const TIMELINE_BLOCK_KEYS = new Set(['kind', 'title', 'items']);
const CALLOUT_BLOCK_KEYS = new Set(['kind', 'tone', 'title', 'body', 'points']);
const HANDOFF_BLOCK_KEYS = new Set([
  'kind',
  'revision',
  'outcome',
  'readyToReview',
  'stillOpen',
  'waitingOnYou',
]);
const CHECKS_BLOCK_KEYS = new Set(['kind', 'title', 'items']);
const DIFF_BLOCK_KEYS = new Set(['kind', 'path', 'language', 'diff']);

const VisualMetricItemInputSchema = z
  .object({
    label: z.string().min(1),
    value: z.union([z.string().min(1), z.number().finite()]),
    delta: z.string().nullish(),
    trend: VisualTrendSchema.nullish(),
    note: z.string().nullish(),
    sparkline: z.array(z.number().finite()).min(2).max(24).nullish(),
  })
  .strict();

const VisualMetricsBlockInputSchema = z
  .object({
    kind: z.literal('metrics'),
    title: z.string().nullish(),
    items: z.array(VisualMetricItemInputSchema).min(1).max(6),
  })
  .loose()
  .superRefine((block, ctx) => {
    checkBlockKeys(block, METRICS_BLOCK_KEYS, ctx);
  });

const VisualMetricItemSchema = z
  .object({
    label: z.string().min(1),
    value: z.union([z.string().min(1), z.number().finite()]),
    delta: z.string().optional(),
    trend: VisualTrendSchema.optional(),
    note: z.string().optional(),
    sparkline: z.array(z.number().finite()).min(2).max(24).optional(),
  })
  .strict();
export type VisualMetricItem = z.infer<typeof VisualMetricItemSchema>;

const VisualMetricsBlockSchema = z
  .object({
    kind: z.literal('metrics'),
    title: z.string().optional(),
    items: z.array(VisualMetricItemSchema).min(1).max(6),
  })
  .strict();
export type VisualMetricsBlock = z.infer<typeof VisualMetricsBlockSchema>;

const VisualChartSeriesSchema = z
  .object({
    name: z.string().min(1),
    y: z.array(z.number().finite().nullable()).min(1).max(VISUAL_MAX_CHART_POINTS),
  })
  .strict();
export type VisualChartSeries = z.infer<typeof VisualChartSeriesSchema>;

/**
 * Shape rules every chart must meet, checked on the model's input and again on
 * the resolved payload. A donut shows one series as shares of a whole, so a
 * second series or a negative share would be dropped without a word.
 */
function checkChartShape(
  block: {
    readonly chartType: VisualChartType;
    readonly x?: readonly (string | number)[] | null | undefined;
    readonly series?: readonly { readonly y: readonly (number | null)[] }[] | null | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (
    block.chartType === 'hbar' &&
    block.x != null &&
    block.x.length > VISUAL_MAX_HBAR_POINTS
  ) {
    ctx.addIssue({
      code: 'custom',
      message: `A horizontal bar chart shows at most ${VISUAL_MAX_HBAR_POINTS} categories; use a vertical bar or line chart, or aggregate first.`,
      path: ['x'],
    });
  }
  if (block.chartType !== 'donut' || block.series == null) return;
  if (block.series.length !== 1) {
    ctx.addIssue({
      code: 'custom',
      message: 'A donut chart takes exactly one series; use a bar chart to compare several.',
      path: ['series'],
    });
  }
  if (block.series.some((series) => series.y.some((value) => value !== null && value < 0))) {
    ctx.addIssue({
      code: 'custom',
      message: 'A donut chart cannot show negative values; use a bar chart instead.',
      path: ['series'],
    });
  }
}

const VisualChartBlockInputSchema = z
  .object({
    kind: z.literal('chart'),
    chartType: VisualChartTypeSchema,
    title: BlockTitleSchema.nullish(),
    unit: UnitSchema.nullish(),
    stacked: z.boolean().nullish(),
    x: z
      .array(z.union([LabelSchema, z.number().finite()]))
      .min(1)
      .max(VISUAL_MAX_CHART_POINTS)
      .nullish(),
    series: z.array(VisualChartSeriesSchema).min(1).max(VISUAL_MAX_SERIES).nullish(),
    source: VisualSourceSchema.nullish(),
  })
  .loose()
  .superRefine((block, ctx) => {
    checkBlockKeys(block, CHART_BLOCK_KEYS, ctx);
    checkChartShape(block, ctx);
    if (block.source != null) {
      if (block.source.x == null || block.source.y == null) {
        ctx.addIssue({
          code: 'custom',
          message: 'Chart source requires both x and y column names.',
          path: ['source'],
        });
      } else if (block.chartType === 'donut' && block.source.y.length !== 1) {
        ctx.addIssue({
          code: 'custom',
          message: 'A donut chart takes exactly one y column; use a bar chart to compare several.',
          path: ['source', 'y'],
        });
      }
      return;
    }
    if (block.x == null || block.series == null) {
      ctx.addIssue({
        code: 'custom',
        message: 'Chart requires inline x and series, or a source file.',
      });
      return;
    }
    for (let i = 0; i < block.series.length; i += 1) {
      const series = block.series[i];
      if (series !== undefined && series.y.length !== block.x.length) {
        ctx.addIssue({
          code: 'custom',
          message: `Series "${series.name}" length (${series.y.length}) must match x length (${block.x.length}).`,
          path: ['series', i, 'y'],
        });
      }
    }
  });
export type VisualChartBlockInput = z.infer<typeof VisualChartBlockInputSchema>;

const VisualChartBlockResolvedSchema = z
  .object({
    kind: z.literal('chart'),
    chartType: VisualChartTypeSchema,
    title: BlockTitleSchema.optional(),
    unit: UnitSchema.optional(),
    stacked: z.boolean().optional(),
    x: z.array(LabelSchema).min(1).max(VISUAL_MAX_CHART_POINTS),
    series: z.array(VisualChartSeriesSchema).min(1).max(VISUAL_MAX_SERIES),
  })
  .strict()
  .superRefine((block, ctx) => {
    checkChartShape(block, ctx);
    for (let i = 0; i < block.series.length; i += 1) {
      const series = block.series[i];
      if (series !== undefined && series.y.length !== block.x.length) {
        ctx.addIssue({
          code: 'custom',
          message: `Series "${series.name}" length (${series.y.length}) must match x length (${block.x.length}).`,
          path: ['series', i, 'y'],
        });
      }
    }
  });
export type VisualChartBlock = z.infer<typeof VisualChartBlockResolvedSchema>;

const VisualTableBlockInputSchema = z
  .object({
    kind: z.literal('table'),
    title: BlockTitleSchema.nullish(),
    cols: z.array(LabelSchema).min(1).max(VISUAL_MAX_TABLE_COLS).nullish(),
    rows: z
      .array(z.array(VisualCellSchema).max(VISUAL_MAX_TABLE_COLS))
      .max(VISUAL_MAX_TABLE_ROWS)
      .nullish(),
    align: z.array(VisualAlignSchema).max(VISUAL_MAX_TABLE_COLS).nullish(),
    source: VisualSourceSchema.nullish(),
  })
  .loose()
  .superRefine((block, ctx) => {
    checkBlockKeys(block, TABLE_BLOCK_KEYS, ctx);
    if (block.source != null) return;
    if (block.cols == null || block.rows == null) {
      ctx.addIssue({
        code: 'custom',
        message: 'Table requires inline cols and rows, or a source file.',
      });
      return;
    }
    for (let i = 0; i < block.rows.length; i += 1) {
      const row = block.rows[i];
      if (row !== undefined && row.length !== block.cols.length) {
        ctx.addIssue({
          code: 'custom',
          message: `Row ${i} has ${row.length} cells; expected ${block.cols.length}.`,
          path: ['rows', i],
        });
      }
    }
  });
export type VisualTableBlockInput = z.infer<typeof VisualTableBlockInputSchema>;

const VisualTableBlockResolvedSchema = z
  .object({
    kind: z.literal('table'),
    title: BlockTitleSchema.optional(),
    cols: z.array(LabelSchema).min(1).max(VISUAL_MAX_TABLE_COLS),
    rows: z.array(z.array(VisualCellSchema).max(VISUAL_MAX_TABLE_COLS)).max(VISUAL_MAX_TABLE_ROWS),
    align: z.array(VisualAlignSchema).max(VISUAL_MAX_TABLE_COLS).optional(),
  })
  .strict()
  .superRefine((block, ctx) => {
    for (let i = 0; i < block.rows.length; i += 1) {
      const row = block.rows[i];
      if (row !== undefined && row.length !== block.cols.length) {
        ctx.addIssue({
          code: 'custom',
          message: `Row ${i} has ${row.length} cells; expected ${block.cols.length}.`,
          path: ['rows', i],
        });
      }
    }
  });
export type VisualTableBlock = z.infer<typeof VisualTableBlockResolvedSchema>;

const VisualComparisonOptionInputSchema = z
  .object({
    name: z.string().min(1),
    badge: z.string().nullish(),
    highlight: z.boolean().nullish(),
    summary: z.string().nullish(),
    pros: z.array(z.string().min(1)).max(6).nullish(),
    cons: z.array(z.string().min(1)).max(6).nullish(),
  })
  .strict();

const VisualComparisonCriterionInputSchema = z
  .object({
    label: z.string().min(1),
    values: z.array(VisualCellSchema).min(2).max(4),
  })
  .strict();

const VisualComparisonBlockInputSchema = z
  .object({
    kind: z.literal('comparison'),
    title: z.string().nullish(),
    options: z.array(VisualComparisonOptionInputSchema).min(2).max(4),
    criteria: z.array(VisualComparisonCriterionInputSchema).max(12).nullish(),
  })
  .loose()
  .superRefine((block, ctx) => {
    checkBlockKeys(block, COMPARISON_BLOCK_KEYS, ctx);
    if (block.criteria == null) return;
    for (let i = 0; i < block.criteria.length; i += 1) {
      const criterion = block.criteria[i];
      if (criterion !== undefined && criterion.values.length !== block.options.length) {
        ctx.addIssue({
          code: 'custom',
          message: `Criterion "${criterion.label}" has ${criterion.values.length} values; expected ${block.options.length}.`,
          path: ['criteria', i, 'values'],
        });
      }
    }
  });

const VisualComparisonOptionSchema = z
  .object({
    name: z.string().min(1),
    badge: z.string().optional(),
    highlight: z.boolean().optional(),
    summary: z.string().optional(),
    pros: z.array(z.string().min(1)).max(6).optional(),
    cons: z.array(z.string().min(1)).max(6).optional(),
  })
  .strict();
export type VisualComparisonOption = z.infer<typeof VisualComparisonOptionSchema>;

const VisualComparisonCriterionSchema = z
  .object({
    label: z.string().min(1),
    values: z.array(VisualCellSchema).min(2).max(4),
  })
  .strict();
export type VisualComparisonCriterion = z.infer<typeof VisualComparisonCriterionSchema>;

const VisualComparisonBlockSchema = z
  .object({
    kind: z.literal('comparison'),
    title: z.string().optional(),
    options: z.array(VisualComparisonOptionSchema).min(2).max(4),
    criteria: z.array(VisualComparisonCriterionSchema).max(12).optional(),
  })
  .strict()
  .superRefine((block, ctx) => {
    if (block.criteria === undefined) return;
    for (let i = 0; i < block.criteria.length; i += 1) {
      const criterion = block.criteria[i];
      if (criterion !== undefined && criterion.values.length !== block.options.length) {
        ctx.addIssue({
          code: 'custom',
          message: `Criterion "${criterion.label}" has ${criterion.values.length} values; expected ${block.options.length}.`,
          path: ['criteria', i, 'values'],
        });
      }
    }
  });
export type VisualComparisonBlock = z.infer<typeof VisualComparisonBlockSchema>;

const VisualTimelineItemInputSchema = z
  .object({
    date: z.string().min(1),
    title: z.string().min(1),
    detail: z.string().nullish(),
    status: VisualTimelineStatusSchema.nullish(),
  })
  .strict();

const VisualTimelineBlockInputSchema = z
  .object({
    kind: z.literal('timeline'),
    title: z.string().nullish(),
    items: z.array(VisualTimelineItemInputSchema).min(1).max(16),
  })
  .loose()
  .superRefine((block, ctx) => {
    checkBlockKeys(block, TIMELINE_BLOCK_KEYS, ctx);
  });

const VisualTimelineItemSchema = z
  .object({
    date: z.string().min(1),
    title: z.string().min(1),
    detail: z.string().optional(),
    status: VisualTimelineStatusSchema.optional(),
  })
  .strict();
export type VisualTimelineItem = z.infer<typeof VisualTimelineItemSchema>;

const VisualTimelineBlockSchema = z
  .object({
    kind: z.literal('timeline'),
    title: z.string().optional(),
    items: z.array(VisualTimelineItemSchema).min(1).max(16),
  })
  .strict();
export type VisualTimelineBlock = z.infer<typeof VisualTimelineBlockSchema>;

const VisualCalloutBlockInputSchema = z
  .object({
    kind: z.literal('callout'),
    tone: VisualToneSchema,
    title: z.string().min(1),
    body: z.string().min(1),
    points: z.array(z.string().min(1)).max(6).nullish(),
  })
  .loose()
  .superRefine((block, ctx) => {
    checkBlockKeys(block, CALLOUT_BLOCK_KEYS, ctx);
  });

const VisualCalloutBlockSchema = z
  .object({
    kind: z.literal('callout'),
    tone: VisualToneSchema,
    title: z.string().min(1),
    body: z.string().min(1),
    points: z.array(z.string().min(1)).max(6).optional(),
  })
  .strict();
export type VisualCalloutBlock = z.infer<typeof VisualCalloutBlockSchema>;

export const VisualHandoffItemStatusSchema = z.enum(['published', 'unpublished', 'superseded']);
export type VisualHandoffItemStatus = z.infer<typeof VisualHandoffItemStatusSchema>;

const VisualHandoffItemInputSchema = z
  .object({
    label: z.string().min(1).max(160),
    deliverableId: z.string().min(1).max(128).nullish(),
    attachmentId: z.string().min(1).max(128).nullish(),
    status: VisualHandoffItemStatusSchema.nullish(),
    owner: z.string().min(1).max(80).nullish(),
    version: z.number().int().positive().nullish(),
    note: z.string().max(300).nullish(),
  })
  .strict();

export const VisualHandoffItemSchema = z
  .object({
    label: z.string().min(1).max(160),
    deliverableId: z.string().min(1).max(128).optional(),
    attachmentId: z.string().min(1).max(128).optional(),
    status: VisualHandoffItemStatusSchema.default('published'),
    owner: z.string().min(1).max(80).optional(),
    version: z.number().int().positive().optional(),
    note: z.string().max(300).optional(),
  })
  .strict();
export type VisualHandoffItem = z.infer<typeof VisualHandoffItemSchema>;

const VisualHandoffOpenItemInputSchema = z
  .object({
    item: z.string().min(1).max(240),
    owner: z.string().min(1).max(80).nullish(),
    blocker: z.string().max(240).nullish(),
  })
  .strict();

export const VisualHandoffOpenItemSchema = z
  .object({
    item: z.string().min(1).max(240),
    owner: z.string().min(1).max(80).optional(),
    blocker: z.string().max(240).optional(),
  })
  .strict();
export type VisualHandoffOpenItem = z.infer<typeof VisualHandoffOpenItemSchema>;

export const VisualDecisionOptionSchema = z
  .object({
    label: z.string().min(1).max(100),
    /** What the person's message says when they choose this option. */
    replyText: z.string().min(1).max(1000),
  })
  .strict();
export type VisualDecisionOption = z.infer<typeof VisualDecisionOptionSchema>;

const VisualHandoffDecisionInputSchema = z
  .object({
    id: z.string().min(1).max(64),
    question: z.string().min(1).max(300),
    recommendation: z.string().min(1).max(300).nullish(),
    consequence: z.string().min(1).max(300).nullish(),
    options: z.array(VisualDecisionOptionSchema).min(1).max(5),
  })
  .strict();

export const VisualHandoffDecisionSchema = z
  .object({
    id: z.string().min(1).max(64),
    question: z.string().min(1).max(300),
    recommendation: z.string().min(1).max(300).optional(),
    consequence: z.string().min(1).max(300).optional(),
    options: z.array(VisualDecisionOptionSchema).min(1).max(5),
  })
  .strict();
export type VisualHandoffDecision = z.infer<typeof VisualHandoffDecisionSchema>;

const VisualHandoffBlockInputSchema = z
  .object({
    kind: z.literal('handoff'),
    revision: z.number().int().positive().nullish(),
    outcome: z.string().min(1).max(600),
    readyToReview: z.array(VisualHandoffItemInputSchema).max(24).nullish(),
    stillOpen: z.array(VisualHandoffOpenItemInputSchema).max(24).nullish(),
    waitingOnYou: z.array(VisualHandoffDecisionInputSchema).max(12).nullish(),
  })
  .loose()
  .superRefine((block, ctx) => {
    checkBlockKeys(block, HANDOFF_BLOCK_KEYS, ctx);
  });

/**
 * First-class structured handoff block rendered in strict section order:
 * Outcome -> Ready to review -> Still open -> Waiting on you.
 */
export const VisualHandoffBlockSchema = z
  .object({
    kind: z.literal('handoff'),
    revision: z.number().int().positive().optional(),
    outcome: z.string().min(1).max(600),
    readyToReview: z.array(VisualHandoffItemSchema).max(24).default([]),
    stillOpen: z.array(VisualHandoffOpenItemSchema).max(24).default([]),
    waitingOnYou: z.array(VisualHandoffDecisionSchema).max(12).default([]),
  })
  .strict();
export type VisualHandoffBlock = z.infer<typeof VisualHandoffBlockSchema>;

export const VisualCheckStatusSchema = z.enum(['done', 'warning', 'failed', 'pending', 'skipped']);
export type VisualCheckStatus = z.infer<typeof VisualCheckStatusSchema>;

const VisualCheckItemInputSchema = z
  .object({
    label: z.string().min(1).max(160),
    /** Short outcome shown after an arrow, e.g. "27 pulled" or "27 matched". */
    result: z.string().min(1).max(240).nullish(),
    status: VisualCheckStatusSchema.nullish(),
  })
  .strict();

export const VisualCheckItemSchema = z
  .object({
    label: z.string().min(1).max(160),
    /** Short outcome shown after an arrow, e.g. "27 pulled" or "27 matched". */
    result: z.string().min(1).max(240).optional(),
    status: VisualCheckStatusSchema.default('done'),
  })
  .strict();
export type VisualCheckItem = z.infer<typeof VisualCheckItemSchema>;

const VisualChecksBlockInputSchema = z
  .object({
    kind: z.literal('checks'),
    title: z.string().min(1).max(120).nullish(),
    items: z.array(VisualCheckItemInputSchema).min(1).max(16),
  })
  .loose()
  .superRefine((block, ctx) => {
    checkBlockKeys(block, CHECKS_BLOCK_KEYS, ctx);
  });

/**
 * Compact completed-steps / verification checklist block, e.g.:
 *   ✓ Orders → 27 pulled
 *   ✓ Payments → 27 matched
 */
export const VisualChecksBlockSchema = z
  .object({
    kind: z.literal('checks'),
    title: z.string().min(1).max(120).optional(),
    items: z.array(VisualCheckItemSchema).min(1).max(16),
  })
  .strict();
export type VisualChecksBlock = z.infer<typeof VisualChecksBlockSchema>;

const VisualDiffBlockInputSchema = z
  .object({
    kind: z.literal('diff'),
    path: z.string().min(1).max(240),
    language: z.string().min(1).max(40).nullish(),
    diff: z.string().min(1).max(VISUAL_MAX_DIFF_CHARS),
  })
  .loose()
  .superRefine((block, ctx) => {
    checkBlockKeys(block, DIFF_BLOCK_KEYS, ctx);
  });

/**
 * One file's change as a unified diff, e.g. "what changed" at the end of a
 * coding task. `language` names the highlighter language; when it is left
 * out, the file's extension decides.
 */
export const VisualDiffBlockSchema = z
  .object({
    kind: z.literal('diff'),
    path: z.string().min(1).max(240),
    language: z.string().min(1).max(40).optional(),
    diff: z.string().min(1).max(VISUAL_MAX_DIFF_CHARS),
  })
  .strict();
export type VisualDiffBlock = z.infer<typeof VisualDiffBlockSchema>;

export const VisualBlockInputSchema = z.discriminatedUnion('kind', [
  VisualMetricsBlockInputSchema,
  VisualChartBlockInputSchema,
  VisualTableBlockInputSchema,
  VisualComparisonBlockInputSchema,
  VisualTimelineBlockInputSchema,
  VisualCalloutBlockInputSchema,
  VisualHandoffBlockInputSchema,
  VisualChecksBlockInputSchema,
  VisualDiffBlockInputSchema,
]);
export type VisualBlockInput = z.infer<typeof VisualBlockInputSchema>;

const VisualBlockResolvedSchema = z.discriminatedUnion('kind', [
  VisualMetricsBlockSchema,
  VisualChartBlockResolvedSchema,
  VisualTableBlockResolvedSchema,
  VisualComparisonBlockSchema,
  VisualTimelineBlockSchema,
  VisualCalloutBlockSchema,
  VisualHandoffBlockSchema,
  VisualChecksBlockSchema,
  VisualDiffBlockSchema,
]);
export type VisualBlock = z.infer<typeof VisualBlockResolvedSchema>;

const VisualSourceResolvedBlockSchema = z.discriminatedUnion('kind', [
  VisualChartBlockResolvedSchema,
  VisualTableBlockResolvedSchema,
]);
export type VisualSourceResolvedBlock = z.infer<typeof VisualSourceResolvedBlockSchema>;

export const PresentVisualInputSchema = z
  .object({
    title: z.string().min(1).max(160).nullish(),
    subtitle: z.string().min(1).max(300).nullish(),
    blocks: z.array(VisualBlockInputSchema).min(1).max(VISUAL_MAX_BLOCKS),
  })
  .strict();
export type PresentVisualInput = z.infer<typeof PresentVisualInputSchema>;

/**
 * Compact provider-facing JSON Schema (~3.1 KB vs ~7.4+ KB expanded discriminated
 * union) sent to model APIs on every turn. Runtime validation still enforces the
 * full strict `PresentVisualInputSchema` Zod contract.
 */
export const PRESENT_VISUAL_JSON_SCHEMA: Readonly<Record<string, unknown>> = {
  type: 'object',
  required: ['blocks'],
  additionalProperties: false,
  properties: {
    title: { type: 'string' },
    subtitle: { type: 'string' },
    blocks: {
      type: 'array',
      minItems: 1,
      maxItems: VISUAL_MAX_BLOCKS,
      description:
        'Each block has kind + only its own fields (no extra keys; subtitle is top-level only). ' +
        'metrics({title?,items:[{label,value,delta?,trend?:"up"|"down"|"neutral",note?,sparkline?:number[](2-24)}],max 6}); ' +
        'chart({chartType:"bar"|"hbar"|"line"|"area"|"donut",title?,unit?(<=20 chars),stacked?,x?,series?:[{name,y}],source?:{file,x,y,limit?}}); ' +
        'table({title?,cols?,rows?:cell[][],align?:("l"|"c"|"r")[],source?:{file,cols?,limit?}}); ' +
        'comparison({title?,options:[{name,badge?,highlight?,summary?,pros?,cons?}](2-4),criteria?:[{label,values}]}); ' +
        'timeline({title?,items:[{date,title,detail?,status?:"done"|"active"|"upcoming"|"blocked"}]}); ' +
        'callout({tone:"info"|"success"|"warning"|"danger",title,body,points?}); ' +
        'handoff({outcome,revision?,readyToReview?:[{label,deliverableId?,attachmentId?,status?:"published"|"unpublished"|"superseded",owner?,version?,note?}],stillOpen?:[{item,owner?,blocker?}],waitingOnYou?:[{id,question,recommendation?,consequence?,options:[{label,replyText}]}]}); ' +
        'checks({title?,items:[{label,result?,status?:"done"|"warning"|"failed"|"pending"|"skipped"}]}); ' +
        'diff({path,diff,language?}). ' +
        'Rules: x labels & cols <=80 chars; series.y length == x length; table rows are arrays matching cols length; criteria.values matches options length; donut takes 1 non-negative series; hbar <=30 x; handoff/diff have no title.',
      items: {
        type: 'object',
        required: ['kind'],
        properties: {
          kind: {
            type: 'string',
            enum: [
              'metrics',
              'chart',
              'table',
              'comparison',
              'timeline',
              'callout',
              'handoff',
              'checks',
              'diff',
            ],
          },
          title: { type: 'string' },
          items: { type: 'array', items: { type: 'object' } },
          chartType: { type: 'string', enum: ['bar', 'hbar', 'line', 'area', 'donut'] },
          unit: { type: 'string' },
          stacked: { type: 'boolean' },
          x: { type: 'array', items: { type: 'string' } },
          series: {
            type: 'array',
            items: {
              type: 'object',
              required: ['name', 'y'],
              properties: {
                name: { type: 'string' },
                y: { type: 'array', items: { type: ['number', 'null'] } },
              },
            },
          },
          cols: { type: 'array', items: { type: 'string' } },
          rows: { type: 'array', items: { type: 'array' } },
          align: { type: 'array', items: { type: 'string', enum: ['l', 'c', 'r'] } },
          source: {
            type: 'object',
            required: ['file'],
            properties: {
              file: { type: 'string' },
              x: { type: 'string' },
              y: { type: 'array', items: { type: 'string' } },
              cols: { type: 'array', items: { type: 'string' } },
              limit: { type: 'integer' },
            },
          },
          options: { type: 'array', items: { type: 'object' } },
          criteria: { type: 'array', items: { type: 'object' } },
          tone: { type: 'string', enum: ['info', 'success', 'warning', 'danger'] },
          body: { type: 'string' },
          points: { type: 'array', items: { type: 'string' } },
          outcome: { type: 'string' },
          revision: { type: 'integer' },
          readyToReview: { type: 'array', items: { type: 'object' } },
          stillOpen: { type: 'array', items: { type: 'object' } },
          waitingOnYou: { type: 'array', items: { type: 'object' } },
          path: { type: 'string' },
          language: { type: 'string' },
          diff: { type: 'string' },
        },
      },
    },
  },
};

/** Tool result stored only when at least one block used a workspace `source` file. */
export const VisualResolvedOutputSchema = z
  .object({
    version: z.literal(1),
    resolved: z.record(z.string(), VisualSourceResolvedBlockSchema),
    sources: z.array(z.string().min(1).max(240)).min(1).max(VISUAL_MAX_BLOCKS),
    notes: z.array(z.string().min(1).max(VISUAL_MAX_NOTE_CHARS)).max(VISUAL_MAX_BLOCKS).optional(),
  })
  .strict();
export type VisualResolvedOutput = z.infer<typeof VisualResolvedOutputSchema>;

/** Canonical visual structure consumed identically by Desktop and Telegram renderers. */
export const VisualPayloadSchema = z
  .object({
    version: z.literal(1),
    title: z.string().min(1).max(160).optional(),
    subtitle: z.string().min(1).max(300).optional(),
    blocks: z.array(VisualBlockResolvedSchema).min(1).max(VISUAL_MAX_BLOCKS),
    sources: z.array(z.string().min(1).max(240)).max(VISUAL_MAX_BLOCKS).optional(),
    notes: z.array(z.string().min(1).max(VISUAL_MAX_NOTE_CHARS)).max(VISUAL_MAX_BLOCKS).optional(),
  })
  .strict();
export type VisualPayload = z.infer<typeof VisualPayloadSchema>;

/** True when any block in the tool input references a workspace file. */
export function hasVisualSource(input: PresentVisualInput): boolean {
  return input.blocks.some(
    (block) => (block.kind === 'chart' || block.kind === 'table') && block.source != null,
  );
}

function parseJsonIfString(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/**
 * Merge a `present_visual` tool call's arguments with any server-resolved `source`
 * snapshot from its tool result. Returns `null` when the input is invalid or a
 * file-backed block has no valid resolved output.
 */
export function resolveVisualForRender(input: unknown, output?: unknown): VisualPayload | null {
  const parsedInput = PresentVisualInputSchema.safeParse(input);
  if (!parsedInput.success) return null;

  const data = parsedInput.data;
  const needsResolved = hasVisualSource(data);
  let resolvedOutput: VisualResolvedOutput | undefined;
  if (needsResolved) {
    const parsedOutput = VisualResolvedOutputSchema.safeParse(parseJsonIfString(output));
    if (!parsedOutput.success) return null;
    resolvedOutput = parsedOutput.data;
  }

  const blocks: VisualBlock[] = [];
  for (let i = 0; i < data.blocks.length; i += 1) {
    const block = data.blocks[i];
    if (block === undefined) continue;
    switch (block.kind) {
      case 'metrics':
        blocks.push({
          kind: 'metrics',
          ...(block.title != null && { title: block.title }),
          items: block.items.map((item) => ({
            label: item.label,
            value: item.value,
            ...(item.delta != null && { delta: item.delta }),
            ...(item.trend != null && { trend: item.trend }),
            ...(item.note != null && { note: item.note }),
            ...(item.sparkline != null && { sparkline: item.sparkline }),
          })),
        });
        break;
      case 'chart':
        if (block.source != null) {
          const resolved = resolvedOutput?.resolved[String(i)];
          if (resolved === undefined || resolved.kind !== 'chart') return null;
          blocks.push(resolved);
        } else if (block.x != null && block.series != null) {
          blocks.push({
            kind: 'chart',
            chartType: block.chartType,
            ...(block.title != null && { title: block.title }),
            ...(block.unit != null && { unit: block.unit }),
            ...(block.stacked != null && { stacked: block.stacked }),
            x: block.x.map((value) => String(value)),
            series: block.series.map((series) => ({ name: series.name, y: series.y })),
          });
        } else {
          return null;
        }
        break;
      case 'table':
        if (block.source != null) {
          const resolved = resolvedOutput?.resolved[String(i)];
          if (resolved === undefined || resolved.kind !== 'table') return null;
          blocks.push(resolved);
        } else if (block.cols != null && block.rows != null) {
          blocks.push({
            kind: 'table',
            ...(block.title != null && { title: block.title }),
            cols: block.cols,
            rows: block.rows,
            ...(block.align != null && { align: block.align }),
          });
        } else {
          return null;
        }
        break;
      case 'comparison':
        blocks.push({
          kind: 'comparison',
          ...(block.title != null && { title: block.title }),
          options: block.options.map((option) => ({
            name: option.name,
            ...(option.badge != null && { badge: option.badge }),
            ...(option.highlight != null && { highlight: option.highlight }),
            ...(option.summary != null && { summary: option.summary }),
            ...(option.pros != null && { pros: option.pros }),
            ...(option.cons != null && { cons: option.cons }),
          })),
          ...(block.criteria != null && {
            criteria: block.criteria.map((criterion) => ({
              label: criterion.label,
              values: criterion.values,
            })),
          }),
        });
        break;
      case 'timeline':
        blocks.push({
          kind: 'timeline',
          ...(block.title != null && { title: block.title }),
          items: block.items.map((item) => ({
            date: item.date,
            title: item.title,
            ...(item.detail != null && { detail: item.detail }),
            ...(item.status != null && { status: item.status }),
          })),
        });
        break;
      case 'callout':
        blocks.push({
          kind: 'callout',
          tone: block.tone,
          title: block.title,
          body: block.body,
          ...(block.points != null && { points: block.points }),
        });
        break;
      case 'handoff':
        blocks.push({
          kind: 'handoff',
          ...(block.revision != null && { revision: block.revision }),
          outcome: block.outcome,
          readyToReview: (block.readyToReview ?? []).map((item) => ({
            label: item.label,
            ...(item.deliverableId != null && { deliverableId: item.deliverableId }),
            ...(item.attachmentId != null && { attachmentId: item.attachmentId }),
            status: item.status ?? 'published',
            ...(item.owner != null && { owner: item.owner }),
            ...(item.version != null && { version: item.version }),
            ...(item.note != null && { note: item.note }),
          })),
          stillOpen: (block.stillOpen ?? []).map((open) => ({
            item: open.item,
            ...(open.owner != null && { owner: open.owner }),
            ...(open.blocker != null && { blocker: open.blocker }),
          })),
          waitingOnYou: (block.waitingOnYou ?? []).map((decision) => ({
            id: decision.id,
            question: decision.question,
            ...(decision.recommendation != null && { recommendation: decision.recommendation }),
            ...(decision.consequence != null && { consequence: decision.consequence }),
            options: decision.options.map((option) => ({
              label: option.label,
              replyText: option.replyText,
            })),
          })),
        });
        break;
      case 'checks':
        blocks.push({
          kind: 'checks',
          ...(block.title != null && { title: block.title }),
          items: block.items.map((item) => ({
            label: item.label,
            ...(item.result != null && { result: item.result }),
            status: item.status ?? 'done',
          })),
        });
        break;
      case 'diff':
        blocks.push({
          kind: 'diff',
          path: block.path,
          ...(block.language != null && { language: block.language }),
          diff: block.diff,
        });
        break;
    }
  }

  const payload: VisualPayload = {
    version: 1,
    ...(data.title != null && { title: data.title }),
    ...(data.subtitle != null && { subtitle: data.subtitle }),
    blocks,
    ...(resolvedOutput !== undefined && { sources: resolvedOutput.sources }),
    ...(resolvedOutput?.notes !== undefined &&
      resolvedOutput.notes.length > 0 && { notes: resolvedOutput.notes }),
  };
  const checked = VisualPayloadSchema.safeParse(payload);
  return checked.success ? checked.data : null;
}

function formatNumber(value: number): string {
  return Number.isInteger(value)
    ? value.toLocaleString('en-US')
    : Number(value.toFixed(2)).toLocaleString('en-US');
}

function formatUnitValue(value: number | null, unit?: string): string {
  if (value === null) return '—';
  const text = formatNumber(value);
  if (unit === undefined || unit === '') return text;
  if (/^[$€£¥]/.test(unit)) return `${unit}${text}`;
  if (unit === '%') return `${text}%`;
  return `${text} ${unit}`;
}

function formatCell(cell: VisualCell | undefined): string {
  if (cell === undefined || cell === null) return '—';
  if (typeof cell === 'boolean') return cell ? 'Yes' : 'No';
  if (typeof cell === 'number') return formatNumber(cell);
  return cell;
}

function trendArrow(trend?: VisualTrend): string {
  if (trend === 'up') return ' ↑';
  if (trend === 'down') return ' ↓';
  return '';
}

function statusTag(status?: VisualTimelineStatus): string {
  switch (status) {
    case 'done':
      return '[done] ';
    case 'active':
      return '[active] ';
    case 'blocked':
      return '[blocked] ';
    case 'upcoming':
      return '[upcoming] ';
    default:
      return '';
  }
}

/**
 * Render a resolved visual into a clean, mobile-friendly plain-text summary
 * for Telegram and other non-desktop surfaces.
 */
export function formatVisualSummary(payload: VisualPayload): string {
  const sections: string[] = [];

  if (payload.title !== undefined || payload.subtitle !== undefined) {
    const headerLines: string[] = [];
    if (payload.title !== undefined) headerLines.push(`── ${payload.title} ──`);
    if (payload.subtitle !== undefined) headerLines.push(payload.subtitle);
    sections.push(headerLines.join('\n'));
  }

  for (const block of payload.blocks) {
    switch (block.kind) {
      case 'metrics': {
        const lines: string[] = [];
        if (block.title !== undefined) lines.push(block.title);
        for (const item of block.items) {
          const val = typeof item.value === 'number' ? formatNumber(item.value) : item.value;
          const delta = item.delta !== undefined ? ` (${item.delta}${trendArrow(item.trend)})` : '';
          const note = item.note !== undefined ? ` — ${item.note}` : '';
          lines.push(`• ${item.label}: ${val}${delta}${note}`);
        }
        sections.push(lines.join('\n'));
        break;
      }
      case 'chart': {
        const lines: string[] = [];
        const unitSuffix = block.unit !== undefined ? ` (${block.unit})` : '';
        if (block.title !== undefined) lines.push(`${block.title}${unitSuffix}`);
        const maxRows = 20;
        const shownCount = Math.min(block.x.length, maxRows);
        for (let i = 0; i < shownCount; i += 1) {
          const label = block.x[i] ?? '';
          if (block.series.length === 1) {
            const first = block.series[0];
            lines.push(`• ${label}: ${formatUnitValue(first?.y[i] ?? null, block.unit)}`);
          } else {
            const values = block.series
              .map((s) => `${s.name} ${formatUnitValue(s.y[i] ?? null, block.unit)}`)
              .join(' | ');
            lines.push(`• ${label}: ${values}`);
          }
        }
        if (block.x.length > maxRows) {
          lines.push(`… (+${block.x.length - maxRows} more points in Crewaid)`);
        }
        sections.push(lines.join('\n'));
        break;
      }
      case 'table': {
        const lines: string[] = [];
        if (block.title !== undefined) lines.push(block.title);
        const maxRows = 20;
        const shownRows = block.rows.slice(0, maxRows);
        if (block.cols.length <= 3) {
          lines.push(block.cols.join(' | '));
          for (const row of shownRows) {
            lines.push(row.map((cell) => formatCell(cell)).join(' | '));
          }
        } else {
          for (const row of shownRows) {
            const lead = formatCell(row[0]);
            const rest = block.cols
              .slice(1)
              .map((col, idx) => `${col}: ${formatCell(row[idx + 1])}`)
              .join(', ');
            lines.push(`• ${lead}${rest === '' ? '' : ` — ${rest}`}`);
          }
        }
        if (block.rows.length > maxRows) {
          lines.push(`… (+${block.rows.length - maxRows} more rows in Crewaid)`);
        }
        sections.push(lines.join('\n'));
        break;
      }
      case 'comparison': {
        const lines: string[] = [];
        if (block.title !== undefined) lines.push(block.title);
        for (const option of block.options) {
          const badge = option.badge !== undefined ? ` [${option.badge}]` : '';
          const rec =
            option.highlight === true && option.badge === undefined ? ' [Recommended]' : '';
          const summary = option.summary !== undefined ? ` — ${option.summary}` : '';
          lines.push(`• ${option.name}${badge}${rec}${summary}`);
          if (option.pros !== undefined && option.pros.length > 0) {
            lines.push(`  + ${option.pros.join('; ')}`);
          }
          if (option.cons !== undefined && option.cons.length > 0) {
            lines.push(`  - ${option.cons.join('; ')}`);
          }
        }
        if (block.criteria !== undefined && block.criteria.length > 0) {
          for (const criterion of block.criteria) {
            const pairs = block.options
              .map((opt, idx) => `${opt.name}: ${formatCell(criterion.values[idx])}`)
              .join(' | ');
            lines.push(`  ${criterion.label} — ${pairs}`);
          }
        }
        sections.push(lines.join('\n'));
        break;
      }
      case 'timeline': {
        const lines: string[] = [];
        if (block.title !== undefined) lines.push(block.title);
        for (const item of block.items) {
          const detail = item.detail !== undefined ? ` — ${item.detail}` : '';
          lines.push(`• ${item.date}: ${statusTag(item.status)}${item.title}${detail}`);
        }
        sections.push(lines.join('\n'));
        break;
      }
      case 'callout': {
        const tag = block.tone.toUpperCase();
        const lines: string[] = [`[${tag}] ${block.title}`, block.body];
        if (block.points !== undefined) {
          for (const point of block.points) lines.push(`• ${point}`);
        }
        sections.push(lines.join('\n'));
        break;
      }
      case 'handoff': {
        const lines: string[] = [
          block.revision !== undefined ? `Outcome (v${block.revision}):` : 'Outcome:',
          block.outcome,
        ];
        if (block.readyToReview.length > 0) {
          lines.push('', 'Ready to review:');
          for (const item of block.readyToReview) {
            const ver = item.version !== undefined ? ` (v${item.version})` : '';
            const tag = item.status === 'unpublished' ? ' [Unpublished]' : item.status === 'superseded' ? ' [Superseded]' : '';
            const owner = item.owner !== undefined ? ` — ${item.owner}` : '';
            lines.push(`• ${item.label}${ver}${tag}${owner}`);
          }
        }
        if (block.stillOpen.length > 0) {
          lines.push('', 'Still open:');
          for (const open of block.stillOpen) {
            const owner = open.owner !== undefined ? ` (${open.owner})` : '';
            const blocker = open.blocker !== undefined ? ` — ${open.blocker}` : '';
            lines.push(`• ${open.item}${owner}${blocker}`);
          }
        }
        if (block.waitingOnYou.length > 0) {
          lines.push('', 'Waiting on you:');
          for (const decision of block.waitingOnYou) {
            lines.push(`• ${decision.question}`);
            if (decision.recommendation !== undefined) {
              lines.push(`  Recommendation: ${decision.recommendation}`);
            }
            if (decision.consequence !== undefined) {
              lines.push(`  Impact: ${decision.consequence}`);
            }
            for (const option of decision.options) lines.push(`  - ${option.label}`);
          }
        }
        sections.push(lines.join('\n'));
        break;
      }
      case 'checks': {
        const lines: string[] = [];
        if (block.title !== undefined) lines.push(block.title);
        for (const item of block.items) {
          const mark =
            item.status === 'done'
              ? '✓'
              : item.status === 'warning'
                ? '⚠'
                : item.status === 'failed'
                  ? '✗'
                  : item.status === 'skipped'
                    ? '–'
                    : '○';
          const outcome = item.result !== undefined ? ` → ${item.result}` : '';
          lines.push(`${mark} ${item.label}${outcome}`);
        }
        sections.push(lines.join('\n'));
        break;
      }
      case 'diff': {
        const maxLines = 20;
        const diffLines = block.diff.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
        const lines = [block.path, ...diffLines.slice(0, maxLines)];
        if (diffLines.length > maxLines) {
          lines.push(`… (+${diffLines.length - maxLines} more lines in Crewaid)`);
        }
        sections.push(lines.join('\n'));
        break;
      }
    }
  }

  if (payload.notes !== undefined && payload.notes.length > 0) {
    sections.push(payload.notes.join('\n'));
  }

  return sections.filter((section) => section !== '').join('\n\n');
}

/**
 * Concise model-facing confirmation for file-backed `present_visual` calls so
 * the bot can write an accurate takeaway without raw rows entering context.
 */
export function summarizeResolvedVisualForModel(output: VisualResolvedOutput): string {
  const parts: string[] = [VISUAL_INLINE_ACK];
  const entries = Object.entries(output.resolved);
  for (const [, block] of entries) {
    if (block.kind === 'chart') {
      const stats = block.series.map((series) => {
        const nums = series.y.filter((v): v is number => v !== null);
        if (nums.length === 0) return `${series.name}: no numeric values`;
        let min = nums[0]!;
        let max = nums[0]!;
        let sum = 0;
        for (const n of nums) {
          if (n < min) min = n;
          if (n > max) max = n;
          sum += n;
        }
        return `${series.name} (min ${formatNumber(min)}, max ${formatNumber(max)}, total ${formatNumber(sum)})`;
      });
      const label = block.title !== undefined ? `"${block.title}" ` : '';
      parts.push(
        `Resolved ${block.chartType} chart ${label}with ${block.x.length} points: ${stats.join('; ')}.`,
      );
    } else {
      const label = block.title !== undefined ? `"${block.title}" ` : '';
      parts.push(
        `Resolved table ${label}with ${block.rows.length} rows and ${block.cols.length} columns (${block.cols.join(', ')}).`,
      );
    }
  }
  if (output.notes !== undefined && output.notes.length > 0) {
    parts.push(output.notes.join(' '));
  }
  return parts.join(' ');
}
