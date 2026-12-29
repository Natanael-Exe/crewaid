import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '@heroui/react';
import {
  AttachmentCard,
  type MessageAttachment,
} from '../src/renderer/components/attachments/AttachmentCard';
import {
  AttachmentPreviewBody,
  loadedFor,
  previewKindLabelKey,
  previewKindOf,
} from '../src/renderer/components/attachments/AttachmentPreviewOverlay';
import { CsvTable } from '../src/renderer/components/attachments/CsvTable';
import {
  PreviewStepper,
  type PreviewNavigation,
} from '../src/renderer/components/attachments/PreviewStepper';
import { t } from '../src/renderer/i18n/i18n';

/**
 * What the preview overlay promises, per mime type.
 *
 * The edge that has bitten: kinds the window cannot render must degrade to
 * the download card rather than to a preview that lies. A PDF used to be one
 * of those — Electron ships no PDF viewer plugin, and the iframe embed painted
 * blank. It previews again now that the renderer draws the pages itself
 * (pdfPreview.tsx, PDF.js), so these cases pin which kinds own a Preview chip
 * and which do not.
 */

function attachment(mimeType: string, filename?: string): MessageAttachment {
  return {
    id: 'clx1a2b3c4d5e6f7g8h9i0j1',
    filename: filename ?? `file.${mimeType.split('/').pop()}`,
    mimeType,
    sizeBytes: 2048,
  };
}

function renderCsv(
  text: string,
  props: { variant?: 'modal' | 'rail'; textTruncated?: boolean } = {},
) {
  return renderToStaticMarkup(
    <I18nProvider>
      <CsvTable text={text} {...props} />
    </I18nProvider>,
  );
}

function render(attachment: MessageAttachment) {
  return renderToStaticMarkup(
    <I18nProvider>
      <AttachmentCard attachment={attachment} />
    </I18nProvider>,
  );
}

describe('previewKindOf', () => {
  it('previews the kinds the renderer can actually display', () => {
    expect(previewKindOf(attachment('image/png'))).toBe('image');
    expect(previewKindOf(attachment('video/mp4'))).toBe('video');
    expect(previewKindOf(attachment('video/webm'))).toBe('video');
    expect(previewKindOf(attachment('text/markdown'))).toBe('markdown');
    expect(previewKindOf(attachment('text/csv'))).toBe('csv');
    expect(previewKindOf(attachment('text/csv; charset=utf-8', 'apps.csv'))).toBe('csv');
    expect(previewKindOf(attachment('text/plain', 'applications.csv'))).toBe('csv');
    expect(previewKindOf(attachment('text/plain'))).toBe('text');
    expect(previewKindOf(attachment('application/json'))).toBe('text');
  });

  it('previews a PDF — the renderer draws it, Electron has no plugin for it', () => {
    expect(previewKindOf(attachment('application/pdf'))).toBe('pdf');
  });

  it('offers no preview for kinds with no renderer', () => {
    expect(previewKindOf(attachment('application/zip'))).toBeNull();
  });
});

describe('the card’s preview affordance', () => {
  it('offers Preview exactly for the kinds that can render', () => {
    expect(render(attachment('video/mp4'))).toContain('Preview');
    // Markdown is prose: the whole card is the way into the reader.
    expect(render(attachment('text/markdown'))).toContain('data-document-preview');
    expect(render(attachment('application/pdf'))).toContain('Preview');
  });

  it('keeps an image inline on the card rather than behind a Preview click', () => {
    // The inline thumbnail IS the preview; a second chip for it would be a
    // click between the operator and the screenshot’s whole point.
    const html = render(attachment('image/png'));

    expect(html).not.toContain('>Preview<');
    expect(html).toContain('Image');
  });
});

describe('CsvTable', () => {
  const sampleCsv = [
    'date,company,role,status,url,verified',
    '2026-12-10,Reddit,"Senior Frontend Software Engineer, Consumer Engineering",submitted,https://job-boards.greenhouse.io/reddit/jobs/8147617,confirmation page',
    '2026-12-10,Twilio,Staff Fullstack 8393931,submitted,https://job-boards.greenhouse.io/twilio/jobs/8393931,confirmation page',
    '2026-12-10,BadCo,Test Role,blocked,javascript:alert(1),',
  ].join('\n');

  it('renders semantic table markup instead of raw preformatted text and parses quoted commas', () => {
    const html = renderCsv(sampleCsv);
    expect(html).toContain('<table');
    expect(html).toContain('<thead');
    expect(html).toContain('<th');
    expect(html).toContain('<tbody');
    expect(html).toContain('<td');
    expect(html).not.toContain('<pre');
    expect(html).toContain('Senior Frontend Software Engineer, Consumer Engineering');
  });

  it('renders https links via ExternalLink and blocks unsafe link schemes', () => {
    const html = renderCsv(sampleCsv);
    expect(html).toContain('href="https://job-boards.greenhouse.io/reddit/jobs/8147617"');
    expect(html).toContain('data-link-blocked');
    expect(html).not.toContain('href="javascript:alert(1)"');
  });

  it('shows sort and copy controls in modal mode and enables row filtering past 6 rows', () => {
    const smallHtml = renderCsv(sampleCsv, { variant: 'modal' });
    expect(smallHtml).toContain('aria-sort="none"');
    expect(smallHtml).toContain('Sort by company');
    expect(smallHtml).toContain('Copy CSV');
    expect(smallHtml).toContain('Copy Markdown');
    expect(smallHtml).not.toContain('Filter table rows');

    const largeCsv = [
      'company,score',
      ...Array.from({ length: 7 }, (_, i) => `Company ${i},${i + 1}`),
    ].join('\n');
    const largeHtml = renderCsv(largeCsv, { variant: 'modal' });
    expect(largeHtml).toContain('Filter table rows');
  });

  it('keeps the rail variant compact without modal controls', () => {
    const html = renderCsv(sampleCsv, { variant: 'rail' });
    expect(html).toContain('data-csv-variant="rail"');
    expect(html).not.toContain('Copy CSV');
    expect(html).not.toContain('aria-sort');
    expect(html).not.toContain('Filter table rows');
  });

  it('shows an empty message for empty CSVs and trims split final lines when textTruncated is set', () => {
    expect(renderCsv('   \n')).toContain('This file is empty.');

    const truncatedHtml = renderCsv('company,role\nReddit,Engineer\nTwilio,BrokenHalf', {
      textTruncated: true,
    });
    expect(truncatedHtml).toContain('Reddit');
    expect(truncatedHtml).not.toContain('BrokenHalf');
    expect(truncatedHtml).toContain('Showing the first rows. Download for the rest.');
  });

  it('labels CSV attachments as Spreadsheet and renders CsvTable in AttachmentPreviewBody', () => {
    const kind = previewKindOf(attachment('text/csv', 'applications_2026-12-10.csv'));
    expect(kind).toBe('csv');
    expect(t(previewKindLabelKey(kind!))).toBe('Spreadsheet');
    expect(t(previewKindLabelKey(kind!))).not.toBe('Text file');

    const html = renderToStaticMarkup(
      <I18nProvider>
        <AttachmentPreviewBody
          kind="csv"
          filename="applications_2026-12-10.csv"
          failure={null}
          blob={null}
          url={null}
          text={sampleCsv}
          truncatedText={false}
        />
      </I18nProvider>,
    );
    expect(html).toContain('data-csv-table');
    expect(html).toContain('data-csv-variant="modal"');
    expect(html).toContain('<table');
    expect(html).not.toContain('<pre');
  });
});

describe('stepping between a message’s files', () => {
  const noop = () => undefined;
  function renderStepper(navigation: PreviewNavigation) {
    return renderToStaticMarkup(
      <I18nProvider>
        <PreviewStepper navigation={navigation} />
      </I18nProvider>,
    );
  }

  it('names the position and both steps', () => {
    const html = renderStepper({ index: 1, total: 5, onPrevious: noop, onNext: noop });
    expect(html).toContain('2 of 5');
    expect(html).toContain('aria-label="Previous file"');
    expect(html).toContain('aria-label="Next file"');
    expect(html).not.toContain('aria-disabled="true"');
  });

  // Reaching the last file must not drop keyboard focus to the page, which a
  // truly disabled button does.
  it('keeps an unavailable step focusable', () => {
    const html = renderStepper({ index: 0, total: 2, onPrevious: null, onNext: noop });
    expect(html.match(/aria-disabled="true"/g)).toHaveLength(1);
    expect(html).not.toMatch(/\sdisabled=""/);
  });

  // Otherwise the PDF viewer is handed the previous image's bytes for a frame.
  it('ignores bytes loaded for another file', () => {
    const loaded = { attachmentId: 'a' };
    expect(loadedFor(loaded, 'a')).toBe(loaded);
    expect(loadedFor(loaded, 'b')).toBeNull();
    expect(loadedFor(null, 'a')).toBeNull();
  });
});
