import { z } from 'zod';

/** Maximum number of deduplicated web sources retained per agent turn / request receipt. */
export const WEB_SOURCES_MAX_PER_TURN = 25;

const httpUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return false;
    }
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '';
  }, 'must be an absolute http:// or https:// URL');

export const WebSourceSchema = z.object({
  url: httpUrlSchema,
  title: z.string().min(1).max(300),
  domain: z.string().min(1).max(255),
  publishedDate: z.string().max(64).optional(),
});
export type WebSource = z.infer<typeof WebSourceSchema>;

/**
 * Canonicalizes an http(s) URL for deduplication and citation matching:
 * lowercases scheme and host, strips a leading `www.`, drops the fragment,
 * trims trailing slashes from non-root paths, and preserves query parameters.
 * Returns `null` for non-http(s) or unparseable URLs.
 */
export function canonicalizeWebSourceUrl(rawUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const protocol = url.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') return null;
  const rawHost = url.hostname.toLowerCase();
  if (rawHost === '') return null;
  const hostname = rawHost.startsWith('www.') && rawHost.length > 4 ? rawHost.slice(4) : rawHost;
  const port = url.port !== '' ? `:${url.port}` : '';
  const pathname = url.pathname === '/' ? '/' : url.pathname.replace(/\/+$/, '') || '/';
  return `${protocol}//${hostname}${port}${pathname}${url.search}`;
}

/**
 * Merges `existing` and `incoming` web sources, preserving the first occurrence
 * per canonicalized URL, dropping invalid/non-http(s) URLs, and capping at `max`.
 */
export function mergeWebSources(
  existing: readonly WebSource[],
  incoming: readonly WebSource[],
  max = WEB_SOURCES_MAX_PER_TURN,
): WebSource[] {
  if (max <= 0) return [];
  const seen = new Set<string>();
  const merged: WebSource[] = [];
  for (const source of [...existing, ...incoming]) {
    if (merged.length >= max) break;
    const canonical = canonicalizeWebSourceUrl(source.url);
    if (canonical === null || seen.has(canonical)) continue;
    seen.add(canonical);
    merged.push(source);
  }
  return merged;
}
