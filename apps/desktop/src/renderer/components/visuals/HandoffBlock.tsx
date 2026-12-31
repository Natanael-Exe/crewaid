import { Button, Chip } from '@heroui/react';
import { IconAlertCircle, IconArrowUpRight, IconFileText } from '@tabler/icons-react';
import {
  handoffQuestions,
  resolveVisualForRender,
  type VisualHandoffBlock,
  type VisualHandoffItem,
} from '@crewaid/shared';
import { useT } from '../../i18n/i18n';
import { textOfPart } from '../../state/transcriptRows';
import type { TranscriptMessage } from '../../state/viewTypes';
import { formatPreviewInternalPaths } from '../markdown/internalPaths';
import {
  QuestionCard,
  type QuestionActions,
  type QuestionsClosed,
} from '../questions/QuestionCard';
import { resultValue } from '../tools/toolPresentation';
import {
  isFoldedToolPart,
  partField,
  type FoldedToolPart,
  type ToolActivityPart,
} from '../tools/toolParts';

export interface HandoffArtifactTarget {
  readonly label: string;
  readonly deliverableId?: string | undefined;
  readonly attachmentId?: string | undefined;
}

export interface HandoffActions {
  readonly onOpenDeliverable?: ((target: HandoffArtifactTarget) => void) | undefined;
  readonly questions?: QuestionActions | undefined;
}

export interface LatestHandoffSummary {
  readonly messageId: string;
  readonly title: string | undefined;
  readonly block: VisualHandoffBlock;
  readonly revisionCount: number;
  readonly decisionsResolved: boolean;
  readonly hasLaterBotTurn: boolean;
}

function toolCallsInPart(
  part: TranscriptMessage['parts'][number],
): readonly (FoldedToolPart | TranscriptMessage['parts'][number])[] {
  if (part.type === 'tool-activity') {
    const calls = (part as Partial<ToolActivityPart>).calls;
    return Array.isArray(calls) ? calls : [];
  }
  if (part.type === 'tool-call' || part.type === 'tool-invocation') {
    return [part];
  }
  return [];
}

/**
 * Finds the most recent valid `handoff` block across a thread's messages
 * (preserving older revisions in transcript history while keeping the latest
 * handoff one click away in the right rail).
 */
export function extractLatestHandoff(
  messages: readonly TranscriptMessage[],
): LatestHandoffSummary | null {
  let latest: Omit<LatestHandoffSummary, 'decisionsResolved' | 'hasLaterBotTurn'> | null = null;
  let count = 0;
  let handoffIndex = -1;
  const currentTopic = messages.findLastIndex(isTopicStart);
  for (const [offset, msg] of messages.slice(currentTopic + 1).entries()) {
    for (const part of msg.parts) {
      for (const candidate of toolCallsInPart(part)) {
        const toolName = isFoldedToolPart(candidate)
          ? candidate.toolName
          : typeof partField(candidate, 'toolName') === 'string'
            ? (partField(candidate, 'toolName') as string)
            : undefined;
        if (toolName !== 'present_visual') continue;
        const input = isFoldedToolPart(candidate) ? candidate.input : partField(candidate, 'input');
        const output = isFoldedToolPart(candidate)
          ? candidate.output
          : partField(candidate, 'output');
        const payload = resolveVisualForRender(input, resultValue(output));
        if (payload === null) continue;
        for (const block of payload.blocks) {
          if (block.kind === 'handoff') {
            count += 1;
            handoffIndex = currentTopic + 1 + offset;
            latest = {
              messageId: msg.id,
              title: payload.title,
              block,
              revisionCount: count,
            };
          }
        }
      }
    }
  }
  if (latest === null) return null;
  let triggered = false;
  let hasLaterBotTurn = false;
  for (const message of messages.slice(handoffIndex + 1)) {
    if (message.author === 'USER' || (message.author === 'BOT' && message.fromBotId != null)) {
      triggered = true;
    } else if (
      triggered &&
      message.author === 'BOT' &&
      message.parts.some((part) => part.type === 'text' && textOfPart(part).trim() !== '')
    ) {
      hasLaterBotTurn = true;
      break;
    }
  }
  return {
    ...latest,
    decisionsResolved: messages.slice(handoffIndex + 1).some(isHumanReply),
    hasLaterBotTurn,
  };
}

function isTopicStart(message: TranscriptMessage): boolean {
  return message.author === 'SYSTEM' && message.startsTopic === true;
}

/** Something the person said, and not a row the app stored as theirs. */
function isHumanReply(message: TranscriptMessage): boolean {
  return (
    message.author === 'USER' &&
    message.automated !== true &&
    message.taskId === undefined &&
    message.routineId === undefined
  );
}

/**
 * The messages whose questions no longer wait, with what closed them: the
 * first reply or new topic after each. The server's rule, in
 * `open-questions.ts`, closes the same ones.
 */
export function closedQuestions(
  messages: readonly TranscriptMessage[],
): ReadonlyMap<string, QuestionsClosed> {
  const closed = new Map<string, QuestionsClosed>();
  let by: QuestionsClosed | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined) continue;
    if (isTopicStart(message)) by = 'topic';
    else if (isHumanReply(message)) by = 'answered';
    else if (message.author === 'BOT' && by !== undefined) closed.set(message.id, by);
  }
  return closed;
}

export function isActionableRightRailHandoff(summary: LatestHandoffSummary): boolean {
  return (
    summary.block.readyToReview.some(isOpenableItem) ||
    (!summary.decisionsResolved &&
      (summary.block.waitingOnYou.length > 0 || !summary.hasLaterBotTurn))
  );
}

export function isOpenableItem(item: VisualHandoffItem): boolean {
  return (
    item.status !== 'unpublished' &&
    (item.deliverableId !== undefined || item.attachmentId !== undefined)
  );
}

/**
 * First-class structured handoff block rendered in strict section order:
 * Outcome -> Ready to review -> Still open -> Waiting on you.
 */
export function HandoffBlock({
  block,
  actions,
  closed,
}: {
  readonly block: VisualHandoffBlock;
  readonly actions?: HandoffActions | undefined;
  /** Why its decisions no longer wait. */
  readonly closed?: QuestionsClosed | undefined;
}) {
  const t = useT();
  const pathLabel = t('tools.path');
  const clean = (value: string) => formatPreviewInternalPaths(value, pathLabel);

  const publishedCount = block.readyToReview.filter(
    (item) => item.status === 'published' && isOpenableItem(item),
  ).length;
  const totalCount = block.readyToReview.length;

  return (
    <div data-handoff-card data-handoff-revision={block.revision} className="flex flex-col gap-4">
      {/* 1. Outcome */}
      <section data-handoff-section="outcome" className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <h4 className="m-0 text-micro font-semibold uppercase tracking-[0.04em] text-muted">
            {t('visuals.handoff.outcome')}
          </h4>
          {block.revision !== undefined ? (
            <span className="rounded-full bg-surface-secondary px-2 py-0.5 text-micro tabular-nums text-muted">
              {t('visuals.handoff.revision', { version: block.revision })}
            </span>
          ) : null}
        </div>
        <p className="m-0 text-body leading-[22px] text-foreground">{clean(block.outcome)}</p>
      </section>

      {/* 2. Ready to review */}
      {totalCount > 0 ? (
        <section
          data-handoff-section="ready-to-review"
          className="flex flex-col gap-2 border-t border-separator/70 pt-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h4 className="m-0 text-micro font-semibold uppercase tracking-[0.04em] text-muted">
              {t('visuals.handoff.readyToReview')}
            </h4>
            <span data-handoff-filed-count className="text-micro tabular-nums text-muted">
              {t('visuals.handoff.filedCount', { ready: publishedCount, total: totalCount })}
            </span>
          </div>
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {block.readyToReview.map((item, idx) => {
              const openable = isOpenableItem(item);
              const displayLabel = clean(item.label);
              return (
                <li
                  key={`${item.deliverableId ?? item.attachmentId ?? item.label}-${idx}`}
                  data-handoff-artifact
                  data-artifact-status={item.status}
                  data-deliverable-id={item.deliverableId}
                  className="flex items-center justify-between gap-2 rounded-xl border border-border/80 bg-surface-secondary/50 px-3 py-2"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    <IconFileText
                      aria-hidden
                      className="mt-0.5 size-4 shrink-0 text-muted"
                      stroke={1.7}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-footnote font-medium text-foreground">
                          {displayLabel}
                        </span>
                        {item.version !== undefined ? (
                          <span className="text-micro tabular-nums text-muted">
                            {t('visuals.handoff.revision', { version: item.version })}
                          </span>
                        ) : null}
                        {item.status === 'unpublished' ? (
                          <Chip size="sm" variant="soft" color="default" className="h-4 px-1.5">
                            <Chip.Label className="text-micro">
                              {t('visuals.handoff.unpublished')}
                            </Chip.Label>
                          </Chip>
                        ) : item.status === 'superseded' ? (
                          <Chip size="sm" variant="soft" color="warning" className="h-4 px-1.5">
                            <Chip.Label className="text-micro">
                              {t('visuals.handoff.superseded')}
                            </Chip.Label>
                          </Chip>
                        ) : null}
                      </div>
                      {item.owner !== undefined || item.note !== undefined ? (
                        <p className="m-0 mt-0.5 truncate text-micro text-muted">
                          {[item.owner, item.note === undefined ? undefined : clean(item.note)]
                            .filter(Boolean)
                            .join(' · ')}
                        </p>
                      ) : null}
                    </div>
                  </div>
                  {openable ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      data-handoff-open
                      onPress={() =>
                        actions?.onOpenDeliverable?.({
                          label: displayLabel,
                          deliverableId: item.deliverableId,
                          attachmentId: item.attachmentId,
                        })
                      }
                      className="h-7 shrink-0 gap-1 rounded-full px-2.5 text-caption font-medium"
                    >
                      <span>{t('visuals.handoff.open')}</span>
                      <IconArrowUpRight aria-hidden className="size-3.5" stroke={1.8} />
                    </Button>
                  ) : (
                    <span className="shrink-0 text-micro text-muted">
                      {t('visuals.handoff.notAttached')}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {/* 3. Still open */}
      {block.stillOpen.length > 0 ? (
        <section
          data-handoff-section="still-open"
          className="flex flex-col gap-1.5 border-t border-separator/70 pt-3"
        >
          <h4 className="m-0 text-micro font-semibold uppercase tracking-[0.04em] text-muted">
            {t('visuals.handoff.stillOpen')}
          </h4>
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {block.stillOpen.map((open, idx) => (
              <li
                key={`${open.item}-${idx}`}
                className="flex items-start gap-2 text-footnote text-foreground"
              >
                <IconAlertCircle
                  aria-hidden
                  className="mt-0.5 size-3.5 shrink-0 text-muted"
                  stroke={1.8}
                />
                <div className="min-w-0 flex-1">
                  <span>{clean(open.item)}</span>
                  {open.owner !== undefined ? (
                    <span className="ms-1.5 text-micro text-muted">· {open.owner}</span>
                  ) : null}
                  {open.blocker !== undefined ? (
                    <p className="m-0 mt-0.5 text-micro text-muted">{clean(open.blocker)}</p>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {/* 4. Waiting on you — the person's decisions (visually distinct from tool approvals) */}
      {block.waitingOnYou.length > 0 ? (
        <section
          data-handoff-section={closed === undefined ? 'waiting-on-you' : undefined}
          data-handoff-decisions-resolved={closed === undefined ? undefined : true}
          className="border-t border-separator/70 pt-3"
        >
          <QuestionCard
            questions={handoffQuestions(block)}
            closed={closed}
            actions={actions?.questions}
          />
        </section>
      ) : null}
    </div>
  );
}
