import { z } from 'zod';
import { CuidSchema, DateTimeSchema, TimezoneSchema } from './primitives.js';

export const PROACTIVE_CADENCES = [
  'DAILY',
  'EVERY_2_DAYS',
  'EVERY_3_DAYS',
  'WEEKLY',
  'CUSTOM_DAYS',
] as const;
export const ProactiveCadenceSchema = z.enum(PROACTIVE_CADENCES);
export type ProactiveCadence = z.infer<typeof ProactiveCadenceSchema>;

export const PROACTIVE_MODES = ['CHECKIN_ONLY', 'HYBRID'] as const;
export const ProactiveModeSchema = z.enum(PROACTIVE_MODES);
export type ProactiveMode = z.infer<typeof ProactiveModeSchema>;

export const INITIATIVE_KINDS = ['CHECK_IN', 'SUGGESTION', 'PREPARED_BRIEF'] as const;
export const InitiativeKindSchema = z.enum(INITIATIVE_KINDS);
export type InitiativeKind = z.infer<typeof InitiativeKindSchema>;

export const INITIATIVE_STATUSES = [
  'PROPOSED',
  'ACCEPTED',
  'ENGAGED',
  'SKIPPED',
  'DISMISSED_ANGLE',
  'IGNORED',
] as const;
export const InitiativeStatusSchema = z.enum(INITIATIVE_STATUSES);
export type InitiativeStatus = z.infer<typeof InitiativeStatusSchema>;

export const PROACTIVE_RESPOND_ACTIONS = [
  'accept',
  'skip',
  'dismiss_angle',
  'undismiss',
] as const;
export const ProactiveRespondActionSchema = z.enum(PROACTIVE_RESPOND_ACTIONS);
export type ProactiveRespondAction = z.infer<typeof ProactiveRespondActionSchema>;

export const PROACTIVE_RUN_OUTCOMES = [
  'delivered',
  'silent',
  'suppressed',
  'prep_empty',
  'busy',
  'no_model',
] as const;
export const ProactiveRunOutcomeSchema = z.enum(PROACTIVE_RUN_OUTCOMES);
export type ProactiveRunOutcome = z.infer<typeof ProactiveRunOutcomeSchema>;

const HourSchema = z.number().int().min(0).max(23);
const IsoWeekdaySchema = z.number().int().min(1).max(7);
const CustomDaysSchema = z
  .array(IsoWeekdaySchema)
  .max(7)
  .refine((days) => new Set(days).size === days.length, 'customDays must be unique');

export const ProactiveSettingsSchema = z.object({
  userId: CuidSchema,
  enabled: z.boolean(),
  cadence: ProactiveCadenceSchema,
  customDays: CustomDaysSchema,
  preferredHour: HourSchema,
  quietStartHour: HourSchema,
  quietEndHour: HourSchema,
  mode: ProactiveModeSchema,
  maxPerWeek: z.number().int().min(1).max(14),
  pauseAfterIgnored: z.number().int().min(0).max(5),
  mutedBotIds: z.array(CuidSchema),
  lastEvaluatedAt: DateTimeSchema.nullable(),
  lastDeliveredAt: DateTimeSchema.nullable(),
  nextDueAt: DateTimeSchema.nullable(),
  pausedByBackoffAt: DateTimeSchema.nullable(),
  consecutiveIgnored: z.number().int().nonnegative(),
  updatedAt: DateTimeSchema,
});
export type ProactiveSettings = z.infer<typeof ProactiveSettingsSchema>;

export const UpdateProactiveSettingsBodySchema = z
  .object({
    enabled: z.boolean().optional(),
    cadence: ProactiveCadenceSchema.optional(),
    customDays: CustomDaysSchema.optional(),
    preferredHour: HourSchema.optional(),
    quietStartHour: HourSchema.optional(),
    quietEndHour: HourSchema.optional(),
    mode: ProactiveModeSchema.optional(),
    maxPerWeek: z.number().int().min(1).max(14).optional(),
    pauseAfterIgnored: z.number().int().min(0).max(5).optional(),
    mutedBotIds: z.array(CuidSchema).max(200).optional(),
    resumeBackoff: z.literal(true).optional(),
  })
  .strict()
  .refine(
    (body) =>
      body.cadence !== 'CUSTOM_DAYS' || (body.customDays !== undefined && body.customDays.length > 0),
    'customDays must be non-empty when cadence is CUSTOM_DAYS',
  )
  .refine(
    (body) => body.customDays === undefined || body.cadence !== 'CUSTOM_DAYS' || body.customDays.length > 0,
    'customDays must not be empty',
  );
export type UpdateProactiveSettingsBody = z.infer<typeof UpdateProactiveSettingsBodySchema>;

export const ProactiveSettingsResponseSchema = z.object({
  settings: ProactiveSettingsSchema,
  effectiveTimezone: TimezoneSchema,
  modelReady: z.boolean(),
  crew: z.array(
    z.object({
      id: CuidSchema,
      name: z.string().min(1).max(120),
      role: z.string().max(160),
    }),
  ),
});
export type ProactiveSettingsResponse = z.infer<typeof ProactiveSettingsResponseSchema>;

export const InitiativeSummarySchema = z.object({
  id: CuidSchema,
  kind: InitiativeKindSchema,
  status: InitiativeStatusSchema,
  topicKey: z.string().min(1).max(80),
  title: z.string().min(1).max(120),
  summary: z.string().min(1).max(16_000),
  rationale: z.string().max(4_000).nullable(),
  targetBotId: CuidSchema.nullable(),
  targetBotName: z.string().min(1).max(120).nullable(),
  goalId: CuidSchema.nullable(),
  mainMessageId: CuidSchema.nullable(),
  deliverableIds: z.array(CuidSchema),
  feedbackNote: z.string().max(500).nullable(),
  resolvedAt: DateTimeSchema.nullable(),
  createdAt: DateTimeSchema,
});
export type InitiativeSummary = z.infer<typeof InitiativeSummarySchema>;

export const ProactiveInitiativesQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).optional(),
    status: InitiativeStatusSchema.optional(),
  })
  .strict();
export type ProactiveInitiativesQuery = z.infer<typeof ProactiveInitiativesQuerySchema>;

export const ProactiveInitiativesResponseSchema = z.object({
  initiatives: z.array(InitiativeSummarySchema),
});
export type ProactiveInitiativesResponse = z.infer<typeof ProactiveInitiativesResponseSchema>;

export const ProactiveRespondBodySchema = z
  .object({
    action: ProactiveRespondActionSchema,
    note: z.string().trim().min(1).max(500).optional(),
  })
  .strict();
export type ProactiveRespondBody = z.infer<typeof ProactiveRespondBodySchema>;

export const ProactiveRespondResponseSchema = z.object({
  ok: z.literal(true),
  status: InitiativeStatusSchema,
  idempotent: z.boolean(),
});
export type ProactiveRespondResponse = z.infer<typeof ProactiveRespondResponseSchema>;

export const ProactiveRunResponseSchema = z.object({
  outcome: ProactiveRunOutcomeSchema,
  initiative: InitiativeSummarySchema.optional(),
});
export type ProactiveRunResponse = z.infer<typeof ProactiveRunResponseSchema>;

export const ProactiveHandoffResponseSchema = z.object({
  botId: CuidSchema,
  threadId: CuidSchema,
  messageId: CuidSchema,
});
export type ProactiveHandoffResponse = z.infer<typeof ProactiveHandoffResponseSchema>;
