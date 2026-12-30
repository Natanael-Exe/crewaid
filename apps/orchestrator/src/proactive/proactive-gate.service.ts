import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { z } from 'zod';
import type { ProactiveMode } from '@crewaid/shared';
import { ModelResolutionService } from '../models/model-resolution.service.js';
import { askModelText } from '../models/text-call.js';
import { answerInstructions, parseJsonAnswer } from '../models/structured-answer.js';
import {
  AI_TELEMETRY,
  projectUsageForEvent,
  type AiTelemetrySink,
} from '../telemetry/ai-telemetry.js';
import type { NormalizedUsage } from '../models/tanstack/usage.js';
import type { CrewDigest } from './crew-digest.service.js';

const STAGE1_TIMEOUT_MS = 60_000;

/** What the model is asked to answer. `evaluate` stays silent on anything else. */
export const Stage1RawSchema = z.object({
  decision: z.enum(['SILENT', 'CHECK_IN', 'SUGGESTION', 'PREP_AND_PROPOSE']),
  topicKey: z.string().min(1).max(120).optional(),
  title: z.string().min(1).max(160).optional(),
  reason: z.string().max(1_000).optional(),
  goalId: z.string().nullable().optional(),
  targetBotId: z.string().nullable().optional(),
  questionOrPitch: z.string().max(4_000).optional(),
  prepObjective: z.string().max(4_000).optional(),
});

export type GateDecisionOutcome = {
  readonly kind: 'decision';
  readonly decision: 'CHECK_IN' | 'SUGGESTION' | 'PREP_AND_PROPOSE';
  readonly topicKey: string;
  readonly title: string;
  readonly rationale: string | null;
  readonly goalId: string | null;
  readonly targetBotId: string | null;
  readonly questionOrPitch: string;
  readonly prepObjective: string | null;
};

export type GateOutcome =
  | { readonly kind: 'silent' }
  | { readonly kind: 'suppressed'; readonly topicKey: string; readonly reason: string }
  | GateDecisionOutcome;

export function normalizeTopicKey(raw: string | undefined, fallbackTitle?: string): string {
  const source = (raw ?? fallbackTitle ?? 'general-checkin').trim().toLowerCase();
  const slug = source
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/, '');
  if (slug.length >= 3) return slug;
  return 'general-checkin';
}

/**
 * Runs Stage 1 utility-model reflection over the Cross-Crew Digest and
 * enforces hard server-side topic, cooldown, mode, and specialist guards.
 */
@Injectable()
export class ProactiveGateService {
  private readonly logger = new Logger(ProactiveGateService.name);

  constructor(
    @Inject(ModelResolutionService) private readonly models: ModelResolutionService,
    @Optional() @Inject(AI_TELEMETRY) private readonly telemetry?: AiTelemetrySink,
  ) {}

  async evaluate(
    userId: string,
    mode: ProactiveMode,
    digest: CrewDigest,
  ): Promise<GateOutcome> {
    const model = await this.models.resolveUtility(userId);
    const started = Date.now();
    let reportedUsage: NormalizedUsage | null = null;
    const deadline = AbortSignal.timeout(STAGE1_TIMEOUT_MS);

    const record = (outcome: 'success' | 'error' | 'interrupted', errorCode?: string) => {
      try {
        const projected =
          reportedUsage === null
            ? {
                inputTokens: null,
                outputTokens: null,
                totalTokens: null,
                cachedInputTokens: null,
                cacheCreationTokens: null,
                usageUnknown: true,
              }
            : projectUsageForEvent({
                inputTokens: reportedUsage.inputTokens,
                outputTokens: reportedUsage.outputTokens,
                totalTokens: reportedUsage.inputTokens + reportedUsage.outputTokens,
                cacheReadTokens: reportedUsage.cachedInputTokens,
                cacheWriteTokens: reportedUsage.cacheCreationTokens,
                usageUnknown: false,
              });
        void Promise.resolve(
          this.telemetry?.record({
            schemaVersion: 1,
            event: 'ai.model-call',
            outcome,
            provider: model.kind,
            model: model.upstreamModelId,
            ...projected,
            latencyMs: Date.now() - started,
            estimatedCostUsd: null,
            ...(errorCode !== undefined && { errorCode }),
          }),
        ).catch(() => undefined);
      } catch {
        // Observational telemetry never breaks reflection.
      }
    };

    const modeNote =
      mode === 'CHECKIN_ONLY'
        ? 'Mode is CHECKIN_ONLY: do NOT choose PREP_AND_PROPOSE; choose SILENT, CHECK_IN, or SUGGESTION only.'
        : 'Mode is HYBRID: you may choose PREP_AND_PROPOSE when context clearly supports a high-leverage read/draft preparation by an IDLE non-muted specialist (targetBotId).';

    const system = [
      'You are Crewaid Chief of Staff deciding whether now is a genuinely valuable moment to proactively reach out to the user.',
      'Be conservative: SILENT is the right default when nothing concrete, timely, or high-leverage calls for interrupting the user.',
      'Never repeat any topicKey listed in Blocked or Cooldown topicKeys.',
      modeNote,
      answerInstructions(Stage1RawSchema),
    ].join('\n\n');

    let text: string;
    try {
      text = await askModelText(model, {
        system,
        prompt: digest.digestText,
        signal: deadline,
        onUsage: (usage) => {
          reportedUsage = usage;
        },
      });
      record('success');
    } catch (error) {
      record(deadline.aborted ? 'interrupted' : 'error', deadline.aborted ? 'TIMEOUT' : undefined);
      throw error;
    }

    const parsed = parseJsonAnswer(text);
    if (!parsed.ok) {
      this.logger.warn(`Stage 1 proactive reply was unreadable: ${parsed.problem}`);
      return { kind: 'silent' };
    }
    const shape = Stage1RawSchema.safeParse(parsed.value);
    if (!shape.success) {
      this.logger.warn('Stage 1 proactive reply failed schema validation');
      return { kind: 'silent' };
    }

    const raw = shape.data;
    if (raw.decision === 'SILENT') {
      return { kind: 'silent' };
    }

    const title = (raw.title ?? raw.questionOrPitch ?? 'Proactive check-in').trim().slice(0, 120);
    const topicKey = normalizeTopicKey(raw.topicKey, title);

    if (digest.blockedTopicKeys.includes(topicKey)) {
      return { kind: 'suppressed', topicKey, reason: 'blocked' };
    }
    if (digest.cooldownTopicKeys.includes(topicKey)) {
      return { kind: 'suppressed', topicKey, reason: 'cooldown' };
    }

    const activeGoals = new Set(digest.activeGoalIds);
    const eligibleBots = new Set(digest.eligibleBotIds);
    const busyBots = new Set(digest.busyBotIds);

    const goalId =
      raw.goalId !== undefined && raw.goalId !== null && activeGoals.has(raw.goalId)
        ? raw.goalId
        : null;
    const targetBotId =
      raw.targetBotId !== undefined && raw.targetBotId !== null && eligibleBots.has(raw.targetBotId)
        ? raw.targetBotId
        : null;

    let decision: 'CHECK_IN' | 'SUGGESTION' | 'PREP_AND_PROPOSE' = raw.decision;
    let prepObjective = raw.prepObjective?.trim() ? raw.prepObjective.trim().slice(0, 4_000) : null;

    if (decision === 'PREP_AND_PROPOSE') {
      const busyTarget = targetBotId !== null && busyBots.has(targetBotId);
      if (mode === 'CHECKIN_ONLY' || busyTarget || prepObjective === null) {
        decision = 'SUGGESTION';
        prepObjective = null;
      }
    } else {
      prepObjective = null;
    }

    const questionOrPitch = (
      raw.questionOrPitch?.trim() ||
      raw.prepObjective?.trim() ||
      title
    ).slice(0, 4_000);

    return {
      kind: 'decision',
      decision,
      topicKey,
      title,
      rationale: raw.reason?.trim() ? raw.reason.trim().slice(0, 1_000) : null,
      goalId,
      targetBotId,
      questionOrPitch,
      prepObjective,
    };
  }
}
