// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  extractDroppedFiles,
  FileDropOverlay,
  hasDraggedFiles,
  useFileDrop,
} from '../src/renderer/components/attachments/AttachmentDropZone';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Harness({ onFiles }: { onFiles: (files: File[]) => void }) {
  const { draggingFiles, dropProps } = useFileDrop(onFiles);
  return (
    <section data-drop-host {...dropProps}>
      <div data-child>conversation</div>
      {draggingFiles ? <FileDropOverlay /> : null}
    </section>
  );
}

function makeDragEvent(
  type: 'dragenter' | 'dragover' | 'dragleave' | 'drop',
  dataTransfer: Partial<DataTransfer>,
  relatedTarget?: EventTarget | null,
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: {
      types: [],
      items: [],
      files: [],
      dropEffect: 'none',
      ...dataTransfer,
    },
    configurable: true,
  });
  if (relatedTarget !== undefined) {
    Object.defineProperty(event, 'relatedTarget', { value: relatedTarget, configurable: true });
  }
  return event;
}

describe('hasDraggedFiles', () => {
  it('detects OS file drags and ignores internal DOM drags', () => {
    expect(hasDraggedFiles({ types: ['Files'] })).toBe(true);
    expect(hasDraggedFiles({ types: ['text/plain', 'Files'] })).toBe(true);
    expect(hasDraggedFiles({ types: ['text/plain'] })).toBe(false);
    expect(hasDraggedFiles({ types: [] })).toBe(false);
    expect(hasDraggedFiles(null)).toBe(false);
  });
});

describe('extractDroppedFiles', () => {
  it('extracts files from DataTransfer.items while skipping directories and strings', () => {
    const md = new File(['# Hello'], 'playbook.md', { type: 'text/markdown' });
    const dirFile = new File([], 'folder');
    const items = [
      {
        kind: 'string',
        getAsFile: () => null,
      },
      {
        kind: 'file',
        webkitGetAsEntry: () => ({ isDirectory: true }),
        getAsFile: () => dirFile,
      },
      {
        kind: 'file',
        webkitGetAsEntry: () => ({ isDirectory: false }),
        getAsFile: () => md,
      },
    ] as unknown as DataTransferItemList;

    expect(extractDroppedFiles({ items, files: [dirFile, md] as unknown as FileList })).toEqual([
      md,
    ]);
  });

  it('returns no files when only a directory is dropped', () => {
    const dirFile = new File([], 'folder');
    const items = [
      {
        kind: 'file',
        webkitGetAsEntry: () => ({ isDirectory: true }),
        getAsFile: () => dirFile,
      },
    ] as unknown as DataTransferItemList;

    expect(extractDroppedFiles({ items, files: [dirFile] as unknown as FileList })).toEqual([]);
  });

  it('falls back to DataTransfer.files when items is empty', () => {
    const pdf = new File(['%PDF'], 'offer.pdf', { type: 'application/pdf' });
    expect(
      extractDroppedFiles({
        items: [] as unknown as DataTransferItemList,
        files: [pdf] as unknown as FileList,
      }),
    ).toEqual([pdf]);
  });
});

describe('useFileDrop + FileDropOverlay', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (root !== null) {
      act(() => root?.unmount());
      root = null;
    }
    container?.remove();
    container = null;
  });

  function mount(onFiles: (files: File[]) => void): HTMLElement {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(<Harness onFiles={onFiles} />);
    });
    const host = container.querySelector<HTMLElement>('[data-drop-host]');
    if (host === null) throw new Error('missing host');
    return host;
  }

  it('shows the overlay during file drag, survives nested enter/leave, and delivers files on drop', () => {
    const onFiles = vi.fn();
    const host = mount(onFiles);
    const child = host.querySelector<HTMLElement>('[data-child]')!;
    const md = new File(['# Plan'], 'cold-outreach-playbook.md', { type: 'text/markdown' });

    expect(host.querySelector('[data-file-drop-overlay]')).toBeNull();

    // Enter outer pane, then enter inner child, then leave inner child: overlay stays up.
    act(() => {
      host.dispatchEvent(makeDragEvent('dragenter', { types: ['Files'] }));
    });
    const overlay = host.querySelector('[data-file-drop-overlay]');
    expect(overlay).not.toBeNull();
    expect(overlay?.textContent).toContain('Drop files to attach');

    act(() => {
      child.dispatchEvent(makeDragEvent('dragenter', { types: ['Files'] }));
      child.dispatchEvent(makeDragEvent('dragleave', { types: ['Files'] }, host));
    });
    expect(host.querySelector('[data-file-drop-overlay]')).not.toBeNull();

    // Drop delivers the file and dismisses the overlay.
    const dropEvent = makeDragEvent('drop', {
      types: ['Files'],
      files: [md] as unknown as FileList,
    });
    act(() => {
      host.dispatchEvent(dropEvent);
    });
    expect(dropEvent.defaultPrevented).toBe(true);
    expect(host.querySelector('[data-file-drop-overlay]')).toBeNull();
    expect(onFiles).toHaveBeenCalledTimes(1);
    expect(onFiles).toHaveBeenCalledWith([md]);
  });

  it('ignores non-file drags and resets when leaving the pane or abandoning the drag', () => {
    const onFiles = vi.fn();
    const host = mount(onFiles);

    // Internal drag (e.g. queue row reorder) must not activate the overlay.
    act(() => {
      host.dispatchEvent(makeDragEvent('dragenter', { types: ['text/plain'] }));
    });
    expect(host.querySelector('[data-file-drop-overlay]')).toBeNull();

    // Leaving to outside dismisses the overlay.
    act(() => {
      host.dispatchEvent(makeDragEvent('dragenter', { types: ['Files'] }));
    });
    expect(host.querySelector('[data-file-drop-overlay]')).not.toBeNull();

    act(() => {
      host.dispatchEvent(makeDragEvent('dragleave', { types: ['Files'] }, document.body));
    });
    expect(host.querySelector('[data-file-drop-overlay]')).toBeNull();

    // Window blur / dragend also dismisses an abandoned drag.
    act(() => {
      host.dispatchEvent(makeDragEvent('dragenter', { types: ['Files'] }));
    });
    expect(host.querySelector('[data-file-drop-overlay]')).not.toBeNull();

    act(() => {
      window.dispatchEvent(new Event('dragend'));
    });
    expect(host.querySelector('[data-file-drop-overlay]')).toBeNull();
    expect(onFiles).not.toHaveBeenCalled();
  });
});
