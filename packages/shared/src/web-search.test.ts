import { describe, expect, it } from 'vitest';
import {
  WEB_SOURCES_MAX_PER_TURN,
  WebSourceSchema,
  canonicalizeWebSourceUrl,
  mergeWebSources,
} from './web-search.js';
import { BILLING_PLANS, BillingResponseSchema, RequestReceiptSchema } from './rest.js';
import { NativeToolInputs } from './native-tools.js';

describe('web-search shared contracts', () => {
  it('accepts http/https WebSource and rejects non-http schemes', () => {
    expect(
      WebSourceSchema.safeParse({
        url: 'https://docs.example.com/guide',
        title: 'Guide',
        domain: 'docs.example.com',
        publishedDate: '2026-12-01',
      }).success,
    ).toBe(true);
    expect(
      WebSourceSchema.safeParse({
        url: 'http://example.com/post',
        title: 'Post',
        domain: 'example.com',
      }).success,
    ).toBe(true);
    expect(
      WebSourceSchema.safeParse({
        url: 'javascript:alert(1)',
        title: 'Bad',
        domain: 'example.com',
      }).success,
    ).toBe(false);
    expect(
      WebSourceSchema.safeParse({
        url: 'file:///etc/passwd',
        title: 'Bad',
        domain: 'localhost',
      }).success,
    ).toBe(false);
    expect(
      WebSourceSchema.safeParse({
        url: 'data:text/html,<h1>x</h1>',
        title: 'Bad',
        domain: 'example.com',
      }).success,
    ).toBe(false);
  });

  it('canonicalizes www, trailing slash, and hash while preserving query params', () => {
    expect(canonicalizeWebSourceUrl('https://www.Example.com/guide/?ref=1#top')).toBe(
      'https://example.com/guide?ref=1',
    );
    expect(canonicalizeWebSourceUrl('https://example.com/guide?ref=1')).toBe(
      'https://example.com/guide?ref=1',
    );
    expect(canonicalizeWebSourceUrl('https://www.example.com/')).toBe('https://example.com/');
    expect(canonicalizeWebSourceUrl('https://example.com#section')).toBe('https://example.com/');
    expect(canonicalizeWebSourceUrl('http://www.example.com:8080/path/')).toBe(
      'http://example.com:8080/path',
    );
    expect(canonicalizeWebSourceUrl('javascript:void(0)')).toBeNull();
    expect(canonicalizeWebSourceUrl('file:///etc/passwd')).toBeNull();
    expect(canonicalizeWebSourceUrl('not-a-url')).toBeNull();
    expect(canonicalizeWebSourceUrl('https://user:password@example.com/')).toBeNull();
  });

  it('deduplicates equivalent URLs, drops invalid URLs, and caps at WEB_SOURCES_MAX_PER_TURN (25)', () => {
    const merged = mergeWebSources(
      [{ url: 'https://www.example.com/a/', title: 'A1', domain: 'example.com' }],
      [
        { url: 'https://example.com/a#sec', title: 'A2', domain: 'example.com' },
        { url: 'javascript:alert(1)', title: 'Bad', domain: 'example.com' },
        { url: 'https://example.com/b', title: 'B', domain: 'example.com' },
      ],
    );
    expect(merged).toHaveLength(2);
    expect(merged[0]?.title).toBe('A1');
    expect(merged[1]?.title).toBe('B');

    const many = Array.from({ length: 40 }, (_, i) => ({
      url: `https://example.com/p/${i}`,
      title: `Page ${i}`,
      domain: 'example.com',
    }));
    expect(mergeWebSources([], many)).toHaveLength(WEB_SOURCES_MAX_PER_TURN);
    expect(mergeWebSources([], many, 0)).toEqual([]);
    expect(mergeWebSources([], many, Number.NaN)).toEqual([]);
  });

  it('defaults RequestReceiptSchema.webSources to [] and enforces the 25-source cap', () => {
    const base = {
      triggerId: 'clz1234567890abcdefghijkl',
      runIds: ['run_1'],
      startedAt: '2026-12-01T10:00:00.000Z',
      endedAt: null,
      workingMs: 1000,
      steps: 2,
      failed: 0,
    };
    const withoutSources = RequestReceiptSchema.parse(base);
    expect(withoutSources.webSources).toEqual([]);

    const tooMany = Array.from({ length: WEB_SOURCES_MAX_PER_TURN + 1 }, (_, i) => ({
      url: `https://example.com/${i}`,
      title: `Source ${i}`,
      domain: 'example.com',
    }));
    expect(RequestReceiptSchema.safeParse({ ...base, webSources: tooMany }).success).toBe(false);
  });

  it('distinguishes an older server without web search from unlimited access', () => {
    expect(BILLING_PLANS.trial.webSearchAllowanceUsd).toBe(0.5);
    expect(BILLING_PLANS.starter.webSearchAllowanceUsd).toBe(2);
    expect(BILLING_PLANS.pro.webSearchAllowanceUsd).toBe(10);
    expect(BILLING_PLANS.internal.webSearchAllowanceUsd).toBeNull();

    const parsed = BillingResponseSchema.parse({
      plan: 'starter',
      status: 'active',
      period: { start: '2026-10-01T10:00:00.000Z', end: '2026-11-01T10:00:00.000Z' },
      cancelAtPeriodEnd: false,
      trialEligible: false,
      compute: { usedSeconds: 0, limitSeconds: 360000 },
      model: { usedUsd: 0, allowanceUsd: 5 },
      voice: {
        listen: { usedSeconds: 0, limitSeconds: 18000 },
        speak: { usedSeconds: 0, limitSeconds: 1800 },
      },
    });
    expect(parsed.webSearch).toBeUndefined();
  });

  it('validates web_search date filters and web_fetch url bounds', () => {
    expect(NativeToolInputs.web_search.safeParse({ query: '   ' }).success).toBe(false);
    expect(
      NativeToolInputs.web_search.safeParse({
        query: 'exa api updates',
        topic: 'news',
        depth: 'fast',
        numResults: 5,
        publishedAfter: '2026-12-01',
        publishedBefore: '2026-12-29',
        includeDomains: ['exa.ai'],
        excludeDomains: ['spam.example'],
      }).success,
    ).toBe(true);
    expect(
      NativeToolInputs.web_search.safeParse({
        query: 'exa api updates',
        publishedAfter: '2025-02-29',
      }).success,
    ).toBe(false);
    expect(
      NativeToolInputs.web_fetch.safeParse({
        urls: ['https://example.com/a', 'https://example.com/b'],
        maxCharacters: 8000,
        fresh: true,
      }).success,
    ).toBe(true);
    expect(
      NativeToolInputs.web_fetch.safeParse({
        urls: [
          'https://example.com/1',
          'https://example.com/2',
          'https://example.com/3',
          'https://example.com/4',
          'https://example.com/5',
          'https://example.com/6',
        ],
      }).success,
    ).toBe(false);
  });
});
