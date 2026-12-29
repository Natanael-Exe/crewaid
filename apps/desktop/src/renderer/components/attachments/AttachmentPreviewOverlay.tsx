import { lazy, Suspense, useEffect, useState } from 'react';
import { Button, Chip, Modal, Spinner, useOverlayState } from '@heroui/react';
import { IconDownload, IconX } from '@tabler/icons-react';
import {
  downloadAttachment,
  failureOf,
  isAbortError,
  isRetryable,
  useApiClient,
  type ApiFailure,
} from '../../api';
import { documentTitle } from '../reader/documentText';
import { DocumentReaderOverlay } from '../reader/DocumentReaderOverlay';
import type { MessageAttachment } from './AttachmentCard';
import { CsvTable } from './CsvTable';
import { PdfPreviewLoading } from './PdfPreviewLoading';
import { previewKindOf, type PreviewKind } from './previewKind';
import { PreviewStepper, usePreviewArrows, type PreviewNavigation } from './PreviewStepper';
import { IconButtonTooltip } from '../ui';
import { type PlainKey, useT } from '../../i18n/i18n';

/**
 * Loaded LAZY, on first open of a PDF preview: react-pdf's own module top
 * level reaches for `document`, which the desktop suites' static markup
 * render does not have. Nothing here should load PDF.js until an operator is
 * actually looking at a PDF.
 */
const PdfPreview = lazy(() => import('./pdfPreview'));

export { previewKindOf, type PreviewKind };

/** How much of a text file the overlay will render before it says it cut. */
const MAX_TEXT_CHARS = 200_000;

const PREVIEW_KIND_KEY: Record<PreviewKind, PlainKey> = {
  image: 'attachments.kind.image',
  video: 'attachments.kind.video',
  pdf: 'attachments.kind.pdf',
  markdown: 'attachments.kind.markdown',
  csv: 'attachments.kind.spreadsheet',
  text: 'attachments.kind.text',
};

export function previewKindLabelKey(kind: PreviewKind): PlainKey {
  return PREVIEW_KIND_KEY[kind];
}

/** Label beside the spinner while bytes are in flight. */
function Loading({ label }: { label: string }) {
  return (
    <div role="status" className="flex items-center justify-center gap-2 text-sm text-muted">
      <Spinner size="sm" color="current" aria-hidden />
      {label}…
    </div>
  );
}

interface LoadedPreview {
  readonly attachmentId: string;
  readonly failure: ApiFailure | null;
  /** The PDF branch draws from bytes; every kind saves through the URL. */
  readonly blob: Blob | null;
  readonly url: string | null;
  readonly text: string | null;
  readonly truncatedText: boolean;
}

/**
 * What was loaded, only if it belongs to the file being shown. Stepping to
 * another file renders once before any effect can clear the old bytes, and
 * that render must not hand an image to the PDF viewer.
 */
export function loadedFor<T extends { attachmentId: string }>(
  loaded: T | null,
  attachmentId: string,
): T | null {
  return loaded?.attachmentId === attachmentId ? loaded : null;
}

export function AttachmentPreviewOverlay({
  attachment,
  onClose,
  navigation,
}: {
  attachment: MessageAttachment;
  onClose: () => void;
  /** Present when the file was opened from a message with others beside it. */
  navigation?: PreviewNavigation | undefined;
}) {
  const t = useT();
  const client = useApiClient();
  const kind = previewKindOf(attachment);
  const [loaded, setLoaded] = useState<LoadedPreview | null>(null);
  const current = loadedFor(loaded, attachment.id);
  const url = current?.url ?? null;
  const blob = current?.blob ?? null;
  const text = current?.text ?? null;
  const truncatedText = current?.truncatedText ?? false;
  const failure = current?.failure ?? null;
  const overlay = useOverlayState({
    isOpen: kind !== null,
    onOpenChange: (open) => {
      if (!open) onClose();
    },
  });

  usePreviewArrows(navigation);

  useEffect(() => {
    if (kind === null) return undefined;
    const mounted = { current: true };
    const controller = new AbortController();
    let objectUrl: string | null = null;
    setLoaded(null);
    void (async () => {
      const attachmentId = attachment.id;
      try {
        const fetched = await downloadAttachment(client, attachmentId, controller.signal);
        if (!mounted.current) return;
        objectUrl = URL.createObjectURL(fetched);
        const base = {
          attachmentId,
          failure: null,
          blob: fetched,
          url: objectUrl,
          text: null,
          truncatedText: false,
        };
        setLoaded(base);
        if (kind === 'markdown' || kind === 'text' || kind === 'csv') {
          const full = await fetched.text();
          if (!mounted.current) return;
          // A preview that renders 40 MB of log is a frozen window; say it is
          // cut instead. The download still carries the whole file.
          const truncated = full.length > MAX_TEXT_CHARS;
          setLoaded({
            ...base,
            text: truncated ? full.slice(0, MAX_TEXT_CHARS) : full,
            truncatedText: truncated,
          });
        }
      } catch (caught: unknown) {
        if (!mounted.current || isAbortError(caught)) return;
        setLoaded({
          attachmentId,
          failure: failureOf(caught),
          blob: null,
          url: objectUrl,
          text: null,
          truncatedText: false,
        });
      }
    })();
    return () => {
      mounted.current = false;
      controller.abort();
      // The blob URL must not outlive the file being shown.
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl);
    };
  }, [client, attachment.id, kind]);

  if (kind === null) return null;

  const stepper =
    navigation !== undefined && navigation.total > 1 ? (
      <PreviewStepper navigation={navigation} />
    ) : null;

  const saveAttachment = () => {
    if (url === null) return;
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = attachment.filename;
    anchor.rel = 'noopener';
    anchor.click();
  };

  // Prose is read, not inspected: Markdown and plain text open in the
  // full-window reader at a reading measure, with the same Save the other
  // kinds have. CSV opens as an interactive table; JSON and logs keep the
  // monospace preview.
  const prose =
    kind === 'markdown' || (kind === 'text' && attachment.mimeType.startsWith('text/plain'));
  if (prose) {
    return (
      <DocumentReaderOverlay
        isOpen
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
        document={{
          title:
            kind === 'markdown' && text !== null
              ? documentTitle(text, attachment.filename)
              : attachment.filename,
          label: t(PREVIEW_KIND_KEY[kind]),
          format: kind === 'markdown' ? 'markdown' : 'text',
          source: text,
        }}
        status={
          failure !== null ? (
            <div className="flex flex-col gap-1 py-6 text-footnote text-muted">
              <span>
                {isRetryable(failure.code) ? t('attachments.previewFailed') : t('attachments.gone')}
              </span>
              <span className="text-caption">{failure.message}</span>
            </div>
          ) : text === null ? (
            <Loading label={t('attachments.loadingPreview')} />
          ) : null
        }
        footer={
          text !== null && text.length >= MAX_TEXT_CHARS ? t('attachments.truncated') : undefined
        }
        onDownload={url === null ? undefined : saveAttachment}
        navigation={stepper}
      />
    );
  }

  return (
    <Modal state={overlay}>
      <Modal.Backdrop variant="blur">
        <Modal.Container size="lg" placement="center" scroll="inside">
          <Modal.Dialog
            aria-label={t('attachments.previewOf', { name: attachment.filename })}
            className="w-fit max-w-[92vw] min-w-[min(420px,92vw)] overflow-hidden p-4"
          >
            <Modal.Header className="flex-row items-center gap-2 pb-3">
              <Modal.Heading className="min-w-0 flex-1 truncate text-callout font-semibold">
                {attachment.filename}
              </Modal.Heading>
              {stepper}
              <Chip color="default" variant="soft" size="sm">
                <Chip.Label>{t(PREVIEW_KIND_KEY[kind])}</Chip.Label>
              </Chip>
              <Button
                variant="primary"
                size="sm"
                isDisabled={url === null}
                onPress={saveAttachment}
                className="h-7 gap-1.5 rounded-lg px-2.5 text-caption"
              >
                <IconDownload className="size-3.5" stroke={1.8} aria-hidden />
                {t('attachments.save')}
              </Button>
              <IconButtonTooltip
                label={t('attachments.closePreview')}
                onPress={onClose}
                className="size-7 rounded-lg text-muted"
              >
                <IconX className="size-4" stroke={1.8} />
              </IconButtonTooltip>
            </Modal.Header>

            <Modal.Body className="p-0">
              <AttachmentPreviewBody
                kind={kind}
                filename={attachment.filename}
                failure={failure}
                blob={blob}
                url={url}
                text={text}
                truncatedText={truncatedText}
              />
            </Modal.Body>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}

/**
 * Presentational body exported separately so static-markup tests can verify
 * preview rendering without React Aria's portal.
 */
export function AttachmentPreviewBody({
  kind,
  filename,
  failure,
  blob,
  url,
  text,
  truncatedText,
}: {
  readonly kind: PreviewKind;
  readonly filename: string;
  readonly failure: ApiFailure | null;
  readonly blob: Blob | null;
  readonly url: string | null;
  readonly text: string | null;
  readonly truncatedText: boolean;
}) {
  const t = useT();
  if (failure !== null) {
    return (
      <div className="flex min-h-24 flex-col items-center justify-center gap-2 py-6 text-sm text-muted">
        <span>
          {isRetryable(failure.code) ? t('attachments.previewFailed') : t('attachments.gone')}
        </span>
        <span className="text-xs">{failure.message}</span>
      </div>
    );
  }
  if (kind === 'pdf') {
    return blob === null ? (
      <PdfPreviewLoading label={t('attachments.openingPdf')} />
    ) : (
      <Suspense fallback={<PdfPreviewLoading label={t('attachments.openingPdf')} />}>
        <PdfPreview file={blob} />
      </Suspense>
    );
  }
  if (kind === 'csv') {
    return text === null ? (
      <div className="flex h-48 w-[min(640px,85vw)] items-center justify-center">
        <Loading label={t('attachments.loadingPreview')} />
      </div>
    ) : (
      <CsvTable text={text} variant="modal" textTruncated={truncatedText} />
    );
  }
  if (kind === 'text') {
    return (
      <div className="max-h-[75vh] w-[min(720px,85vw)] overflow-y-auto rounded-xl border border-separator bg-background p-4">
        <pre className="whitespace-pre-wrap font-mono text-xs leading-relaxed text-foreground">
          {text === null ? t('attachments.loading') : text}
          {text !== null && text.length >= MAX_TEXT_CHARS
            ? `\n\n${t('attachments.truncated')}`
            : null}
        </pre>
      </div>
    );
  }
  if (kind === 'video') {
    return url === null ? (
      <div className="flex h-64 items-center justify-center">
        <Loading label={t('attachments.loadingPreview')} />
      </div>
    ) : (
      <video controls className="max-h-[75vh] w-[min(860px,85vw)] rounded-xl" src={url} />
    );
  }
  if (url === null) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loading label={t('attachments.loadingPreview')} />
      </div>
    );
  }
  // The image kind: full-bleed inside the overlay, contained by the
  // viewport so even a 1280px machine capture fits without scrolling.
  return (
    <img
      alt={filename}
      src={url}
      className="mx-auto max-h-[75vh] max-w-[85vw] rounded-xl object-contain"
    />
  );
}
