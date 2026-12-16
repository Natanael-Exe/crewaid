import { randomUUID } from 'node:crypto';
import { chat } from '@tanstack/ai';
import { z } from 'zod';
import type { ModelResolutionService } from './model-resolution.service.js';
import { reasoningChatOptions } from './reasoning-policy.js';

const PRE_CHECK_TIMEOUT_MS = 20_000;

const PreCheckDecisionSchema = z.object({
  actionNeeded: z.boolean(),
  summary: z.string().default(''),
});

export type UtilityPreCheckResult = {
  readonly actionNeeded: boolean;
  readonly summary: string;
};

/**
 * Extracts a `{ actionNeeded, summary }` decision from a utility model reply,
 * tolerating markdown code fences or prose around the JSON object.
 */
export function parsePreCheckDecision(raw: string): UtilityPreCheckResult | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  const jsonSlice =
    firstBrace !== -1 && lastBrace > firstBrace
      ? candidate.slice(firstBrace, lastBrace + 1)
      : candidate;
  try {
    const parsed: unknown = JSON.parse(jsonSlice);
    const validated = PreCheckDecisionSchema.safeParse(parsed);
    if (!validated.success) return null;
    return {
      actionNeeded: validated.data.actionNeeded,
      summary: validated.data.summary.trim().slice(0, 400),
    };
  } catch {
    return null;
  }
}

/**
 * Cheap `utilityModelId` pre-check evaluated before a silent-capable routine
 * posts a chat turn (D-249). Fails open (`actionNeeded: true`) if the utility
 * model is unavailable or returns unparseable output so alerts are never
 * silently dropped by a transient error.
 */
export async function runUtilityPreCheck(
  models: Pick<ModelResolutionService, 'resolveUtility'>,
  input: {
    readonly userId: string;
    readonly routineName: string;
    readonly prompt: string;
    readonly preCheckPrompt: string;
    /** The routine's zone: most gates are about when ("weekdays", "month end"). */
    readonly timezone: string;
    readonly now?: Date | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<UtilityPreCheckResult> {
  try {
    const resolved = await models.resolveUtility(input.userId);
    const timeout = AbortSignal.timeout(PRE_CHECK_TIMEOUT_MS);
    const signal = input.signal === undefined ? timeout : AbortSignal.any([input.signal, timeout]);
    const { text } = await chat({
      adapter: resolved.adapter,
      debug: false,
      // A one-shot gate with no history: a conversation of its own, never stored.
      threadId: `routine-precheck:${randomUUID()}`,
      stream: false,
      abortController: linkedAbortController(signal),
      systemPrompts: [
        'You are a fast triage gate deciding whether a scheduled routine needs to run a full turn.',
        'You have ONLY the routine name, current local time, pre-check instruction, and prompt text below — you have NO access to files, workspace state, browsers, email, databases, or external tools.',
        'If checking whether action is needed requires inspecting files, web pages, inbox messages, or any external state not given here, you MUST return {"actionNeeded": true, "summary": "requires tools to verify"}.',
        'Respond ONLY with a single JSON object: {"actionNeeded": true|false, "summary": "brief reason"}.',
        'Return {"actionNeeded": false, "summary": "..."} only when the supplied inputs alone prove no action is needed right now (for example, a calendar/time window rule).',
      ],
      messages: [
        {
          role: 'user',
          content: [
            `Routine: ${input.routineName}`,
            // The gate has no tools and no history; without the time it could
            // only guess at any rule about when to run.
            `Current time: ${zonedTime(input.now ?? new Date(), input.timezone)}`,
            `Pre-check instruction:\n${input.preCheckPrompt}`,
            `Full routine prompt (for reference):\n${input.prompt}`,
          ].join('\n\n'),
        },
      ],
      ...reasoningChatOptions(resolved, 'utility'),
    });
    const decision = parsePreCheckDecision(text);
    return decision ?? { actionNeeded: true, summary: 'pre-check output unparseable' };
  } catch {
    return { actionNeeded: true, summary: 'pre-check unavailable' };
  }
}

/** `Monday, December 7, 2026, 09:00 (America/New_York)`; UTC when the zone is unknown. */
function zonedTime(now: Date, timezone: string): string {
  const format = (timeZone: string) =>
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(now);
  try {
    return `${format(timezone)} (${timezone})`;
  } catch {
    return `${format('UTC')} (UTC)`;
  }
}

function linkedAbortController(signal: AbortSignal): AbortController {
  const controller = new AbortController();
  if (signal.aborted) {
    controller.abort(signal.reason);
  } else {
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller;
}
