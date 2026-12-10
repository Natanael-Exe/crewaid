import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Message } from '@ag-ui/core';
import { MessageSchema } from '@ag-ui/core/schemas';
import { Button } from '@heroui/react';
import { useT } from '../../i18n/i18n';
import { textOfPart, type WorkReceiptPart } from '../../state/transcriptRows';
import type { TranscriptMessage } from '../../state/viewTypes';
import { toReceiptSteps } from '../../chat/uiMessage';
import { formatElapsed } from '../WorkingIndicator';
import {
  partField,
  registerPartRenderer,
  renderPart,
  type AnyPart,
  type PartRenderContext,
} from '../PartRenderer';
import { isFoldedToolPart, type FoldedToolPart } from '../tools/toolParts';
import { ChatToolGroup } from '../ui';

interface CutResultInfo {
  readonly messageId: string;
  readonly bytes: number;
}

interface LoadedSteps {
  readonly steps: readonly TranscriptMessage[];
  readonly cutByCallId: ReadonlyMap<string, CutResultInfo>;
}

function asWorkReceiptPart(part: AnyPart): WorkReceiptPart | null {
  if (part.type !== 'work-receipt') return null;
  const triggerId = partField(part, 'triggerId');
  const workingMs = partField(part, 'workingMs');
  const steps = partField(part, 'steps');
  const failed = partField(part, 'failed');
  const live = partField(part, 'live');
  const stepMessageIds = partField(part, 'stepMessageIds');
  const stepRows = partField(part, 'stepRows');
  if (
    typeof triggerId !== 'string' ||
    typeof workingMs !== 'number' ||
    typeof steps !== 'number' ||
    typeof failed !== 'number' ||
    typeof live !== 'boolean' ||
    !Array.isArray(stepMessageIds) ||
    !Array.isArray(stepRows)
  ) {
    return null;
  }
  return part as unknown as WorkReceiptPart;
}

function toolCallIdsOf(part: AnyPart): string[] {
  if (isFoldedToolPart(part)) return [part.toolCallId];
  if (part.type === 'tool-activity') {
    const calls = partField(part, 'calls');
    if (Array.isArray(calls)) {
      return calls.filter(isFoldedToolPart).map((call: FoldedToolPart) => call.toolCallId);
    }
  }
  return [];
}

function toolResultContentOf(raw: unknown): string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return '';
  const content = (raw as Record<string, unknown>)['content'];
  if (typeof content === 'string') return content;
  if (content === undefined || content === null) return '';
  return JSON.stringify(content, null, 2);
}

/**
 * D-259: one quiet disclosure holding a request's work — step lines in order,
 * never as bubbles, with the tool rows between them.
 *
 * Folded by default ("Worked for 2h 4m · 2 failed") and fetches the request's
 * steps on demand in slim view. With "Show thinking and actions" on, receipts
 * start open and a live receipt shows steps as they arrive.
 */
export function WorkReceipt({
  part,
  context,
}: {
  part: AnyPart;
  context?: PartRenderContext | undefined;
}): ReactNode {
  const t = useT();
  const receipt = asWorkReceiptPart(part);
  const startsOpen = context?.showWork === true;
  const [expanded, setExpanded] = useState(startsOpen);
  const [loaded, setLoaded] = useState<LoadedSteps | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [fullResults, setFullResults] = useState<Readonly<Record<string, string>>>({});
  const [loadingResultId, setLoadingResultId] = useState<string | null>(null);
  const [failedResultIds, setFailedResultIds] = useState<ReadonlySet<string>>(() => new Set());
  const requestEpoch = useRef(0);

  useEffect(() => {
    if (startsOpen) setExpanded(true);
  }, [startsOpen]);

  const receiptSteps = context?.receiptSteps;
  const needsFetch =
    receipt !== null &&
    !receipt.live &&
    receiptSteps !== undefined &&
    (receipt.stepMessageIds.length === 0 || receiptSteps.slim);

  const loadRemoteSteps = useCallback(() => {
    if (receipt === null || receiptSteps === undefined) return;
    const epoch = ++requestEpoch.current;
    setLoading(true);
    setLoadFailed(false);
    void receiptSteps
      .loadSteps(receipt.triggerId)
      .then((response) => {
        if (requestEpoch.current !== epoch) return;
        const wire = response.messages.map((message) => MessageSchema.parse(message) as Message);
        const cutByMessageId = new Map(response.cut.map((entry) => [entry.messageId, entry]));
        const cutByCallId = new Map<string, CutResultInfo>();
        for (const message of wire) {
          if (message.role !== 'tool') continue;
          const entry = cutByMessageId.get(message.id);
          if (entry !== undefined) cutByCallId.set(message.toolCallId, entry);
        }
        setLoaded({
          steps: toReceiptSteps(wire, receiptSteps.botId),
          cutByCallId,
        });
      })
      .catch(() => {
        if (requestEpoch.current !== epoch) return;
        setLoadFailed(true);
      })
      .finally(() => {
        if (requestEpoch.current === epoch) setLoading(false);
      });
  }, [receipt, receiptSteps]);

  useEffect(() => {
    if (!expanded || !needsFetch || loaded !== null || loading || loadFailed) return;
    loadRemoteSteps();
  }, [expanded, needsFetch, loaded, loading, loadFailed, loadRemoteSteps]);

  useEffect(
    () => () => {
      requestEpoch.current += 1;
    },
    [],
  );

  const handleShowAll = useCallback(
    (messageId: string) => {
      if (receiptSteps === undefined) return;
      setLoadingResultId(messageId);
      setFailedResultIds((current) => {
        if (!current.has(messageId)) return current;
        const next = new Set(current);
        next.delete(messageId);
        return next;
      });
      void receiptSteps
        .loadToolResult(messageId)
        .then((response) => {
          const text = toolResultContentOf(response.message);
          setFullResults((current) => ({ ...current, [messageId]: text }));
        })
        .catch(() => {
          setFailedResultIds((current) => new Set([...current, messageId]));
        })
        .finally(() => {
          setLoadingResultId((current) => (current === messageId ? null : current));
        });
    },
    [receiptSteps],
  );

  if (receipt === null) return null;
  // While working with "Show thinking and actions" off, WorkingIndicator is the
  // single live bubble; the receipt stays hidden until the run ends.
  if (receipt.live && !startsOpen) return null;

  const summary = receipt.live
    ? t('receipt.working')
    : t('receipt.workedFor', { elapsed: formatElapsed(receipt.workingMs) });
  const label =
    receipt.failed > 0 ? `${summary} · ${t('receipt.failed', { count: receipt.failed })}` : summary;
  const steps = loaded !== null ? loaded.steps : receipt.stepRows;
  const cutByCallId = loaded?.cutByCallId;
  const stepContext: PartRenderContext = { ...context, showWork: true };

  return (
    <ChatToolGroup.Root
      data-work-receipt={receipt.triggerId}
      active={receipt.live}
      isExpanded={expanded}
      onExpandedChange={setExpanded}
      className="my-1 min-w-0 text-caption text-muted"
    >
      <ChatToolGroup.Trigger
        data-work-receipt-trigger
        className="crewaid-tool-disclosure tabular-nums"
      >
        {label}
      </ChatToolGroup.Trigger>
      <ChatToolGroup.Content>
        {!expanded ? null : loading ? (
          <p data-receipt-loading className="m-0 py-0.5 text-caption text-muted">
            {t('receipt.loading')}
          </p>
        ) : loadFailed ? (
          <div
            data-receipt-error
            className="flex items-center gap-2 py-0.5 text-caption text-muted"
          >
            <span>{t('receipt.loadFailed')}</span>
            <Button
              variant="ghost"
              size="sm"
              data-receipt-retry
              onPress={loadRemoteSteps}
              className="h-6 min-h-0 px-2 text-caption text-foreground"
            >
              {t('transcript.retry')}
            </Button>
          </div>
        ) : (
          <div data-receipt-steps className="flex flex-col gap-1.5">
            {steps.map((step) => (
              <div key={step.id} data-receipt-step={step.id} className="flex flex-col gap-1">
                {step.parts.map((stepPart, index) => {
                  const key = `${step.id}-p${index}`;
                  if (stepPart.type === 'text') {
                    const text = textOfPart(stepPart).trim();
                    if (text === '') return null;
                    return (
                      <p
                        key={key}
                        data-receipt-step-text
                        className="m-0 whitespace-pre-wrap text-caption leading-[18px] text-muted [overflow-wrap:anywhere] [unicode-bidi:plaintext]"
                      >
                        {text}
                      </p>
                    );
                  }
                  const cutMatches =
                    cutByCallId === undefined
                      ? []
                      : toolCallIdsOf(stepPart)
                          .map((callId) => cutByCallId.get(callId))
                          .filter((entry): entry is CutResultInfo => entry !== undefined);
                  return (
                    <div key={key} className="flex flex-col gap-1">
                      {renderPart(stepPart, { ...stepContext, streaming: step.live === true })}
                      {cutMatches.map((cut) => {
                        const expandedText = fullResults[cut.messageId];
                        if (expandedText !== undefined) {
                          return (
                            <pre
                              key={cut.messageId}
                              data-receipt-full-result={cut.messageId}
                              className="crewaid-tool-preview mt-1 max-h-[320px] overflow-y-auto overscroll-contain"
                            >
                              {expandedText}
                            </pre>
                          );
                        }
                        return (
                          <div key={cut.messageId} className="flex items-center gap-2">
                            <Button
                              variant="ghost"
                              size="sm"
                              data-receipt-show-all={cut.messageId}
                              isDisabled={loadingResultId === cut.messageId}
                              onPress={() => handleShowAll(cut.messageId)}
                              className="h-6 min-h-0 w-fit px-1.5 text-micro text-muted hover:text-foreground"
                            >
                              {t('receipt.showAll')}
                            </Button>
                            {failedResultIds.has(cut.messageId) ? (
                              <span className="text-micro text-danger">
                                {t('receipt.loadFailed')}
                              </span>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </ChatToolGroup.Content>
    </ChatToolGroup.Root>
  );
}

registerPartRenderer('work-receipt', WorkReceipt);
