import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '@heroui/react';
import type { ComponentProps } from 'react';
import type { MessageAttachment } from '../src/renderer/components/attachments/AttachmentCard';
import { AttachmentGroup } from '../src/renderer/components/attachments/AttachmentGroup';

function file(id: string, filename: string, mimeType: string): MessageAttachment {
  return { id, filename, mimeType, sizeBytes: 2048 };
}

function images(count: number): MessageAttachment[] {
  return Array.from({ length: count }, (_, i) => file(`img${i}`, `shot-${i}.png`, 'image/png'));
}

function render(
  attachments: MessageAttachment[],
  props: Partial<ComponentProps<typeof AttachmentGroup>> = {},
) {
  return renderToStaticMarkup(
    <I18nProvider>
      <AttachmentGroup attachments={attachments} align="end" {...props} />
    </I18nProvider>,
  );
}

const cards = (html: string) => html.match(/data-attachment-card=/g)?.length ?? 0;

describe('AttachmentGroup', () => {
  it('leaves one file as the full card', () => {
    const html = render(images(1));
    expect(html).toContain('crewaid-file-attachment');
    expect(html).not.toContain('See all');
    expect(cards(html)).toBe(1);
  });

  it('sets two files side by side with no toggle', () => {
    const html = render(images(2));
    expect(html).toContain('data-attachment-layout="pair"');
    expect(html).not.toContain('See all');
    expect(cards(html)).toBe(2);
  });

  it('collapses three or more to one front tile', () => {
    const html = render(images(5));
    expect(html).toContain('data-attachment-layout="stack"');
    expect(html).toContain('See all 5');
    expect(html).toContain('aria-expanded="false"');
    expect(cards(html)).toBe(1);
  });

  it('shows every file when expanded', () => {
    const html = render(images(5), { defaultExpanded: true });
    expect(html).toContain('data-attachment-layout="grid"');
    expect(html).toContain('Show less');
    expect(html).toContain('aria-expanded="true"');
    expect(cards(html)).toBe(5);
  });

  it('keeps name and download on a tile with no image or preview', () => {
    const html = render([
      file('zip', 'archive.zip', 'application/zip'),
      file('png', 'shot.png', 'image/png'),
    ]);
    expect(html).toContain('archive.zip');
    expect(html).toContain('Download archive.zip');
    expect(html).not.toContain('Preview archive.zip');
    // Static markup never loads the image, so this is the fallback tile.
    expect(html).toContain('shot.png');
    expect(html).toContain('Show shot.png at full size');
  });

  it('keeps each filed-task link when expanded', () => {
    const html = render(images(3), {
      defaultExpanded: true,
      filedTask: () => ({ taskId: 't1', title: 'Launch' }),
      onOpenTask: () => undefined,
    });
    expect(html.match(/→ Launch/g)).toHaveLength(3);
  });
});
