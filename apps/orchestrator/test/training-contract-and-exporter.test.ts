import { describe, expect, it } from 'vitest';
import { NativeToolInputs } from '@crewaid/shared';
import {
  agentInstructionBlocks,
  OPERATOR_MINDSET_INSTRUCTIONS,
} from '../src/agent/agent-instructions.js';
import {
  FOLLOW_UP_LEAD,
  RETAINED_SCREENSHOTS,
} from '../src/agent/execution/tool-history-projection.js';
import { buildTrainingContractFixture } from '../src/agent/training/contract-fixture.js';
import {
  exportRedactedTrajectories,
  STRIPPED_SCREENSHOT_PLACEHOLDER,
  type TrajectoryRecord,
} from '../src/agent/training/trajectory-exporter.js';

describe('training contract fixture', () => {
  it('buildTrainingContractFixture exports all NativeToolInputs as JSON Schema including mouse_drag and captureAfter with 1280x800 canonical desktop and sharedPromptPrefix containing OPERATOR_MINDSET_INSTRUCTIONS', () => {
    const fixture = buildTrainingContractFixture();

    expect(fixture.version.length).toBeGreaterThan(0);
    expect(fixture.canonicalDesktop).toEqual({ widthPx: 1280, heightPx: 800 });
    expect(fixture.retainedScreenshots).toBe(RETAINED_SCREENSHOTS);
    expect(fixture.retainedScreenshots).toBe(3);
    expect(fixture.imagePlacement).toBe('follow-up');
    expect(fixture.followUpLead).toBe(FOLLOW_UP_LEAD);
    expect(fixture.featureFlags).toEqual({ deferredTools: false, turnClock: false });

    expect(fixture.sharedPromptPrefix).toBe(agentInstructionBlocks().sharedPrefix);
    expect(fixture.sharedPromptPrefix).toContain(OPERATOR_MINDSET_INSTRUCTIONS);

    expect(Object.keys(fixture.tools).sort()).toEqual(Object.keys(NativeToolInputs).sort());

    const mouseDrag = fixture.tools.mouse_drag;
    expect(mouseDrag['type']).toBe('object');
    expect(mouseDrag['properties']).toMatchObject({
      fromX: { type: 'integer' },
      fromY: { type: 'integer' },
      toX: { type: 'integer' },
      toY: { type: 'integer' },
      captureAfter: { type: 'boolean' },
    });

    for (const toolName of ['mouse_click', 'mouse_scroll', 'keyboard'] as const) {
      expect(fixture.tools[toolName]['properties']).toMatchObject({
        captureAfter: { type: 'boolean' },
      });
    }
  });
});

describe('trajectory exporter', () => {
  const sampleEmail = 'alice.founder@acme-example.io';
  const samplePhone = '(415) 867-5309';
  const sampleSecret = 'sk-proj-1234567890abcdefghijklmnop';

  const records: readonly TrajectoryRecord[] = [
    {
      id: 'traj-allowed',
      userId: 'user-founder',
      botId: 'bot-1',
      conversationId: 'conv-1',
      messages: [
        {
          role: 'user',
          content: `Email ${sampleEmail} or call ${samplePhone}. Key: ${sampleSecret}`,
        },
        {
          role: 'assistant',
          content: 'I will check that now.',
          toolCalls: [
            {
              id: 'call-1',
              name: 'preview_email',
              arguments: JSON.stringify({
                to: sampleEmail,
                subject: 'Follow-up',
                body: `Call me at ${samplePhone} with token ${sampleSecret}`,
              }),
            },
            {
              id: 'call-2',
              name: 'capture_screen',
              arguments: '{invalid-json-' + sampleEmail,
            },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'call-1',
          content: JSON.stringify({ sentTo: sampleEmail, key: sampleSecret }),
          error: `Rejected for ${samplePhone}`,
        },
        {
          role: 'user',
          content: [
            { type: 'text', content: `${FOLLOW_UP_LEAD} note ${sampleEmail}` },
            {
              type: 'image',
              source: { type: 'data', mimeType: 'image/jpeg', value: 'aGVsbG8=' },
            },
          ],
        },
      ],
    },
    {
      id: 'traj-other-user',
      userId: 'user-other',
      botId: 'bot-2',
      conversationId: 'conv-2',
      messages: [
        {
          role: 'user',
          content: 'Should never be exported.',
        },
      ],
    },
  ];

  it('exportRedactedTrajectories throws when allowUserIds is empty', () => {
    expect(() => exportRedactedTrajectories(records, { allowUserIds: new Set() })).toThrow(
      /allowUserIds/,
    );
  });

  it('exportRedactedTrajectories excludes non-allowlisted users, redacts email/phone/secret tokens via PrivacyVault, and strips image parts by default', () => {
    const exported = exportRedactedTrajectories(records, {
      allowUserIds: new Set(['user-founder']),
    });

    expect(exported).toHaveLength(1);
    const first = exported[0];
    expect(first?.id).toBe('traj-allowed');
    expect(first?.manualReviewRequired).toBeUndefined();

    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain(sampleEmail);
    expect(serialized).not.toContain(samplePhone);
    expect(serialized).not.toContain(sampleSecret);
    expect(serialized).not.toContain('aGVsbG8=');
    expect(serialized).not.toContain('traj-other-user');

    expect(serialized).toContain('[[EMAIL_1]]');
    expect(serialized).toContain('[[PHONE_1]]');
    expect(serialized).toContain('[[SECRET_1]]');

    const followUp = first?.messages[3];
    expect(followUp?.content).toEqual([
      { type: 'text', content: expect.stringContaining(FOLLOW_UP_LEAD) },
      { type: 'text', content: STRIPPED_SCREENSHOT_PLACEHOLDER },
    ]);
  });

  it('exportRedactedTrajectories preserves image parts only when includeScreenshots is explicitly true and attaches manualReviewRequired: true', () => {
    const exported = exportRedactedTrajectories(records, {
      allowUserIds: new Set(['user-founder']),
      includeScreenshots: true,
    });

    expect(exported).toHaveLength(1);
    const first = exported[0];
    expect(first?.manualReviewRequired).toBe(true);

    const followUp = first?.messages[3];
    expect(followUp?.content).toEqual([
      { type: 'text', content: expect.stringContaining(FOLLOW_UP_LEAD) },
      {
        type: 'image',
        source: { type: 'data', mimeType: 'image/jpeg', value: 'aGVsbG8=' },
      },
    ]);

    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain(sampleEmail);
    expect(serialized).not.toContain(samplePhone);
    expect(serialized).not.toContain(sampleSecret);
  });
});
