import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '@heroui/react';
import { RUN_TRIGGER_EVENT, type CrewaidMessageMetadata, type InitiativeSummary } from '@crewaid/shared';
import type { Message } from '@ag-ui/core';
import { parseRunTriggerEvent, stampRunTriggers } from '../src/renderer/chat/runTrigger';
import { toTranscriptMessage } from '../src/renderer/chat/uiMessage';
import {
  ProactiveInitiativeBar,
  type TranscriptProactiveProps,
} from '../src/renderer/components/transcript/ProactiveInitiativeBar';
import { TranscriptRow } from '../src/renderer/components/transcript/MessageGroup';

function makeInitiative(overrides: Partial<InitiativeSummary> = {}): InitiativeSummary {
  return {
    id: 'init-1',
    kind: 'PREPARED_BRIEF',
    status: 'PROPOSED',
    topicKey: 'pricing-watch',
    title: 'Competitor X lowered pricing',
    summary: 'Prepared comparison sheet.',
    rationale: 'Aligned with Q1 growth goal.',
    targetBotId: 'bot-spec',
    targetBotName: 'Nova',
    goalId: 'goal-1',
    mainMessageId: 'msg-1',
    deliverableIds: [],
    feedbackNote: null,
    createdAt: new Date('2026-12-10T09:00:00Z'),
    resolvedAt: null,
    ...overrides,
  };
}

function renderBar(initiative: InitiativeSummary, hasLiveSpecialist = true): string {
  const props: TranscriptProactiveProps = {
    initiativesById: new Map([[initiative.id, initiative]]),
    livePeerIds: hasLiveSpecialist ? new Set(['bot-spec']) : new Set(),
    busyInitiativeId: null,
    onRespond: vi.fn(),
    onHandoff: vi.fn(),
    onOpenSettings: vi.fn(),
  };
  return renderToStaticMarkup(
    <I18nProvider>
      <ProactiveInitiativeBar initiativeId={initiative.id} proactive={props} />
    </I18nProvider>,
  );
}

describe('Proactive transcript badge and action bar (Task 10)', () => {
  it('projects crewaid.initiativeId onto TranscriptMessage when non-null', () => {
    const baseMeta: CrewaidMessageMetadata = {
      author: 'BOT',
      fromBotId: 'bot-main',
      runId: 'run-1',
      sequence: 1,
      stopReason: 'stop',
      taskId: null,
      routineId: null,
      chainId: null,
      hopCount: 0,
      initiativeId: 'clinit000000000000000001',
      startsTopic: false,
      attachments: [],
    };
    const msgWithInit: Message = {
      id: 'm-1',
      role: 'assistant',
      content: 'Prepared brief.',
      metadata: {
        tanstack: { createdAt: '2026-12-10T09:00:00.000Z' },
        crewaid: baseMeta,
      },
    };
    const msgPlain: Message = {
      id: 'm-2',
      role: 'assistant',
      content: 'Normal reply.',
      metadata: {
        tanstack: { createdAt: '2026-12-10T09:00:00.000Z' },
        crewaid: { ...baseMeta, initiativeId: null },
      },
    };

    expect(toTranscriptMessage(msgWithInit, 'bot-main', false).initiativeId).toBe(
      'clinit000000000000000001',
    );
    expect(toTranscriptMessage(msgPlain, 'bot-main', false).initiativeId).toBeUndefined();
  });

  it('stamps live streamed assistant steps with initiativeId from RUN_TRIGGER_EVENT', () => {
    const parsed = parseRunTriggerEvent(RUN_TRIGGER_EVENT, {
      triggerMessageId: 'trig-proactive-1',
      initiativeId: 'clinit000000000000000001',
    });
    expect(parsed).toEqual({
      triggerMessageId: 'trig-proactive-1',
      initiativeId: 'clinit000000000000000001',
    });

    const streamed: Message = {
      id: 'streamed-reply-1',
      role: 'assistant',
      content: 'Live proactive update.',
    };
    const [stamped] = stampRunTriggers(
      [streamed],
      new Map([['streamed-reply-1', 'trig-proactive-1']]),
      new Map([['streamed-reply-1', 'run-live-1']]),
      new Map([['streamed-reply-1', 'clinit000000000000000001']]),
    );
    expect(stamped).toBeDefined();
    expect(toTranscriptMessage(stamped!, 'bot-main', true).initiativeId).toBe(
      'clinit000000000000000001',
    );
  });

  it('renders Proactive badge, Settings button, Green-light, Continue with [Specialist], Not now, and Skip this angle for open PREPARED_BRIEF', () => {
    const html = renderBar(makeInitiative());
    expect(html).toContain('Proactive');
    expect(html).toContain('Proactive settings');
    expect(html).toContain('Green-light');
    expect(html).toContain('Continue with Nova');
    expect(html).toContain('Not now');
    expect(html).toContain('Skip this angle');
  });

  it('omits Green-light on CHECK_IN and omits Continue with when specialist is deleted/missing', () => {
    const checkInHtml = renderBar(
      makeInitiative({ kind: 'CHECK_IN', targetBotId: null, targetBotName: null }),
      false,
    );
    expect(checkInHtml).toContain('Proactive');
    expect(checkInHtml).not.toContain('Green-light');
    expect(checkInHtml).not.toContain('Continue with');
    expect(checkInHtml).toContain('Not now');
    expect(checkInHtml).toContain('Skip this angle');

    const deletedSpecialistHtml = renderBar(makeInitiative(), false);
    expect(deletedSpecialistHtml).toContain('Green-light');
    expect(deletedSpecialistHtml).not.toContain('Continue with Nova');
  });

  it('collapses resolved initiatives into a muted status pill with no action buttons', () => {
    const cases: Array<{ status: InitiativeSummary['status']; label: string }> = [
      { status: 'ACCEPTED', label: 'Accepted' },
      { status: 'ENGAGED', label: 'Engaged' },
      { status: 'SKIPPED', label: 'Skipped' },
      { status: 'DISMISSED_ANGLE', label: 'Angle muted' },
      { status: 'IGNORED', label: 'No reply' },
    ];
    for (const c of cases) {
      const html = renderBar(makeInitiative({ status: c.status }));
      expect(html).toContain('Proactive');
      expect(html).toContain(c.label);
      expect(html).not.toContain('Green-light');
      expect(html).not.toContain('Not now');
      expect(html).not.toContain('Skip this angle');
      expect(html).not.toContain('Continue with');
    }
  });

  it('renders the bar inside TranscriptRow for BOT messages with initiativeId', () => {
    const init = makeInitiative();
    const html = renderToStaticMarkup(
      <I18nProvider>
        <TranscriptRow
          msg={{
            id: 'msg-1',
            author: 'BOT',
            parts: [{ type: 'text', text: 'Here is what Nova found.' }],
            timeLabel: '9:00 AM',
            createdAt: Date.now(),
            initiativeId: 'init-1',
          }}
          dayLabel={null}
          spaced={false}
          skippable={false}
          peers={[{ id: 'bot-spec', name: 'Nova', role: 'Research', avatarColor: '#4c6ef5' }]}
          renderContext={undefined}
          work={undefined}
          settled
          showWork={false}
          autoplayVoice={false}
          proactive={{
            initiativesById: new Map([[init.id, init]]),
            livePeerIds: new Set(['bot-spec']),
            busyInitiativeId: null,
            onRespond: vi.fn(),
            onHandoff: vi.fn(),
            onOpenSettings: vi.fn(),
          }}
        />
      </I18nProvider>,
    );
    expect(html).toContain('Here is what Nova found.');
    expect(html).toContain('Green-light');
    expect(html).toContain('Continue with Nova');
  });
});
