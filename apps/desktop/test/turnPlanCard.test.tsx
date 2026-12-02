import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Bot } from '@crewaid/shared';

import { Transcript } from '../src/renderer/components/Transcript';
import { statusLabelForTool } from '../src/renderer/components/WorkingIndicator';
import { t } from '../src/renderer/i18n/i18n';
import type { TurnPlanStep } from '../src/renderer/chat/turnPlan';

/**
 * The live checklist a bot keeps with `update_plan`. Its words are its own:
 * "plan" elsewhere is the account's billing plan, and "work" is the Work
 * feature, so borrowing either string translates the checklist as those.
 */

const BOT = {
  id: 'clx1a2b3c4d5e6f7g8h9i0j1',
  userId: 'clx1a2b3c4d5e6f7g8h9i0j2',
  name: 'Nathan',
  role: 'CEO',
  avatarColor: '#e0447c',
  systemPrompt: '',
  modelId: 'default',
  autoReviewRules: [],
  status: 'IDLE',
  createdAt: '2026-09-01T12:00:00.000Z',
  updatedAt: '2026-09-01T12:00:00.000Z',
} as unknown as Bot;

const PLAN: readonly TurnPlanStep[] = [
  { title: 'Read the schema', status: 'completed' },
  { title: 'Run the tests', status: 'in_progress' },
];

function transcript(turnPlan: readonly TurnPlanStep[]): string {
  return renderToStaticMarkup(
    <Transcript
      bot={BOT}
      historyLoaded
      connection={{ status: 'connected', attempt: 0, retryDelayMs: null }}
      messages={[]}
      pending={[]}
      onSend={() => {}}
      onStop={() => {}}
      onFiles={() => {}}
      onRemovePending={() => {}}
      onRetryPending={() => {}}
      activity={{ startedAt: Date.now(), status: 'THINKING' as const }}
      turnPlan={turnPlan}
    />,
  );
}

describe('the live step checklist', () => {
  it('is headed with its own string, not the account plan', () => {
    const html = transcript(PLAN);
    expect(html).toContain('data-turn-plan');
    expect(html).toContain(`>${t('turnPlan.title')}<`);
    expect(html).not.toContain(`>${t('account.plan')}<`);
    expect(html).toContain('Run the tests');
  });

  it('says it is updating the steps, not the Work feature', () => {
    expect(statusLabelForTool('update_plan')).toBe(t('working.updatingPlan'));
    expect(statusLabelForTool('update_plan')).not.toBe(t('working.updatingWork'));
  });
});
