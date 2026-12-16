import { tool } from './tool-contract.js';
import { NativeToolInputs } from '@crewaid/shared';
import type { z } from 'zod';

import { CONTAINED_BUILTIN, OBSERVING_BUILTIN } from './tool-registry.js';
import type { RegisteredTool, ToolContext } from './tool-registry.js';
import {
  MEMORY_FACT_MAX_CHARS,
  MEMORY_TOTAL_MAX_CHARS,
  type MemoryService,
} from '../memory/memory.service.js';

/**
 * What one search may spend.
 *
 * The registry's 100 KiB MODEL_RESULT_MAX_BYTES still applies as a backstop;
 * this is the tighter bound a search needs for its own reasons. A result that
 * fills the context is one the model then has to work around, and the point
 * of searching rather than reading everything is to spend less.
 */
const SEARCH_MAX_FACTS = 8;
const SEARCH_MAX_EXCERPTS = 5;
const SEARCH_MAX_CHARS = 4_000;
import {
  containsVaultPlaceholder,
  neutralizeDelimiters,
  renderEntry,
} from '../memory/memory-select.js';

/**
 * A fact's `detail`, on the line below it: a DECISION's reason, where an
 * OBSERVED claim was read, or a note such as a user's correction (D-251).
 * Tools read it back so the reason travels with the claim; the injected block
 * never carries it, because a rationale stated as fact is D-079's defect.
 */
function renderDetail(row: {
  readonly kind?: string;
  readonly source?: string;
  readonly detail?: string | null;
}): string {
  const detail = row.detail?.trim() ?? '';
  if (detail === '') return '';
  const label = row.kind === 'DECISION' ? 'why' : row.source === 'OBSERVED' ? 'from' : 'note';
  return `  ${label}: ${neutralizeDelimiters(detail).replace(/\s+/g, ' ')}\n`;
}

/**
 * M5-BE-21, moved to Postgres by CC-31 / D-073.
 *
 * What changed, and what did not
 *
 * D-069 put these three tools over `/home/bot/shared/MEMORY.md`. The problem
 * they solve is unchanged and is still trimming: an invariant held only in the
 * history being summarised away becomes a correctness bug the moment it goes.
 * What changed is that a file on one machine cannot BE the memory the product
 * asked for — it is per-machine, so it expresses neither the user-global
 * memory a new bot starts with nor a bot's own — and it sat on a volume the
 * retention reaper exists to delete.
 *
 * The bound (16,000 characters) and the duplicate handling survive
 * unchanged, because the reasoning behind them never depended on storage.
 *
 * These tools can no longer start a machine
 *
 * Every one of them used to reach `shared-document.ts` -> `context.session`
 * -> `computerHandle.ensure`, so reading the memory could wake a 2 GiB
 * desktop. That cost is what D-069 cited for NOT injecting memory at turn
 * start, and it is now gone rather than re-balanced: a Postgres read wakes
 * nothing. D-069 named that exit itself — "if trimming still loses invariants
 * in real use, injection is the next move" — and CC-32 takes it.
 */

type RememberInput = z.output<typeof NativeToolInputs.remember>;

function kindOf(value: RememberInput['kind']) {
  return value.toUpperCase() as
    'PREFERENCE' | 'CONVENTION' | 'FACT' | 'DECISION' | 'TASK_STATE' | 'RESOURCE';
}

/** Sections, because "what everyone knows" and "what I know" are different claims.
 * A shared row carries its author's name when one is known — the label that
 * stops a bot reading a teammate's work as its own. */
function renderMemory(
  rows: readonly {
    botId: string | null;
    groupId?: string | null;
    text: string;
    authorBotId?: string | null;
    kind?: string;
    source?: string;
    detail?: string | null;
  }[],
  authorNames?: ReadonlyMap<string, string>,
): string {
  const global = rows.filter((r) => r.botId === null && (r.groupId ?? null) === null);
  const group = rows.filter((r) => r.botId === null && (r.groupId ?? null) !== null);
  const own = rows.filter((r) => r.botId !== null);
  const parts: string[] = [];
  if (global.length > 0)
    parts.push(
      `Shared with your other bots:\n${global.map((r) => renderEntry(r, authorNames) + renderDetail(r)).join('')}`,
    );
  if (group.length > 0)
    parts.push(
      `Shared with your group:\n${group.map((r) => renderEntry(r, authorNames) + renderDetail(r)).join('')}`,
    );
  if (own.length > 0)
    parts.push(`Yours alone:\n${own.map((r) => renderEntry(r) + renderDetail(r)).join('')}`);
  return parts.join('\n');
}

export function memoryTools(memories: MemoryService): RegisteredTool[] {
  return [
    {
      name: 'memory_read',
      behavior: OBSERVING_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description:
            'Read your durable memory — facts that outlive this conversation. Includes what is ' +
            'shared with the other bots on your account and what is yours alone. Read it when ' +
            'you need something established before this conversation started, or that you may ' +
            'have been told long enough ago to have been trimmed from your context.',
          inputSchema: NativeToolInputs.memory_read,
          execute: async () => {
            const rows = await memories.liveFor(
              context.userId,
              context.botId,
              ['ACTIVE'],
              context.groupId ?? null,
            );
            if (rows.length === 0) {
              // One answer for absent and empty, because they mean the same
              // thing to a model: nothing has been remembered yet. A "failed"
              // here would make a bot stop rather than start.
              return 'Nothing has been remembered yet. remember() starts it.';
            }
            const authorNames = await memories.namesFor(
              context.userId,
              rows
                .filter((row) => row.botId === null && row.authorBotId != null)
                .map((row) => row.authorBotId!),
            );
            const text = renderMemory(rows, authorNames);
            if (text.length <= MEMORY_TOTAL_MAX_CHARS) return text;
            return (
              `${text.slice(0, MEMORY_TOTAL_MAX_CHARS)}\n\n` +
              '[truncated — the memory is larger than one read. Use memory_search to find ' +
              'something specific.]'
            );
          },
        }),
    },
    {
      name: 'remember',
      behavior: { ...CONTAINED_BUILTIN, forbidSecretResolution: true },
      build: (context: ToolContext) =>
        tool({
          description:
            `Save one durable fact (at most ${MEMORY_FACT_MAX_CHARS} characters). For a correction, ` +
            'set replaces to the old text and fact to the new text. Never forget the original first. ' +
            'State the fact so a bot with no other context could act on it. Leave passing events in the transcript.',
          inputSchema: NativeToolInputs.remember,
          execute: async ({ fact, kind, scope, detail, replaces }, options) => {
            const claim = fact.trim();
            if (claim === '') return 'remember refused: a fact is required';
            if (containsVaultPlaceholder(claim) || containsVaultPlaceholder(detail)) {
              return 'remember refused: cannot store redacted privacy placeholders or sensitive credentials.';
            }
            if (claim.length > MEMORY_FACT_MAX_CHARS) {
              return (
                `remember refused: ${claim.length} characters, over the ` +
                `${MEMORY_FACT_MAX_CHARS} limit. Shorten the fact and retry, or split it into separate claims. ` +
                'For a correction, keep replaces on the corrected fact. Do not forget the original.'
              );
            }

            if (
              scope === 'group' &&
              (context.groupId === undefined || context.groupId === null || context.groupId === '')
            ) {
              return 'remember refused: you are not in a group. Check the intended scope before trying again.';
            }

            const botId = scope === 'mine' ? context.botId : null;
            const groupId = scope === 'group' ? (context.groupId ?? null) : null;

            const result = await memories.remember({
              userId: context.userId,
              botId,
              groupId,
              authorBotId: context.botId,
              currentGroupId: context.groupId ?? null,
              kind: kindOf(kind),
              text: claim,
              replaces,
              detail: detail.trim() || undefined,
              messageId: await context.attachmentHost(options.toolCallId),
            });
            if (result.status === 'stale') {
              return 'remember refused: replaces must match one current fact in this scope. Call memory_read and check the old text and scope before retrying.';
            }
            if (result.status === 'full') {
              return (
                `remember refused: the memory is full (${result.used} of ${MEMORY_TOTAL_MAX_CHARS} ` +
                'characters). Read it with memory_read and consolidate outdated facts using replaces.'
              );
            }
            if (result.status === 'confirmed') return `Already remembered: ${result.text}`;
            if (result.status === 'promoted') return `Remembered: ${result.text}`;
            // A new fact often contradicts an old one rather than adding to
            // it ("deploys run on Tuesdays" beside "...on Fridays"). Shown,
            // never decided: similar text is just as often two true facts.
            const conflicts = await memories
              .conflictsWith(context.userId, { botId, groupId }, claim)
              .catch(() => []);
            if (conflicts.length === 0) return `Remembered: ${claim}`;
            return (
              `Remembered: ${claim}\n\nThese memories say something similar and may now be out ` +
              `of date:\n${conflicts.map((c) => `- ${c.text}`).join('\n')}\n` +
              'If one of them is no longer true, forget it.'
            );
          },
        }),
    },
    {
      name: 'memory_search',
      behavior: OBSERVING_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description:
            'Search what you know and what you have discussed. Covers your durable memory and ' +
            'your own past conversations with this user, including things nobody wrote down as a ' +
            'fact. Use it when you need something specific from earlier — a decision and why it ' +
            'was made, a name, where something lives — rather than reading the whole memory.',
          inputSchema: NativeToolInputs.memory_search,
          execute: async ({ query }: { query: string }) => {
            const text = query.trim();
            if (text === '') return 'memory_search refused: a query is required';

            const [facts, transcript] = await Promise.all([
              memories.search(
                context.userId,
                context.botId,
                text,
                SEARCH_MAX_FACTS,
                context.groupId ?? null,
              ),
              memories.searchTranscript(context.userId, context.botId, text, SEARCH_MAX_EXCERPTS),
            ]);

            if (facts.length === 0 && transcript.length === 0) {
              // A sentence, not an empty string. A bare empty result reads to
              // a model as a failure and it retries with a reworded query,
              // which costs another round trip to learn the same thing.
              return `Nothing in your memory or past conversations matches “${text}”.`;
            }

            const sections: string[] = [];
            if (facts.length > 0) {
              // Names first, so a shared fact is met WITH its author rather
              // than as an unattributed claim — the same gap the injected
              // block closes. Search is where a model fishes for what a
              // teammate did; an unattributed hit there is the same résumé
              // theft the injection block's prefix exists to stop.
              const authorNames = await memories.namesFor(
                context.userId,
                facts
                  .filter((f) => f.botId === null && f.authorBotId != null)
                  .map((f) => f.authorBotId!),
              );
              sections.push(
                `Remembered:\n${facts
                  .map((f) => {
                    // Two different warnings, for two different weaknesses.
                    // CANDIDATE: searchable and never injected, so a model
                    // meeting one here has to be told it is unconfirmed —
                    // otherwise the asymmetry that makes automatic extraction
                    // safe is invisible at the one moment it matters.
                    // OBSERVED: read off a page or a tool result, so
                    // it is REPORTABLE and never adoptable. Search is where a
                    // model meets one, and an unattributed line read off a web
                    // page is indistinguishable from something the user said.
                    // The origin travels with the claim or the claim does not
                    // travel.
                    const marks: string[] = [];
                    if (f.status === 'CANDIDATE') marks.push('unconfirmed');
                    if (f.source === 'OBSERVED') {
                      marks.push(
                        f.sourceRef === null || f.sourceRef === ''
                          ? 'read from an external source, not established'
                          : `read from ${f.sourceRef}, not established`,
                      );
                    }
                    const mark = marks.length === 0 ? '' : ` (${marks.join('; ')})`;
                    const from =
                      f.botId === null && f.authorBotId != null
                        ? `[from ${authorNames.get(f.authorBotId) ?? 'a teammate'}] `
                        : '';
                    return `- ${from}${f.text}${mark}\n${renderDetail(f)}`.trimEnd();
                  })
                  .join('\n')}`,
              );
              // What a bot looked up is what it still uses: the ranking
              // signal decay reads. A failed count must not fail the search.
              await memories
                .recordUse(
                  context.userId,
                  facts.map((f) => f.id),
                )
                .catch(() => undefined);
            }
            if (transcript.length > 0) {
              sections.push(
                `From earlier conversations:\n${transcript
                  .map((t) => {
                    const who = t.author === 'USER' ? 'the user' : 'you';
                    const when = t.createdAt.toISOString().slice(0, 10);
                    return `- ${when}, ${who}: ${t.excerpt.replace(/\s+/g, ' ').trim()}`;
                  })
                  .join('\n')}`,
              );
            }

            const rendered = sections.join('\n\n');
            if (rendered.length <= SEARCH_MAX_CHARS) return rendered;
            return `${rendered.slice(0, SEARCH_MAX_CHARS)}\n\n[truncated — narrow the query.]`;
          },
        }),
    },
    {
      name: 'forget',
      behavior: CONTAINED_BUILTIN,
      build: (context: ToolContext) =>
        tool({
          description:
            'Remove a fact in a separate step from remember. For corrections, use remember with replaces. ' +
            'Pass only the old fact text from memory_read, without its bullet or author prefix.',
          inputSchema: NativeToolInputs.forget,
          execute: async ({
            fact,
            scope,
            id,
          }: {
            fact: string;
            scope?: 'mine' | 'group' | 'workspace' | undefined;
            id?: string | undefined;
          }) => {
            const claim = fact.trim();
            if (claim === '') return 'forget refused: the fact to remove is required';

            // CANDIDATE included: this guard runs BEFORE the match, so an
            // ACTIVE-only read makes `forget` claim the memory is empty while
            // memory_search is returning the very row being dismissed.
            const rows = await memories.liveFor(
              context.userId,
              context.botId,
              ['ACTIVE', 'CANDIDATE'],
              context.groupId ?? null,
            );
            if (rows.length === 0) return 'Nothing has been remembered yet.';

            let matches = await memories.matching(
              context.userId,
              context.botId,
              claim,
              context.groupId ?? null,
            );
            if (id !== undefined) {
              matches = matches.filter((row) => row.id === id);
            } else if (scope === 'mine') {
              matches = matches.filter((row) => row.botId === context.botId);
            } else if (scope === 'group') {
              matches = matches.filter(
                (row) =>
                  row.botId === null &&
                  row.groupId === (context.groupId ?? null) &&
                  row.groupId !== null,
              );
            } else if (scope === 'workspace') {
              matches = matches.filter(
                (row) => row.botId === null && (row.groupId ?? null) === null,
              );
            }
            if (matches.length === 0) {
              return (
                'forget failed: that is not in the memory. It may have been changed or already ' +
                'removed — call memory_read and try again.'
              );
            }
            if (matches.length > 1) {
              return (
                'forget failed: that matches more than one fact (e.g. workspace, group, and private scopes). ' +
                'Pass scope ("mine", "group", or "workspace") or id to select exactly one.'
              );
            }

            const target = matches[0];
            if (target === undefined)
              return 'forget failed: the memory moved; try memory_read again.';
            await memories.forget(context.userId, target);
            return `Forgotten: ${target.text}`;
          },
        }),
    },
  ];
}
