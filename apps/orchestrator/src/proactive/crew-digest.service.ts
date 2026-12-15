import { Inject, Injectable } from '@nestjs/common';
import { isHiddenOperatorMessage, projectPublicSpeech } from '@crewaid/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { PrivacyVault } from '../agent/execution/privacy-vault.js';
import { LIVE_TURN_STATUSES } from '../agent/agent-turn.types.js';
import { DISMISSED_OR_SKIPPED_COOLDOWN_MS, localPartsInZone } from './proactive-schedule.js';

/** Total character ceiling for the Stage 1 Cross-Crew Digest. */
export const CREW_DIGEST_MAX_CHARS = 16_000;

/** Masked secret/OTP/card/SSN placeholders that must be dropped from digest excerpts. */
export const SENSITIVE_DIGEST_TOKEN =
  /\[\[(?:SECRET|OTP|CARD|SSN)_T?\d+(?::[^\]\s]{1,80})?\]\]/;

const TRAILING_PARTIAL_TOKEN = /\[\[(?:EMAIL|PHONE|CARD|SSN|OTP|SECRET)_[^\]\n]*\]?$/;
const MESSAGE_EXCERPT_CHARS = 300;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface CrewDigest {
  readonly digestText: string;
  readonly blockedTopicKeys: readonly string[];
  readonly cooldownTopicKeys: readonly string[];
  readonly activeGoalIds: readonly string[];
  readonly eligibleBotIds: readonly string[];
  readonly busyBotIds: readonly string[];
}

function scrubExcerpt(vault: PrivacyVault, rawText: string, maxChars: number): string | null {
  const redacted = vault.redactText(rawText);
  const safeLines = redacted
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !SENSITIVE_DIGEST_TOKEN.test(line));
  if (safeLines.length === 0) return null;
  const joined = safeLines.join(' ');
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars - 1).replace(TRAILING_PARTIAL_TOKEN, '').trimEnd()}…`;
}

function capSection(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 14)).trimEnd()}\n...(truncated)`;
}

/**
 * Builds a bounded, vault-scrubbed, zero-container-wake Cross-Crew Digest
 * summarizing Work items, Crew memories, recent non-muted conversations, and
 * prior proactive initiative constraints for Stage 1 reflection.
 */
@Injectable()
export class CrewDigestService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async build(
    userId: string,
    settings: { readonly mutedBotIds: readonly string[] },
    timezone: string,
    now: Date = new Date(),
  ): Promise<CrewDigest> {
    const mutedSet = new Set(settings.mutedBotIds);
    const sevenDaysAgo = new Date(now.getTime() - 7 * DAY_MS);
    const fourteenDaysAgo = new Date(now.getTime() - 14 * DAY_MS);
    const cooldownCutoff = new Date(now.getTime() - DISMISSED_OR_SKIPPED_COOLDOWN_MS);

    const [
      projects,
      goals,
      tasks,
      deliverables,
      bots,
      activeTurns,
      memories,
      initiatives,
      dismissedInitiatives,
    ] = await Promise.all([
        this.prisma.project.findMany({
          where: { userId, status: 'ACTIVE' },
          orderBy: { updatedAt: 'desc' },
          take: 10,
          select: { id: true, name: true },
        }),
        this.prisma.goal.findMany({
          where: { userId, status: 'ACTIVE' },
          orderBy: { updatedAt: 'desc' },
          take: 10,
          select: { id: true, title: true, outcome: true, targetOn: true },
        }),
        this.prisma.task.findMany({
          where: { userId, status: { in: ['TODO', 'IN_PROGRESS', 'BLOCKED', 'IN_REVIEW'] } },
          orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }],
          take: 20,
          select: {
            title: true,
            status: true,
            blockedReason: true,
            dueOn: true,
            assigneeBotId: true,
          },
        }),
        this.prisma.deliverable.findMany({
          where: { userId, createdAt: { gte: fourteenDaysAgo } },
          orderBy: { createdAt: 'desc' },
          take: 15,
          select: { title: true, kind: true, botId: true },
        }),
        this.prisma.bot.findMany({
          where: { userId },
          orderBy: [{ sortOrder: 'asc' }, { updatedAt: 'desc' }],
          select: {
            id: true,
            name: true,
            role: true,
            kind: true,
            status: true,
            updatedAt: true,
            conversation: { select: { id: true } },
          },
        }),
        this.prisma.agentTurn.findMany({
          where: { bot: { userId }, status: { in: [...LIVE_TURN_STATUSES] } },
          select: { botId: true },
        }),
        this.prisma.memory.findMany({
          where: {
            userId,
            status: { in: ['ACTIVE', 'CANDIDATE'] },
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          },
          orderBy: [{ confirmations: 'desc' }, { updatedAt: 'desc' }],
          take: 120,
          select: { botId: true, kind: true, status: true, text: true, updatedAt: true },
        }),
        this.prisma.initiative.findMany({
          where: { userId },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 30,
          select: {
            topicKey: true,
            title: true,
            kind: true,
            status: true,
            targetBotId: true,
            feedbackNote: true,
            createdAt: true,
            resolvedAt: true,
            unmutedAt: true,
          },
        }),
        this.prisma.initiative.findMany({
          where: { userId, status: 'DISMISSED_ANGLE' },
          distinct: ['topicKey'],
          orderBy: [{ resolvedAt: 'desc' }, { createdAt: 'desc' }],
          select: { topicKey: true, status: true },
        }),
      ]);

    const mainBot = bots.find((b) => b.kind === 'MAIN') ?? null;
    const specialists = bots.filter((b) => b.kind === 'STANDARD' && !mutedSet.has(b.id));
    const liveTurnBotIds = new Set(activeTurns.map((t) => t.botId));

    const eligibleBotIds = specialists.map((b) => b.id);
    const busyBotIds = specialists
      .filter((b) => b.status !== 'IDLE' || liveTurnBotIds.has(b.id))
      .map((b) => b.id);

    const botNameById = new Map(bots.map((b) => [b.id, b.name]));

    const observableConvIds = [
      ...(mainBot?.conversation?.id !== undefined ? [mainBot.conversation.id] : []),
      ...specialists.flatMap((s) =>
        s.conversation?.id !== undefined ? [s.conversation.id] : [],
      ),
    ];

    const boundedConvIds = observableConvIds.slice(0, 16);
    const messagesByConv = new Map<
      string,
      Array<{
        conversationId: string;
        author: string;
        content: string;
        createdAt: Date;
      }>
    >();
    const perConvLists = await Promise.all(
      boundedConvIds.map(async (conversationId) => {
        const rows = await this.prisma.message.findMany({
          where: {
            conversationId,
            conversation: { bot: { userId } },
            author: { in: ['USER', 'BOT'] },
            content: { not: '' },
            createdAt: { gte: fourteenDaysAgo },
          },
          orderBy: [{ createdAt: 'desc' }, { sequence: 'desc' }],
          take: 24,
          select: { conversationId: true, author: true, content: true, createdAt: true },
        });
        return rows.filter((msg) => msg.conversationId === conversationId);
      }),
    );
    boundedConvIds.forEach((conversationId, index) => {
      const bucket = perConvLists[index];
      if (bucket !== undefined && bucket.length > 0) {
        messagesByConv.set(conversationId, bucket);
      }
    });
    const recentMessages = perConvLists.flat();

    const vault = new PrivacyVault();
    const local = localPartsInZone(now, timezone);
    const weekdayNames = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

    // 1. Account & Work Context (~3,500 chars)
    const contextLines: string[] = [
      `## Context`,
      `Now: ${now.toISOString()} (${weekdayNames[local.isoWeekday] ?? 'Day'} ${String(local.hour).padStart(2, '0')}:${String(local.minute).padStart(2, '0')} ${timezone})`,
      `Active Projects: ${
        projects.length > 0
          ? projects.map((p) => scrubExcerpt(vault, p.name, 80) ?? 'Project').join(', ')
          : '(none)'
      }`,
      `Active Goals (${String(goals.length)}):`,
      ...goals.map((g) => {
        const due = g.targetOn ? ` [target: ${g.targetOn}]` : '';
        const cleanOutcome = g.outcome ? scrubExcerpt(vault, g.outcome, 160) : null;
        const outcome = cleanOutcome !== null ? ` — ${cleanOutcome}` : '';
        const cleanTitle = scrubExcerpt(vault, g.title, 120) ?? 'Goal';
        return `- ${g.id}: ${cleanTitle}${due}${outcome}`;
      }),
    ];
    if (tasks.length > 0) {
      contextLines.push(`Open Tasks (${String(tasks.length)}):`);
      for (const t of tasks) {
        const assignee =
          t.assigneeBotId !== null ? (botNameById.get(t.assigneeBotId) ?? t.assigneeBotId) : 'unassigned';
        const blocked = t.blockedReason ? ` (blocked: ${scrubExcerpt(vault, t.blockedReason, 100) ?? 'redacted'})` : '';
        const due = t.dueOn ? ` [due ${t.dueOn}]` : '';
        contextLines.push(
          `- [${t.status}] ${scrubExcerpt(vault, t.title, 120) ?? 'Task'} @${assignee}${due}${blocked}`,
        );
      }
    }
    if (deliverables.length > 0) {
      contextLines.push(`Recent Deliverables (14d):`);
      for (const d of deliverables) {
        const author = d.botId !== null ? (botNameById.get(d.botId) ?? d.botId) : 'crew';
        contextLines.push(`- ${scrubExcerpt(vault, d.title, 120) ?? 'Deliverable'} (${d.kind}, by ${author})`);
      }
    }
    const contextSection = capSection(contextLines.join('\n'), 3_500);

    // 2. Initiative History & Hard Constraints (~2,500 chars)
    const blockedTopicKeys = [
      ...new Set(
        [...dismissedInitiatives, ...initiatives]
          .filter((i) => i.status === 'DISMISSED_ANGLE')
          .map((i) => i.topicKey),
      ),
    ];
    const blockedSet = new Set(blockedTopicKeys);
    const latestUnmutedByTopic = new Map<string, number>();
    for (const item of initiatives) {
      if (item.unmutedAt === null) continue;
      const ts = item.unmutedAt.getTime();
      const prev = latestUnmutedByTopic.get(item.topicKey);
      if (prev === undefined || ts > prev) latestUnmutedByTopic.set(item.topicKey, ts);
    }
    const cooldownTopicKeys = [
      ...new Set(
        initiatives
          .filter((i) => {
            if (i.status !== 'SKIPPED' && i.status !== 'IGNORED') return false;
            if (i.unmutedAt !== null) return false;
            if (blockedSet.has(i.topicKey)) return false;
            const effectiveAt = i.resolvedAt ?? i.createdAt;
            if (effectiveAt < cooldownCutoff) return false;
            const unmutedAt = latestUnmutedByTopic.get(i.topicKey);
            if (unmutedAt !== undefined && effectiveAt.getTime() <= unmutedAt) return false;
            return true;
          })
          .map((i) => i.topicKey),
      ),
    ];

    const historyLines: string[] = [
      `## Initiative Constraints & Recent History`,
      `Blocked topicKeys (NEVER suggest): ${blockedTopicKeys.length > 0 ? blockedTopicKeys.join(', ') : '(none)'}`,
      `Cooldown topicKeys 14d (DO NOT repeat): ${cooldownTopicKeys.length > 0 ? cooldownTopicKeys.join(', ') : '(none)'}`,
    ];
    if (goals.length === 0 && memories.length === 0 && recentMessages.length === 0) {
      historyLines.push(
        `Hint: Zero active goals and sparse context — prefer a brief CHECK_IN question (or SILENT if already asked recently).`,
      );
    }
    for (const item of initiatives.slice(0, 15)) {
      const target =
        item.targetBotId !== null ? (botNameById.get(item.targetBotId) ?? item.targetBotId) : 'none';
      const safeTitle = scrubExcerpt(vault, item.title, 120) ?? 'Initiative';
      const safeNote = item.feedbackNote ? scrubExcerpt(vault, item.feedbackNote, 120) : null;
      const note = safeNote !== null ? ` | note: ${safeNote}` : '';
      historyLines.push(
        `- [${item.status}] ${item.kind} "${safeTitle}" (${item.topicKey}) target=${target}${note}`,
      );
    }
    const historySection = capSection(historyLines.join('\n'), 2_500);

    // 3. Shared Workspace & Main Bot Memory (~2,500 chars)
    const sharedMemories = memories.filter(
      (m) =>
        m.status === 'ACTIVE' &&
        (m.botId === null || (mainBot !== null && m.botId === mainBot.id)),
    );
    const memLines: string[] = [`## Shared & Main Assistant Memories`];
    let memChars = 0;
    for (const m of sharedMemories) {
      const clean = scrubExcerpt(vault, m.text, 280);
      if (clean === null) continue;
      const line = `- [${m.kind}${m.botId === null ? ', workspace' : ', main'}] ${clean}`;
      if (memChars + line.length > 2_350) break;
      memLines.push(line);
      memChars += line.length;
    }
    const memorySection = capSection(memLines.join('\n'), 2_500);

    // 4. Main Bot Recent Thread (~2,800 chars, max 8 messages)
    const mainLines: string[] = [`## Main Assistant Recent Thread`];
    if (mainBot?.conversation?.id !== undefined) {
      const mainMsgs = (messagesByConv.get(mainBot.conversation.id) ?? [])
        .filter((m) => !isHiddenOperatorMessage(m.author, m.content))
        .slice(0, 8)
        .reverse();
      for (const m of mainMsgs) {
        const spoken = m.author === 'BOT' ? projectPublicSpeech(m.content) : m.content;
        const clean = scrubExcerpt(vault, spoken, MESSAGE_EXCERPT_CHARS);
        if (clean === null) continue;
        mainLines.push(`- ${m.author}: ${clean}`);
      }
    }
    const mainSection = capSection(mainLines.join('\n'), 2_800);

    // 5. Non-muted Specialists (remaining budget up to CREW_DIGEST_MAX_CHARS)
    const fixedLength =
      contextSection.length +
      historySection.length +
      memorySection.length +
      mainSection.length +
      16;
    const crewBudget = Math.max(800, CREW_DIGEST_MAX_CHARS - fixedLength);
    const crewLines: string[] = [`## Active Non-Muted Crew (${String(specialists.length)})`];

    if (specialists.length > 0) {
      const perBotBudget = Math.max(400, Math.floor(crewBudget / Math.max(1, specialists.length)));
      for (const bot of specialists) {
        const botState = busyBotIds.includes(bot.id) ? 'BUSY' : 'IDLE';
        const botLines: string[] = [
          `### ${bot.name} (${bot.id}) — ${bot.role || 'Specialist'} [${botState}]`,
        ];
        const botMems = memories
          .filter(
            (m) =>
              m.botId === bot.id &&
              (m.status === 'ACTIVE' || (m.status === 'CANDIDATE' && m.updatedAt >= sevenDaysAgo)),
          )
          .slice(0, 8);
        for (const m of botMems) {
          const clean = scrubExcerpt(vault, m.text, 240);
          if (clean === null) continue;
          const tag = m.status === 'CANDIDATE' ? 'tentative' : 'active';
          botLines.push(`- mem(${tag}/${m.kind}): ${clean}`);
        }
        if (bot.conversation?.id !== undefined) {
          const msgs = (messagesByConv.get(bot.conversation.id) ?? [])
            .filter((m) => m.createdAt >= sevenDaysAgo && !isHiddenOperatorMessage(m.author, m.content))
            .slice(0, 6)
            .reverse();
          for (const m of msgs) {
            const spoken = m.author === 'BOT' ? projectPublicSpeech(m.content) : m.content;
            const clean = scrubExcerpt(vault, spoken, MESSAGE_EXCERPT_CHARS);
            if (clean === null) continue;
            botLines.push(`- chat(${m.author}): ${clean}`);
          }
        }
        crewLines.push(capSection(botLines.join('\n'), perBotBudget));
      }
    }
    const crewSection = capSection(crewLines.join('\n'), crewBudget);

    const combined = [contextSection, historySection, memorySection, mainSection, crewSection].join(
      '\n\n',
    );
    const digestText =
      combined.length <= CREW_DIGEST_MAX_CHARS
        ? combined
        : combined.slice(0, CREW_DIGEST_MAX_CHARS - 1).trimEnd();

    return {
      digestText,
      blockedTopicKeys,
      cooldownTopicKeys,
      activeGoalIds: goals.map((g) => g.id),
      eligibleBotIds,
      busyBotIds,
    };
  }
}
