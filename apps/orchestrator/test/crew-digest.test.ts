import { describe, expect, it, vi } from 'vitest';
import {
  CREW_DIGEST_MAX_CHARS,
  CrewDigestService,
  SENSITIVE_DIGEST_TOKEN,
} from '../src/proactive/crew-digest.service.js';

describe('CrewDigestService (Review Focus #4)', () => {
  it('scrubs secrets via PrivacyVault, drops sensitive placeholders, skips hidden/muted messages, and enforces 16k limit', async () => {
    const now = new Date('2026-12-10T10:00:00Z');
    const longFiller = 'Campaign metric update: '.repeat(120);

    const prisma = {
      project: { findMany: vi.fn(async () => [{ id: 'proj-1', name: 'Crewaid Growth' }]) },
      goal: {
        findMany: vi.fn(async () => [
          {
            id: 'goal-1',
            title: 'Grow weekly active teams',
            outcome: '100 teams',
            targetOn: '2026-12-31',
          },
        ]),
      },
      task: {
        findMany: vi.fn(async () => [
          {
            title: 'Publish comparison post',
            status: 'BLOCKED',
            blockedReason: 'Need pricing benchmarks',
            dueOn: '2026-12-12',
            assigneeBotId: 'bot-growth',
          },
        ]),
      },
      deliverable: {
        findMany: vi.fn(async () => [
          { title: 'Q4 messaging matrix', kind: 'FILE', botId: 'bot-growth' },
        ]),
      },
      bot: {
        findMany: vi.fn(async () => [
          {
            id: 'bot-main',
            name: 'Crewaid',
            role: 'Chief of Staff',
            kind: 'MAIN',
            status: 'IDLE',
            updatedAt: now,
            conversation: { id: 'conv-main' },
          },
          {
            id: 'bot-growth',
            name: 'Nova',
            role: 'Marketing Lead',
            kind: 'STANDARD',
            status: 'IDLE',
            updatedAt: now,
            conversation: { id: 'conv-growth' },
          },
          {
            id: 'bot-muted',
            name: 'SecretBot',
            role: 'Finance',
            kind: 'STANDARD',
            status: 'THINKING',
            updatedAt: now,
            conversation: { id: 'conv-muted' },
          },
        ]),
      },
      agentTurn: { findMany: vi.fn(async () => []) },
      memory: {
        findMany: vi.fn(async () => [
          {
            botId: null,
            kind: 'DECISION',
            status: 'ACTIVE',
            text: 'Target SaaS founders on LinkedIn and Product Hunt.',
            updatedAt: now,
          },
          {
            botId: 'bot-growth',
            kind: 'FACT',
            status: 'CANDIDATE',
            text: 'Competitor X lowered Team tier price yesterday.',
            updatedAt: now,
          },
          {
            botId: 'bot-muted',
            kind: 'FACT',
            status: 'ACTIVE',
            text: 'SHOULD NOT APPEAR FROM MUTED BOT',
            updatedAt: now,
          },
        ]),
      },
      initiative: {
        findMany: vi.fn(async () => [
          {
            topicKey: 'cold-sms-blast',
            title: 'Cold SMS outreach',
            kind: 'SUGGESTION',
            status: 'DISMISSED_ANGLE',
            targetBotId: 'bot-growth',
            feedbackNote: 'Never pitch SMS',
            createdAt: new Date('2026-12-01T10:00:00Z'),
            resolvedAt: new Date('2026-12-01T12:00:00Z'),
            unmutedAt: null,
          },
          {
            topicKey: 'podcast-tour',
            title: 'Podcast pitch',
            kind: 'SUGGESTION',
            status: 'SKIPPED',
            targetBotId: 'bot-growth',
            feedbackNote: null,
            createdAt: new Date('2026-12-05T10:00:00Z'),
            resolvedAt: new Date('2026-12-05T12:00:00Z'),
            unmutedAt: null,
          },
          {
            topicKey: 'old-ignored-topic',
            title: 'Ancient topic',
            kind: 'SUGGESTION',
            status: 'IGNORED',
            targetBotId: null,
            feedbackNote: null,
            createdAt: new Date('2026-11-01T10:00:00Z'),
            resolvedAt: new Date('2026-11-02T10:00:00Z'),
            unmutedAt: null,
          },
        ]),
      },
      message: {
        findMany: vi.fn(async () => [
          {
            conversationId: 'conv-growth',
            author: 'USER',
            content:
              'Keep focus on comparison landing page\nMy live key is sk-proj-abcdefghijklmnopqrstuvwxyz123456',
            createdAt: now,
          },
          {
            conversationId: 'conv-growth',
            author: 'USER',
            content: 'Verification code is 492817',
            createdAt: now,
          },
          {
            conversationId: 'conv-growth',
            author: 'USER',
            content: '[System Event] Scheduled trigger must be omitted',
            createdAt: now,
          },
          {
            conversationId: 'conv-muted',
            author: 'USER',
            content: 'MUTED BOT PRIVATE DISCUSSION MUST NOT APPEAR',
            createdAt: now,
          },
          ...Array.from({ length: 12 }, (_, idx) => ({
            conversationId: 'conv-main',
            author: 'BOT',
            content: `Brief #${String(idx)}: ${longFiller}`,
            createdAt: now,
          })),
        ]),
      },
    };

    const service = new CrewDigestService(prisma as never);
    const digest = await service.build(
      'user-1',
      { mutedBotIds: ['bot-muted'] },
      'America/New_York',
      now,
    );

    expect(digest.digestText.length).toBeLessThanOrEqual(CREW_DIGEST_MAX_CHARS);
    expect(digest.digestText).toContain('Keep focus on comparison landing page');
    expect(digest.digestText).toContain('Target SaaS founders on LinkedIn and Product Hunt.');
    expect(digest.digestText).toContain('Competitor X lowered Team tier price yesterday.');

    // Vault & sensitivity filtering
    expect(digest.digestText).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz123456');
    expect(digest.digestText).not.toContain('492817');
    expect(digest.digestText).not.toMatch(SENSITIVE_DIGEST_TOKEN);

    // Hidden & muted exclusions
    expect(digest.digestText).not.toContain('Scheduled trigger must be omitted');
    expect(digest.digestText).not.toContain('MUTED BOT PRIVATE DISCUSSION');
    expect(digest.digestText).not.toContain('SHOULD NOT APPEAR FROM MUTED BOT');
    expect(digest.eligibleBotIds).toEqual(['bot-growth']);
    expect(digest.busyBotIds).toEqual([]);

    // Topic enforcement lists
    expect(digest.blockedTopicKeys).toEqual(['cold-sms-blast']);
    expect(digest.cooldownTopicKeys).toEqual(['podcast-tour']);
    expect(digest.activeGoalIds).toEqual(['goal-1']);
  });

  it('never leaks unredacted Goal.title secrets, preserves DISMISSED_ANGLE beyond 30 initiatives, and bounds messages per conversation', async () => {
    const now = new Date('2026-12-10T10:00:00Z');
    const thirtyRecent = Array.from({ length: 30 }, (_, idx) => ({
      topicKey: `recent-topic-${String(idx)}`,
      title: `Recent initiative ${String(idx)}`,
      kind: 'SUGGESTION',
      status: 'ACCEPTED',
      targetBotId: 'bot-growth',
      feedbackNote: null,
      createdAt: new Date(now.getTime() - idx * 3_600_000),
      resolvedAt: new Date(now.getTime() - idx * 3_600_000),
      unmutedAt: null,
    }));
    const legacyDismissed = {
      topicKey: 'legacy-banned-angle',
      title: 'Old banned angle',
      kind: 'SUGGESTION',
      status: 'DISMISSED_ANGLE',
      targetBotId: 'bot-growth',
      feedbackNote: 'Never ask again',
      createdAt: new Date('2026-10-01T10:00:00Z'),
      resolvedAt: new Date('2026-10-01T12:00:00Z'),
      unmutedAt: null,
    };

    const noisyGrowthMsgs = Array.from({ length: 150 }, (_, idx) => ({
      conversationId: 'conv-growth',
      author: 'USER',
      content: `Noisy specialist update #${String(idx)}`,
      createdAt: now,
    }));
    const mainMsg = {
      conversationId: 'conv-main',
      author: 'USER',
      content: 'Main conversation priority context must survive noisy peer',
      createdAt: new Date(now.getTime() - 60_000),
    };

    const messageFindMany = vi.fn(
      async (args: { where?: { conversationId?: unknown }; take?: number }) => {
        const convFilter = args.where?.conversationId;
        if (convFilter === 'conv-main') return [mainMsg].slice(0, args.take ?? 140);
        if (convFilter === 'conv-growth') return noisyGrowthMsgs.slice(0, args.take ?? 140);
        return [...noisyGrowthMsgs.slice(0, 140)];
      },
    );

    const prisma = {
      project: { findMany: vi.fn(async () => []) },
      goal: {
        findMany: vi.fn(async () => [
          {
            id: 'goal-secret',
            title: 'sk-proj-secret1234567890abcdefghijklmnop',
            outcome: '492817',
            targetOn: null,
          },
        ]),
      },
      task: { findMany: vi.fn(async () => []) },
      deliverable: { findMany: vi.fn(async () => []) },
      bot: {
        findMany: vi.fn(async () => [
          {
            id: 'bot-main',
            name: 'Crewaid',
            role: 'Chief of Staff',
            kind: 'MAIN',
            status: 'IDLE',
            updatedAt: now,
            conversation: { id: 'conv-main' },
          },
          {
            id: 'bot-growth',
            name: 'Nova',
            role: 'Growth',
            kind: 'STANDARD',
            status: 'IDLE',
            updatedAt: now,
            conversation: { id: 'conv-growth' },
          },
        ]),
      },
      agentTurn: { findMany: vi.fn(async () => []) },
      memory: { findMany: vi.fn(async () => []) },
      initiative: {
        findMany: vi.fn(async (args: { where?: { status?: string }; take?: number }) => {
          if (args.where?.status === 'DISMISSED_ANGLE') {
            return [legacyDismissed];
          }
          return args.take !== undefined
            ? thirtyRecent.slice(0, args.take)
            : [...thirtyRecent, legacyDismissed];
        }),
      },
      message: {
        findMany: messageFindMany,
      },
    };

    const service = new CrewDigestService(prisma as never);
    const digest = await service.build('user-1', { mutedBotIds: [] }, 'UTC', now);

    // Goal title secret must be replaced, never fallen back raw
    expect(digest.digestText).not.toContain('sk-proj-secret1234567890abcdefghijklmnop');
    expect(digest.digestText).toContain('- goal-secret: Goal');

    // Older DISMISSED_ANGLE beyond 30 rows must stay permanently blocked
    expect(digest.blockedTopicKeys).toContain('legacy-banned-angle');

    // Per-conversation message queries keep MAIN thread context despite 150 noisy specialist messages
    expect(digest.digestText).toContain(
      'Main conversation priority context must survive noisy peer',
    );
    expect(messageFindMany.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
