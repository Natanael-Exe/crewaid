import { describe, expect, it } from 'vitest';
import type { MessageAttachment } from '../src/renderer/components/attachments/AttachmentCard';
import {
  arrowStep,
  attachmentLayout,
  previewPosition,
} from '../src/renderer/components/attachments/attachmentLayout';

function file(id: string, filename: string, mimeType: string): MessageAttachment {
  return { id, filename, mimeType, sizeBytes: 2048 };
}

describe('attachmentLayout', () => {
  it('picks a layout by file count', () => {
    expect(attachmentLayout(1, false)).toBe('single');
    expect(attachmentLayout(2, false)).toBe('pair');
    expect(attachmentLayout(2, true)).toBe('pair');
    expect(attachmentLayout(3, false)).toBe('stack');
    expect(attachmentLayout(3, true)).toBe('grid');
  });
});

describe('previewPosition', () => {
  const files = [
    file('a', 'a.png', 'image/png'),
    file('b', 'b.zip', 'application/zip'),
    file('c', 'c.pdf', 'application/pdf'),
  ];

  it('steps over files that cannot be previewed', () => {
    expect(previewPosition(files, 'a')).toEqual({
      index: 0,
      total: 2,
      previousId: null,
      nextId: 'c',
    });
    expect(previewPosition(files, 'c')).toEqual({
      index: 1,
      total: 2,
      previousId: 'a',
      nextId: null,
    });
    expect(previewPosition(files, 'b')).toBeNull();
  });
});

describe('arrowStep', () => {
  const base = { modified: false, rtl: false, targetOwnsArrows: false };

  it('maps arrows to steps, mirrored in RTL', () => {
    expect(arrowStep({ ...base, key: 'ArrowRight' })).toBe(1);
    expect(arrowStep({ ...base, key: 'ArrowLeft' })).toBe(-1);
    expect(arrowStep({ ...base, key: 'ArrowRight', rtl: true })).toBe(-1);
  });

  it('leaves every other key press alone', () => {
    expect(arrowStep({ ...base, key: 'ArrowRight', modified: true })).toBeNull();
    expect(arrowStep({ ...base, key: 'ArrowRight', targetOwnsArrows: true })).toBeNull();
    expect(arrowStep({ ...base, key: 'Enter' })).toBeNull();
  });
});
