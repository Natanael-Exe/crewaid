import { describe, expect, it, vi } from 'vitest';
import { ProactiveGateService } from '../src/proactive/proactive-gate.service.js';
import type { CrewDigest } from '../src/proactive/crew-digest.service.js';

const { askModelTextMock } = vi.hoisted(() => ({
  askModelTextMock: vi.fn(),
}));

vi.mock('../src/models/text-call.js', () => ({
  askModelText: askModelTextMock,
}));

function makeDigest(overrides?: Partial<CrewDigest>): CrewDigest {
  return {
    digestText: 'Goal goal-1: Grow Crewaid. Specialist Nova (bot-growth) is IDLE.',
    blockedTopicKeys: ['cold-sms-blast'],
    cooldownTopicKeys: ['podcast-tour'],
    activeGoalIds: ['goal-1'],
    eligibleBotIds: ['bot-growth'],
    busyBotIds: [],
    ...overrides,
  };
}

function makeGate() {
  const models = {
    resolveUtility: vi.fn(async () => ({
      modelId: 'utility-1',
      connectionId: 'conn-1',
      connectionName: 'OpenRouter',
      upstreamModelId: 'openai/gpt-mini',
      label: 'GPT Mini',
      contextWindow: 128_000,
      capabilities: { tools: false, vision: false, reasoning: false },
      kind: 'openrouter',
      adapter: {},
      included: false,
    })),
  };
  const telemetry = { record: vi.fn() };
  const gate = new ProactiveGateService(models as never, telemetry as never);
  return { gate, models, telemetry };
}

describe('ProactiveGateService', () => {
  it('suppresses decisions matching blockedTopicKeys or cooldownTopicKeys', async () => {
    const { gate } = makeGate();
    askModelTextMock.mockResolvedValueOnce(
      JSON.stringify({
        decision: 'SUGGESTION',
        topicKey: 'Cold SMS Blast',
        title: 'Try SMS campaigns',
        reason: 'Untapped channel',
        goalId: 'goal-1',
        targetBotId: 'bot-growth',
        questionOrPitch: 'Should Nova draft SMS copy?',
      }),
    );

    const out1 = await gate.evaluate('user-1', 'HYBRID', makeDigest());
    expect(out1).toEqual({
      kind: 'suppressed',
      topicKey: 'cold-sms-blast',
      reason: 'blocked',
    });

    askModelTextMock.mockResolvedValueOnce(
      JSON.stringify({
        decision: 'PREP_AND_PROPOSE',
        topicKey: 'podcast-tour',
        title: 'Pitch 5 founder podcasts',
        reason: 'Good fit',
        goalId: 'goal-1',
        targetBotId: 'bot-growth',
        prepObjective: 'Find 5 podcasts',
      }),
    );

    const out2 = await gate.evaluate('user-1', 'HYBRID', makeDigest());
    expect(out2).toEqual({
      kind: 'suppressed',
      topicKey: 'podcast-tour',
      reason: 'cooldown',
    });
  });

  it('coerces PREP_AND_PROPOSE to SUGGESTION in CHECKIN_ONLY mode or when targetBotId is busy', async () => {
    const { gate } = makeGate();
    const rawDecision = JSON.stringify({
      decision: 'PREP_AND_PROPOSE',
      topicKey: 'competitor-launch-watch',
      title: 'Competitor X comparison draft',
      reason: 'Relevant to Goal 1',
      goalId: 'goal-unknown',
      targetBotId: 'bot-growth',
      prepObjective: 'Research Competitor X pricing and draft comparison notes.',
    });

    askModelTextMock.mockResolvedValueOnce(rawDecision);
    const checkinOutcome = await gate.evaluate('user-1', 'CHECKIN_ONLY', makeDigest());
    expect(checkinOutcome).toMatchObject({
      kind: 'decision',
      decision: 'SUGGESTION',
      topicKey: 'competitor-launch-watch',
      goalId: null,
      targetBotId: 'bot-growth',
      prepObjective: null,
    });

    askModelTextMock.mockResolvedValueOnce(rawDecision);
    const busyOutcome = await gate.evaluate(
      'user-1',
      'HYBRID',
      makeDigest({ busyBotIds: ['bot-growth'] }),
    );
    expect(busyOutcome).toMatchObject({
      kind: 'decision',
      decision: 'SUGGESTION',
      topicKey: 'competitor-launch-watch',
      targetBotId: 'bot-growth',
      prepObjective: null,
    });
  });

  it('passes through SILENT cleanly and clears muted or invalid targetBotId', async () => {
    const { gate, telemetry } = makeGate();
    askModelTextMock.mockResolvedValueOnce(
      JSON.stringify({ decision: 'SILENT', reason: 'Nothing urgent changed.' }),
    );
    expect(await gate.evaluate('user-1', 'HYBRID', makeDigest())).toEqual({ kind: 'silent' });
    expect(telemetry.record).toHaveBeenCalledTimes(1);

    askModelTextMock.mockResolvedValueOnce(
      JSON.stringify({
        decision: 'PREP_AND_PROPOSE',
        topicKey: 'fresh-lead-list',
        title: 'Found 3 launch partners',
        reason: 'Aligns with goal-1',
        goalId: 'goal-1',
        targetBotId: 'bot-muted',
        prepObjective: 'Compile 3 partner leads in workspace notes.',
      }),
    );
    const res = await gate.evaluate('user-1', 'HYBRID', makeDigest());
    expect(res).toMatchObject({
      kind: 'decision',
      decision: 'PREP_AND_PROPOSE',
      goalId: 'goal-1',
      targetBotId: null,
      prepObjective: 'Compile 3 partner leads in workspace notes.',
    });
  });
});
