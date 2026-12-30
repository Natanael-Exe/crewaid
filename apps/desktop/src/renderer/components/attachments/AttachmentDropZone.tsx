import { IconPaperclip, IconPlus } from '@tabler/icons-react';
import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
// NOTE: FileTrigger is imported from react-aria-components DIRECTLY —
// HeroUI v3 does NOT re-export it (verified against the installed tree).
import { FileTrigger } from 'react-aria-components';
import { IconButtonTooltip } from '../ui';
import { useT } from '../../i18n/i18n';

/**
 * Attach affordances for the conversation pane and composer.
 *
 * AttachButton: HeroUI Button + Tooltip wrapped in FileTrigger, so "+" opens
 * the OS file picker.
 *
 * useFileDrop + FileDropOverlay: turns the full conversation pane into a file
 * drop target using native HTML5 DataTransfer events (React Aria's DropZone
 * checks `DragTypes` by MIME type rather than `'Files'`, which rejects OS file
 * drags in Chromium/Electron). Internal drags (e.g. queue reordering, text
 * selection) carry no `'Files'` type and pass through untouched.
 */

type FileSystemEntryLike = { readonly isDirectory?: boolean };
type WebkitDataTransferItem = DataTransferItem & {
  webkitGetAsEntry?: () => FileSystemEntryLike | null;
};

/** True when a drag event carries OS files rather than an internal DOM drag. */
export function hasDraggedFiles(
  dataTransfer: Pick<DataTransfer, 'types'> | null | undefined,
): boolean {
  if (dataTransfer == null) return false;
  return Array.from(dataTransfer.types).includes('Files');
}

/**
 * Extracts dropped files while ignoring directories. Prefers `items` so
 * folders can be filtered out via `webkitGetAsEntry`, falling back to `files`
 * when `items` is empty (e.g. synthetic events).
 */
export function extractDroppedFiles(
  dataTransfer: Pick<DataTransfer, 'items' | 'files'> | null | undefined,
): File[] {
  if (dataTransfer == null) return [];
  const items = dataTransfer.items;
  if (items !== undefined && items.length > 0) {
    const out: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind !== 'file') continue;
      const entry = (item as WebkitDataTransferItem).webkitGetAsEntry?.();
      if (entry?.isDirectory === true) continue;
      const file = item.getAsFile();
      if (file !== null) out.push(file);
    }
    return out;
  }
  return dataTransfer.files === undefined ? [] : Array.from(dataTransfer.files);
}

/**
 * Tracks OS file drags over a container and forwards dropped files to
 * `onFiles`. Uses an enter/leave depth counter plus window-level cleanup so
 * nested child transitions never flicker and abandoned drags never leave the
 * overlay stuck.
 */
export function useFileDrop(onFiles: (files: File[]) => void): {
  readonly draggingFiles: boolean;
  readonly dropProps: {
    readonly onDragEnter: (event: DragEvent<HTMLElement>) => void;
    readonly onDragOver: (event: DragEvent<HTMLElement>) => void;
    readonly onDragLeave: (event: DragEvent<HTMLElement>) => void;
    readonly onDrop: (event: DragEvent<HTMLElement>) => void;
  };
} {
  const dragDepthRef = useRef(0);
  const [draggingFiles, setDraggingFiles] = useState(false);

  const reset = useCallback(() => {
    dragDepthRef.current = 0;
    setDraggingFiles(false);
  }, []);

  useEffect(() => {
    if (!draggingFiles) return;
    window.addEventListener('dragend', reset);
    window.addEventListener('drop', reset);
    window.addEventListener('blur', reset);
    return () => {
      window.removeEventListener('dragend', reset);
      window.removeEventListener('drop', reset);
      window.removeEventListener('blur', reset);
    };
  }, [draggingFiles, reset]);

  const onDragEnter = useCallback((event: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDraggingFiles(true);
  }, []);

  const onDragOver = useCallback((event: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setDraggingFiles((open) => (open ? open : true));
  }, []);

  const onDragLeave = useCallback((event: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    const next = event.relatedTarget as Node | null;
    if (dragDepthRef.current === 0 || (next !== null && !event.currentTarget.contains(next))) {
      dragDepthRef.current = 0;
      setDraggingFiles(false);
    }
  }, []);

  const onDrop = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      dragDepthRef.current = 0;
      setDraggingFiles(false);
      const files = extractDroppedFiles(event.dataTransfer);
      if (files.length > 0) onFiles(files);
    },
    [onFiles],
  );

  return {
    draggingFiles,
    dropProps: { onDragEnter, onDragOver, onDragLeave, onDrop },
  };
}

/**
 * Full-pane visual drop target shown while dragging files over the
 * conversation. Stays `pointer-events-none` so mounting it never triggers
 * synthetic `dragleave` flicker on the underlying container.
 */
export function FileDropOverlay() {
  const t = useT();
  return (
    <div
      data-file-drop-overlay
      aria-hidden
      className="crewaid-file-drop-overlay pointer-events-none absolute inset-3 z-40 flex items-center justify-center rounded-[24px] border-2 border-dashed"
    >
      <div className="crewaid-file-drop-pill inline-flex items-center gap-2 rounded-full border border-glass-border bg-glass-strong px-5 py-2.5 text-callout font-medium text-foreground shadow-overlay backdrop-blur-xl">
        <IconPaperclip aria-hidden className="size-4 shrink-0 text-accent" stroke={1.9} />
        <span>{t('attachments.drop')}</span>
      </div>
    </div>
  );
}

export function AttachButton({ onFiles }: { onFiles: (files: File[]) => void }) {
  const t = useT();
  return (
    <FileTrigger
      allowsMultiple
      onSelect={(fileList) => {
        if (fileList && fileList.length > 0) onFiles(Array.from(fileList));
      }}
    >
      <IconButtonTooltip
        label={t('attachments.attach')}
        placement="top"
        // The same quiet ghost as the approval and dictation controls beside
        // it; filled accent is kept for Send, Stop and Voice.
        className="ms-0.5 mb-0.5 size-8 min-w-8 shrink-0 rounded-full bg-transparent text-muted"
      >
        <IconPlus className="size-4" stroke={1.8} />
      </IconButtonTooltip>
    </FileTrigger>
  );
}
