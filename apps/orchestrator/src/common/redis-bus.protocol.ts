import { z } from 'zod';
import {
  CuidSchema,
  EpochMsSchema,
  RecordingStatePayloadSchema,
  SkillCompiledPayloadSchema,
  UsageNoticePayloadSchema,
  RunSettledPayloadSchema,
} from '@crewaid/shared';

export const WS_FRAME_CHANNEL = 'ws-frame';
export const WORK_NUDGE_CHANNEL = 'work-nudge';
const REPLY_CHANNEL_SEGMENT = 'reply';

/**
 * Qualifies a logical bus channel under `CREWAID_REDIS_BUS_PREFIX`.
 * Kept separate from `CREWAID_BULL_PREFIX` so pub/sub channels never collide
 * with BullMQ key namespaces.
 */
export function redisBusChannel(prefix: string, channel: string): string {
  const prefixWithSep = `${prefix}:`;
  return channel.startsWith(prefixWithSep) ? channel : `${prefixWithSep}${channel}`;
}

export function redisBusReplyChannel(prefix: string, instanceId: string): string {
  return `${prefix}:${REPLY_CHANNEL_SEGMENT}:${instanceId}`;
}

const envelope = { v: z.literal(1), eventId: z.uuid() };
const botEnvelope = { ...envelope, botId: CuidSchema };

/** Only identifiers and closed metadata cross Redis. Names, messages, approval
 * arguments and replies are read from owner-scoped rows by each API process. */
export const WsFrameBridgeEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...botEnvelope,
    kind: z.literal('recording.state'),
    ts: EpochMsSchema,
    payload: RecordingStatePayloadSchema.pick({ recordingId: true, state: true }).strict(),
  }),
  z.strictObject({
    ...botEnvelope,
    kind: z.literal('skill.compiled'),
    ts: EpochMsSchema,
    payload: SkillCompiledPayloadSchema.pick({ recordingId: true, skillId: true }).strict(),
  }),
  z.strictObject({
    ...envelope,
    kind: z.literal('task.changed'),
    userId: CuidSchema,
    ts: EpochMsSchema,
    payload: z.strictObject({ taskId: CuidSchema }),
  }),
  z.strictObject({
    ...envelope,
    kind: z.literal('project.changed'),
    userId: CuidSchema,
    ts: EpochMsSchema,
    payload: z.strictObject({ projectId: CuidSchema }),
  }),
  z.strictObject({
    ...envelope,
    kind: z.literal('goal.changed'),
    userId: CuidSchema,
    ts: EpochMsSchema,
    payload: z.strictObject({ goalId: CuidSchema }),
  }),
  z.strictObject({
    ...envelope,
    kind: z.literal('usage.notice'),
    userId: CuidSchema,
    ts: EpochMsSchema,
    payload: UsageNoticePayloadSchema.pick({ kind: true, level: true, resetsAt: true }).strict(),
  }),
  z.strictObject({
    ...botEnvelope,
    kind: z.literal('rehydrate-message'),
    messageId: CuidSchema,
  }),
  z.strictObject({
    ...botEnvelope,
    kind: z.literal('rehydrate-approval'),
    runId: CuidSchema,
    toolCallId: CuidSchema,
  }),
  z.strictObject({
    ...botEnvelope,
    kind: z.literal('rehydrate-settled'),
    ...RunSettledPayloadSchema.pick({
      threadId: true,
      runId: true,
      outcome: true,
      messageIds: true,
    }).shape,
  }),
]);
export type WsFrameBridgeEvent = z.infer<typeof WsFrameBridgeEventSchema>;

/** Best-effort wake-up on `${redisBusPrefix}:work-nudge` over durable DB rows. */
export const WorkNudgeEventSchema = z
  .object({
    v: z.literal(1),
    kind: z.enum(['autostart', 'trigger']),
    userId: CuidSchema,
    taskId: CuidSchema,
  })
  .strict();
export type WorkNudgeEvent = z.infer<typeof WorkNudgeEventSchema>;

export const RedisBusRequestEnvelopeSchema = z
  .object({
    v: z.literal(1),
    correlationId: z.uuid(),
    replyTo: z.string().min(1).max(256),
    fromInstanceId: z.uuid(),
    payload: z.unknown(),
  })
  .strict();
export type RedisBusRequestEnvelope = z.infer<typeof RedisBusRequestEnvelopeSchema>;

export const RedisBusReplyEnvelopeSchema = z
  .object({
    v: z.literal(1),
    correlationId: z.uuid(),
    ok: z.boolean(),
    payload: z.unknown().optional(),
  })
  .strict();
export type RedisBusReplyEnvelope = z.infer<typeof RedisBusReplyEnvelopeSchema>;
