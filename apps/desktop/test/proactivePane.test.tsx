import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '@heroui/react';
import {
  UpdateProactiveSettingsBodySchema,
  type InitiativeSummary,
  type ProactiveSettingsResponse,
} from '@crewaid/shared';
import { ProactivePaneView, cadencePatchPayload } from '../src/renderer/settings/ProactivePane';

function makeResponse(overrides?: Partial<ProactiveSettingsResponse>): ProactiveSettingsResponse {
  return {
    settings: {
      userId: 'user-1',
      enabled: true,
      cadence: 'CUSTOM_DAYS',
      customDays: [1, 3, 5],
      preferredHour: 9,
      quietStartHour: 22,
      quietEndHour: 8,
      mode: 'HYBRID',
      maxPerWeek: 5,
      pauseAfterIgnored: 2,
      mutedBotIds: ['bot-2'],
      lastEvaluatedAt: new Date('2026-12-10T09:00:00Z'),
      lastDeliveredAt: new Date('2026-12-09T09:12:00Z'),
      nextDueAt: new Date('2026-12-11T09:12:00Z'),
      pausedByBackoffAt: null,
      consecutiveIgnored: 0,
      updatedAt: new Date('2026-12-10T09:00:00Z'),
      ...(overrides?.settings ?? {}),
    },
    effectiveTimezone: overrides?.effectiveTimezone ?? 'America/New_York',
    modelReady: overrides?.modelReady ?? true,
    crew: overrides?.crew ?? [
      { id: 'bot-1', name: 'Nova', role: 'Research' },
      { id: 'bot-2', name: 'Kai', role: 'Ops' },
    ],
  };
}

function makeInitiatives(): InitiativeSummary[] {
  return [
    {
      id: 'init-1',
      kind: 'PREPARED_BRIEF',
      status: 'PROPOSED',
      topicKey: 'pricing-watch',
      title: 'Competitor X lowered pricing',
      summary: 'Prepared comparison table.',
      rationale: 'Aligned with Q1 growth goal.',
      targetBotId: 'bot-1',
      targetBotName: 'Nova',
      goalId: 'goal-1',
      mainMessageId: 'msg-1',
      deliverableIds: [],
      feedbackNote: null,
      createdAt: new Date('2026-12-10T09:00:00Z'),
      resolvedAt: null,
    },
    {
      id: 'init-2',
      kind: 'SUGGESTION',
      status: 'DISMISSED_ANGLE',
      topicKey: 'cold-outreach',
      title: 'Weekly cold DM batch',
      summary: 'Suggested 10 founder DMs.',
      rationale: 'Supports outreach goal.',
      targetBotId: null,
      targetBotName: null,
      goalId: null,
      mainMessageId: 'msg-2',
      deliverableIds: [],
      feedbackNote: 'Not interested right now',
      createdAt: new Date('2026-12-08T09:00:00Z'),
      resolvedAt: new Date('2026-12-08T10:00:00Z'),
    },
  ];
}

function renderView(props: Partial<Parameters<typeof ProactivePaneView>[0]> = {}): string {
  return renderToStaticMarkup(
    <I18nProvider>
      <ProactivePaneView
        data={makeResponse()}
        initiatives={makeInitiatives()}
        loading={false}
        saving={false}
        running={false}
        runResult={null}
        error={null}
        onPatch={vi.fn()}
        onRunNow={vi.fn()}
        onResumeNow={vi.fn()}
        onUndismiss={vi.fn()}
        onOpenConnections={vi.fn()}
        onJumpToMainChat={vi.fn()}
        {...props}
      />
    </I18nProvider>,
  );
}

describe('ProactivePane', () => {
  it('renders schedule, mode, muted token/compute note, crew toggles, Allow again only for DISMISSED_ANGLE, and zero allowSandboxPrep control', () => {
    const html = renderView();

    expect(html).toContain('America/New_York');
    expect(html).toContain('Mon');
    expect(html).toContain('Sun');
    expect(html).toContain('Nova');
    expect(html).toContain('Kai');
    expect(html).toContain('Run check-in now');
    expect(html).toContain('tokens and computer time');
    expect(html).toContain('Competitor X lowered pricing');
    expect(html).toContain('Weekly cold DM batch');

    // Allow again appears only for the DISMISSED_ANGLE row
    expect(html.match(/Allow again/g)?.length).toBe(1);

    // No zero-container toggle anywhere
    expect(html).not.toContain('allowSandboxPrep');
    expect(html).not.toContain('Allow waking computer for background research');
  });

  it('renders backoff banner with Resume now, missing-model notice, and Run outcome jump-to-chat', () => {
    const html = renderView({
      data: makeResponse({
        modelReady: false,
        settings: {
          ...makeResponse().settings,
          pausedByBackoffAt: new Date('2026-12-10T10:00:00Z'),
          consecutiveIgnored: 2,
        },
      }),
      runResult: {
        outcome: 'delivered',
        initiative: makeInitiatives()[0],
      },
    });

    expect(html).toContain('Resume now');
    expect(html).toContain('Open Models');
    expect(html).toContain('Open conversation');
  });

  it('produces valid UpdateProactiveSettingsBody when switching cadence to CUSTOM_DAYS', () => {
    const fallbackPatch = cadencePatchPayload('CUSTOM_DAYS', []);
    expect(fallbackPatch).toEqual({ cadence: 'CUSTOM_DAYS', customDays: [1, 3, 5] });
    expect(UpdateProactiveSettingsBodySchema.safeParse(fallbackPatch).success).toBe(true);

    const preservedPatch = cadencePatchPayload('CUSTOM_DAYS', [2, 4]);
    expect(preservedPatch).toEqual({ cadence: 'CUSTOM_DAYS', customDays: [2, 4] });
    expect(UpdateProactiveSettingsBodySchema.safeParse(preservedPatch).success).toBe(true);

    expect(cadencePatchPayload('DAILY', [1, 3, 5])).toEqual({ cadence: 'DAILY' });
  });
});
