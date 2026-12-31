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
import { toolPresentation } from '../tools/toolPresentation';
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

interface ToolCallEntry {
  readonly toolCallId: string;
  readonly toolName: string;
}

function toolCallsOf(part: AnyPart): ToolCallEntry[] {
  if (isFoldedToolPart(part)) {
    return [{ toolCallId: part.toolCallId, toolName: part.toolName }];
  }
  if (part.type === 'tool-activity') {
    const calls = partField(part, 'calls');
    if (Array.isArray(calls)) {
      return calls.filter(isFoldedToolPart).map((call: FoldedToolPart) => ({
        toolCallId: call.toolCallId,
        toolName: call.toolName,
      }));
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
 * Shown only with "Show thinking and actions" on: off, the operator asked to
 * see what a bot said, and a folded "Worked for 2h 4m · 2 failed" still opened
 * onto every step. On, it starts open, a live receipt shows steps as they
 * arrive, and once folded it fetches the request's steps on demand in slim view.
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
  const receiptSteps = context?.receiptSteps;
  const revisionKey =
    receipt === null
      ? ''
      : `${receipt.triggerId}|${receipt.runIds.join(',')}|${receipt.steps}|${receipt.live}|${receiptSteps?.slim ?? false}`;

  const [prevStartsOpen, setPrevStartsOpen] = useState(startsOpen);
  const [prevRevision, setPrevRevision] = useState(revisionKey);
  const [expanded, setExpanded] = useState(startsOpen);
  const [loaded, setLoaded] = useState<LoadedSteps | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [fullResults, setFullResults] = useState<Readonly<Record<string, string>>>({});
  const [loadingResultIds, setLoadingResultIds] = useState<ReadonlySet<string>>(() => new Set());
  const [failedResultIds, setFailedResultIds] = useState<ReadonlySet<string>>(() => new Set());
  const requestEpoch = useRef(0);
  const fetchControllers = useRef(new Set<AbortController>());
  const committedRevision = useRef(revisionKey);

  // Sync expansion immediately when "Show thinking and actions" toggles so turning
  // it OFF collapses before effects run and never fires a thundering-herd fetch.
  if (prevStartsOpen !== startsOpen) {
    setPrevStartsOpen(startsOpen);
    setExpanded(startsOpen);
  }
  if (prevRevision !== revisionKey) {
    setPrevRevision(revisionKey);
    setLoaded(null);
    setLoading(false);
    setLoadFailed(false);
    setFullResults({});
    setLoadingResultIds(new Set());
    setFailedResultIds(new Set());
  }

  useEffect(() => {
    if (committedRevision.current === revisionKey) return;
    committedRevision.current = revisionKey;
    requestEpoch.current += 1;
    for (const controller of fetchControllers.current) controller.abort();
    fetchControllers.current.clear();
  }, [revisionKey]);

  const needsFetch =
    receipt !== null &&
    !receipt.live &&
    receiptSteps !== undefined &&
    !receipt.triggerId.startsWith('request-') &&
    (receipt.stepMessageIds.length === 0 ||
      (receiptSteps.slim && receipt.steps > receipt.stepMessageIds.length + 1));

  const loadRemoteSteps = useCallback(() => {
    if (receipt === null || receiptSteps === undefined) return;
    const epoch = ++requestEpoch.current;
    const controller = new AbortController();
    fetchControllers.current.add(controller);
    setLoading(true);
    setLoadFailed(false);
    void receiptSteps
      .loadSteps(receipt.triggerId, controller.signal)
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
        const remoteSteps = toReceiptSteps(wire, receiptSteps.botId);
        // Never wipe already-held local steps with an empty remote response (e.g. older server).
        if (remoteSteps.length === 0 && receipt.stepRows.length > 0) return;
        setLoaded({
          steps: remoteSteps,
          cutByCallId,
        });
      })
      .catch(() => {
        if (requestEpoch.current !== epoch || controller.signal.aborted) return;
        // Fall back quietly to local steps when available (older server 404).
        if (receipt.stepRows.length > 0) return;
        setLoadFailed(true);
      })
      .finally(() => {
        fetchControllers.current.delete(controller);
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
      for (const controller of fetchControllers.current) controller.abort();
      fetchControllers.current.clear();
    },
    [],
  );

  const handleShowAll = useCallback(
    (messageId: string) => {
      if (receiptSteps === undefined) return;
      const epoch = requestEpoch.current;
      const controller = new AbortController();
      fetchControllers.current.add(controller);
      setLoadingResultIds((current) => new Set([...current, messageId]));
      setFailedResultIds((current) => {
        if (!current.has(messageId)) return current;
        const next = new Set(current);
        next.delete(messageId);
        return next;
      });
      void receiptSteps
        .loadToolResult(messageId, controller.signal)
        .then((response) => {
          if (requestEpoch.current !== epoch) return;
          const text = toolResultContentOf(response.message);
          setFullResults((current) => ({ ...current, [messageId]: text }));
        })
        .catch(() => {
          if (requestEpoch.current !== epoch || controller.signal.aborted) return;
          setFailedResultIds((current) => new Set([...current, messageId]));
        })
        .finally(() => {
          fetchControllers.current.delete(controller);
          if (requestEpoch.current !== epoch) return;
          setLoadingResultIds((current) => {
            if (!current.has(messageId)) return current;
            const next = new Set(current);
            next.delete(messageId);
            return next;
          });
        });
    },
    [receiptSteps],
  );

  if (receipt === null) return null;
  // "Show thinking and actions" off hides the receipt itself, live or finished.
  if (!startsOpen) return null;

  const summary = receipt.live
    ? t('receipt.working')
    : t('receipt.workedFor', { elapsed: formatElapsed(receipt.workingMs) });
  const label =
    receipt.failed > 0 ? `${summary} · ${t('receipt.failed', { count: receipt.failed })}` : summary;
  const steps = loaded !== null ? loaded.steps : receipt.stepRows;
  const cutByCallId = loaded?.cutByCallId;
  const stepContext: PartRenderContext = {
    ...context,
    showWork: true,
    // A question is answered on its card in the chat. Drawn here as well, it
    // would be a second copy with choices of its own.
    handoffActions: { onOpenDeliverable: context?.handoffActions?.onOpenDeliverable },
  };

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
                      : toolCallsOf(stepPart)
                          .map((call) => {
                            const info = cutByCallId.get(call.toolCallId);
                            if (info === undefined) return undefined;
                            const label = toolPresentation(call.toolName, context).title;
                            return { ...info, label };
                          })
                          .filter(
                            (entry): entry is CutResultInfo & { readonly label: string } =>
                              entry !== undefined,
                          );
                  const showCutLabel = stepPart.type === 'tool-activity' || cutMatches.length > 1;
                  return (
                    <div key={key} className="flex flex-col gap-1">
                      {renderPart(stepPart, { ...stepContext, streaming: step.live === true })}
                      {cutMatches.map((cut) => {
                        const expandedText = fullResults[cut.messageId];
                        if (expandedText !== undefined) {
                          return (
                            <div key={cut.messageId} className="flex flex-col gap-0.5">
                              {showCutLabel ? (
                                <span className="text-micro text-muted">{cut.label}</span>
                              ) : null}
                              <pre
                                data-receipt-full-result={cut.messageId}
                                className="crewaid-tool-preview mt-1 max-h-[320px] overflow-y-auto overscroll-contain"
                              >
                                {expandedText}
                              </pre>
                            </div>
                          );
                        }
                        return (
                          <div key={cut.messageId} className="flex items-center gap-2">
                            <Button
                              variant="ghost"
                              size="sm"
                              data-receipt-show-all={cut.messageId}
                              isDisabled={loadingResultIds.has(cut.messageId)}
                              onPress={() => handleShowAll(cut.messageId)}
                              className="h-6 min-h-0 w-fit px-1.5 text-micro text-muted hover:text-foreground"
                            >
                              {showCutLabel
                                ? `${t('receipt.showAll')} · ${cut.label}`
                                : t('receipt.showAll')}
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
