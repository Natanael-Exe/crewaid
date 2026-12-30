import { WEB_SOURCES_MAX_PER_TURN, type WebSource } from '@crewaid/shared';
import { describe, expect, it } from 'vitest';
import {
  extractCitedUrls,
  extractWebSourcesFromToolOutput,
  orderWebSources,
} from '../src/renderer/chat/webSources';

describe('webSources extraction and citation ordering', () => {
  it('extracts valid WebSource items from web_search stringified JSON or object and drops untrusted schemes and failed outputs', () => {
    const payload = {
      query: 'acme pricing 2026',
      results: [
        {
          title: 'Acme Pricing',
          url: 'https://www.acme.io/pricing/',
          domain: 'acme.io',
          publishedDate: '2026-03-01',
          highlights: ['Plans start at $20/mo.'],
        },
        {
          title: 'Injected Script',
          url: 'javascript:alert(1)',
          domain: 'evil.invalid',
          highlights: ['xss'],
        },
        {
          title: 'Local File',
          url: 'file:///etc/passwd',
          domain: 'localhost',
          highlights: ['secret'],
        },
        {
          title: 'Duplicate Canonical Pricing',
          url: 'https://acme.io/pricing#tiers',
          domain: 'acme.io',
          highlights: ['Duplicate'],
        },
        {
          title: 'Acme Changelog',
          url: 'https://docs.acme.io/changelog',
          domain: 'docs.acme.io',
          highlights: ['2026 release notes.'],
        },
      ],
    };

    const fromString = extractWebSourcesFromToolOutput('web_search', JSON.stringify(payload));
    const fromObject = extractWebSourcesFromToolOutput('web_search', payload);

    const expected: WebSource[] = [
      {
        url: 'https://www.acme.io/pricing/',
        title: 'Acme Pricing',
        domain: 'acme.io',
        publishedDate: '2026-03-01',
      },
      {
        url: 'https://docs.acme.io/changelog',
        title: 'Acme Changelog',
        domain: 'docs.acme.io',
      },
    ];

    expect(fromString).toEqual(expected);
    expect(fromObject).toEqual(expected);

    // Failed string outputs and non-web tools produce no sources.
    expect(
      extractWebSourcesFromToolOutput(
        'web_search',
        'web_search failed: Your monthly hosted web search allowance has been reached.',
      ),
    ).toEqual([]);
    expect(extractWebSourcesFromToolOutput('browser_read', payload)).toEqual([]);
    expect(extractWebSourcesFromToolOutput('web_search', 'not json')).toEqual([]);
  });

  it('extracts valid WebSource items when publishedDate is null or empty string and omits publishedDate', () => {
    const searchPayload = {
      query: 'null date search',
      results: [
        {
          title: 'Null Date Article',
          url: 'https://example.com/null-date',
          domain: 'example.com',
          publishedDate: null,
          highlights: ['Content without a published date.'],
        },
        {
          title: 'Empty Date Article',
          url: 'https://example.com/empty-date',
          domain: 'example.com',
          publishedDate: '',
          highlights: ['Content with an empty published date.'],
        },
      ],
    };

    const searchExtracted = extractWebSourcesFromToolOutput(
      'web_search',
      JSON.stringify(searchPayload),
    );
    expect(searchExtracted).toEqual([
      {
        url: 'https://example.com/null-date',
        title: 'Null Date Article',
        domain: 'example.com',
      },
      {
        url: 'https://example.com/empty-date',
        title: 'Empty Date Article',
        domain: 'example.com',
      },
    ]);
    expect('publishedDate' in (searchExtracted[0] ?? {})).toBe(false);
    expect('publishedDate' in (searchExtracted[1] ?? {})).toBe(false);

    const fetchPayload = {
      pages: [
        {
          url: 'https://docs.example.com/page',
          title: 'Docs Page',
          domain: 'docs.example.com',
          publishedDate: null,
          text: 'Body text',
        },
      ],
    };
    const fetchExtracted = extractWebSourcesFromToolOutput('web_fetch', fetchPayload);
    expect(fetchExtracted).toEqual([
      {
        url: 'https://docs.example.com/page',
        title: 'Docs Page',
        domain: 'docs.example.com',
      },
    ]);
    expect('publishedDate' in (fetchExtracted[0] ?? {})).toBe(false);
  });

  it('extracts only successful pages from web_fetch and excludes per-URL errors and failed strings', () => {
    const payload = {
      pages: [
        {
          url: 'https://docs.acme.io/pricing',
          title: 'Acme Docs Pricing',
          domain: 'docs.acme.io',
          publishedDate: '2026-04-10',
          text: 'Enterprise plan details...',
        },
        {
          url: 'https://slow.acme.io/timeout',
          title: 'Timed Out Page',
          domain: 'slow.acme.io',
          error: 'CRAWL_TIMEOUT: page timed out',
        },
        {
          url: 'file:///etc/hosts',
          title: 'Hosts',
          domain: 'localhost',
          text: '127.0.0.1 localhost',
        },
      ],
    };

    expect(extractWebSourcesFromToolOutput('web_fetch', JSON.stringify(payload))).toEqual([
      {
        url: 'https://docs.acme.io/pricing',
        title: 'Acme Docs Pricing',
        domain: 'docs.acme.io',
        publishedDate: '2026-04-10',
      },
    ]);
    expect(
      extractWebSourcesFromToolOutput('web_fetch', 'web_fetch failed: The request timed out.'),
    ).toEqual([]);
  });

  it('extracts Markdown links and bare URLs, canonicalizes them, orders cited before consulted, and rejects untrusted schemes', () => {
    const markdown = [
      'Avoid [bad](javascript:alert(1)) and [local](file:///etc/passwd).',
      'According to [the guide](https://www.example.com/guide/#overview), prices changed.',
      'More details at https://docs.acme.io/pricing/.',
      'Also see (https://en.wikipedia.org/wiki/Acme_(company)).',
    ].join(' ');

    const cited = extractCitedUrls(markdown);
    expect([...cited]).toEqual([
      'https://example.com/guide',
      'https://docs.acme.io/pricing',
      'https://en.wikipedia.org/wiki/Acme_(company)',
    ]);

    const sources: WebSource[] = [
      {
        url: 'https://consulted.example.org/notes',
        title: 'Consulted Notes',
        domain: 'consulted.example.org',
      },
      {
        url: 'https://docs.acme.io/pricing',
        title: 'Acme Pricing Docs',
        domain: 'docs.acme.io',
      },
      {
        url: 'https://example.com/guide',
        title: 'Example Guide',
        domain: 'example.com',
      },
      {
        url: 'https://www.example.com/guide/?#dup',
        title: 'Example Guide Duplicate',
        domain: 'example.com',
      },
      {
        url: 'javascript:void(0)',
        title: 'Untrusted',
        domain: 'bad.invalid',
      },
      {
        url: 'https://consulted-2.example.org/overview',
        title: 'Second Consulted',
        domain: 'consulted-2.example.org',
      },
    ];

    const ordered = orderWebSources(sources, markdown);
    expect(ordered.map((source) => source.url)).toEqual([
      'https://example.com/guide',
      'https://docs.acme.io/pricing',
      'https://consulted.example.org/notes',
      'https://consulted-2.example.org/overview',
    ]);
  });

  it('separates Markdown emphasis from bare URLs while preserving literal underscores', () => {
    const markdown =
      '**https://a.org/one**. _https://b.org/two_ `https://c.org/three` https://d.org/path_';
    expect([...extractCitedUrls(markdown)]).toEqual([
      'https://a.org/one',
      'https://b.org/two',
      'https://c.org/three',
      'https://d.org/path_',
    ]);
  });

  it('trims long unmatched closing runs without disturbing balanced URL parentheses', () => {
    const url = 'https://example.com/wiki/Acme_(company)';
    expect([...extractCitedUrls(url + ')'.repeat(50_000))]).toEqual([url]);
  });

  it('caps deduplicated sources at WEB_SOURCES_MAX_PER_TURN without duplicates', () => {
    const sources: WebSource[] = Array.from({ length: WEB_SOURCES_MAX_PER_TURN + 10 }, (_, i) => ({
      url: `https://example.com/article-${i}`,
      title: `Article ${i}`,
      domain: 'example.com',
    }));
    const withDupes: WebSource[] = [
      {
        url: 'https://www.example.com/article-0/#top',
        title: 'Duplicate 0',
        domain: 'example.com',
      },
      ...sources,
    ];

    const ordered = orderWebSources(withDupes, 'See https://example.com/article-5.');
    expect(ordered).toHaveLength(WEB_SOURCES_MAX_PER_TURN);
    expect(ordered[0]?.url).toBe('https://example.com/article-5');
  });

  it('completes in linear time on long unclosed or malformed Markdown links without ReDoS backtracking', () => {
    const longSlug = 'a'.repeat(80);
    const unclosedUrl = `[link](https://example.com/${longSlug} `;
    const unclosedNonUrl = `[link](not-a-url-${'x'.repeat(200)} `;
    const unclosedParen = `[link](https://example.com/path(${'b'.repeat(200)} `;

    const startedAt = performance.now();
    const citedUrl = extractCitedUrls(unclosedUrl);
    const citedNonUrl = extractCitedUrls(unclosedNonUrl);
    const citedParen = extractCitedUrls(unclosedParen);
    const citedBalanced = extractCitedUrls('[Wiki](https://en.wikipedia.org/wiki/Acme_(company))');
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(200);
    expect([...citedUrl]).toEqual([`https://example.com/${longSlug}`]);
    expect([...citedNonUrl]).toEqual([]);
    expect([...citedParen]).toEqual([`https://example.com/path(${'b'.repeat(200)}`]);
    expect([...citedBalanced]).toEqual(['https://en.wikipedia.org/wiki/Acme_(company)']);
  });
});
