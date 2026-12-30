import type { WebSource } from '@crewaid/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { systemBrowser } from '../src/renderer/bridge';
import { MessageGroup } from '../src/renderer/components/transcript/MessageGroup';
import {
  openWebSource,
  WebSourceChip,
  WebSourcesBar,
} from '../src/renderer/components/transcript/WebSourcesBar';
import type { TranscriptMessage } from '../src/renderer/state/viewTypes';

function source(index: number, overrides: Partial<WebSource> = {}): WebSource {
  return {
    url: `https://source-${index}.example.com/page-${index}`,
    title: `Source Title ${index}`,
    domain: `source-${index}.example.com`,
    ...overrides,
  };
}

describe('WebSourcesBar', () => {
  it('renders nothing when sources is empty or contains only untrusted URLs', () => {
    expect(renderToStaticMarkup(<WebSourcesBar sources={[]} markdown="" />)).toBe('');
    expect(
      renderToStaticMarkup(
        <WebSourcesBar
          sources={[{ url: 'javascript:alert(1)', title: 'Bad', domain: 'bad.invalid' }]}
          markdown=""
        />,
      ),
    ).toBe('');
  });

  it('renders up to 4 domain pills inline with cited source first and no +N more toggle', () => {
    const sources: WebSource[] = [
      source(1),
      source(2),
      source(3, {
        url: 'https://www.acme.io/guide/',
        title: 'Acme Complete Guide',
        domain: 'acme.io',
      }),
    ];
    const html = renderToStaticMarkup(
      <WebSourcesBar
        sources={sources}
        markdown="Details in [Acme Guide](https://acme.io/guide#pricing)."
      />,
    );

    expect(html).toContain('data-web-sources="3"');
    expect(html).toContain('Sources');
    expect(html).not.toContain('data-web-sources-toggle');
    expect(html).toContain('data-web-source-url="https://www.acme.io/guide/"');
    expect(html).toContain('title="Acme Complete Guide"');
    expect(html).toContain('acme.io');
    expect(html).toContain('source-1.example.com');
    expect(html).toContain('source-2.example.com');

    // Cited source appears before uncited consulted sources.
    expect(html.indexOf('https://www.acme.io/guide/')).toBeLessThan(
      html.indexOf('https://source-1.example.com/page-1'),
    );
  });

  it('renders 4 pills inline plus a +2 more disclosure toggle for 6 sources', () => {
    const sources = [1, 2, 3, 4, 5, 6].map((n) => source(n));
    const collapsed = renderToStaticMarkup(<WebSourcesBar sources={sources} markdown="" />);

    expect(collapsed).toContain('data-web-sources="6"');
    expect(collapsed).toContain('data-web-sources-toggle');
    expect(collapsed).toContain('aria-expanded="false"');
    expect(collapsed).toContain('+2 more');
    for (const n of [1, 2, 3, 4]) {
      expect(collapsed).toContain(
        `data-web-source-url="https://source-${n}.example.com/page-${n}"`,
      );
      expect(collapsed).toContain(`title="Source Title ${n}"`);
    }
    expect(collapsed).not.toContain('source-5.example.com');
    expect(collapsed).not.toContain('source-6.example.com');

    const expanded = renderToStaticMarkup(
      <WebSourcesBar sources={sources} markdown="" defaultExpanded />,
    );
    expect(expanded).toContain('aria-expanded="true"');
    expect(expanded).toContain('Show fewer');
    expect(expanded).toContain('source-5.example.com');
    expect(expanded).toContain('source-6.example.com');
  });

  it('opens clicked chips via onOpenUrl or systemBrowser.open, never window.open', () => {
    const item = source(1, {
      url: 'https://docs.acme.io/pricing',
      title: 'Pricing',
      domain: 'docs.acme.io',
    });
    const onOpenUrl = vi.fn();
    const browserSpy = vi.spyOn(systemBrowser, 'open').mockResolvedValue({ status: 'ok' });

    try {
      const chip = WebSourceChip({ source: item, onOpen: (url) => openWebSource(url, onOpenUrl) });
      const props = chip.props as {
        readonly 'data-web-source-url'?: string;
        readonly title?: string;
        readonly onClick?: () => void;
      };
      expect(props['data-web-source-url']).toBe('https://docs.acme.io/pricing');
      expect(props.title).toBe('Pricing');
      props.onClick?.();
      expect(onOpenUrl).toHaveBeenCalledWith('https://docs.acme.io/pricing');
      expect(browserSpy).not.toHaveBeenCalled();

      // Default path uses systemBrowser.open(url) and never touches window.open.
      const defaultChip = WebSourceChip({ source: item, onOpen: (url) => openWebSource(url) });
      const defaultProps = defaultChip.props as { readonly onClick?: () => void };
      defaultProps.onClick?.();
      expect(browserSpy).toHaveBeenCalledWith('https://docs.acme.io/pricing');
    } finally {
      browserSpy.mockRestore();
    }
  });

  it('renders WebSourcesBar directly beneath bot replies in MessageGroup, and not for user messages', () => {
    const sources = [source(1, { url: 'https://docs.acme.io/pricing', domain: 'docs.acme.io' })];
    const botMsg: TranscriptMessage = {
      id: 'm-bot',
      author: 'BOT',
      parts: [{ type: 'text', text: 'Pricing is on [Acme Docs](https://docs.acme.io/pricing).' }],
      timeLabel: '12:00 PM',
      createdAt: Date.now(),
      webSources: sources,
    };
    const botHtml = renderToStaticMarkup(<MessageGroup msg={botMsg} />);
    expect(botHtml).toContain('data-web-sources="1"');
    expect(botHtml).toContain('docs.acme.io');

    const userMsg: TranscriptMessage = {
      ...botMsg,
      id: 'm-user',
      author: 'USER',
    };
    const userHtml = renderToStaticMarkup(<MessageGroup msg={userMsg} />);
    expect(userHtml).not.toContain('data-web-sources');
  });
});
