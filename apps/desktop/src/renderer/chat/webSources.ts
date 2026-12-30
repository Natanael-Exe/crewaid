import {
  canonicalizeWebSourceUrl,
  mergeWebSources,
  WebSourceSchema,
  type WebSource,
} from '@crewaid/shared';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseToolPayload(output: unknown): Record<string, unknown> | undefined {
  if (typeof output === 'string') {
    const trimmed = output.trim();
    if (!trimmed.startsWith('{')) return undefined;
    try {
      return asRecord(JSON.parse(trimmed) as unknown);
    } catch {
      return undefined;
    }
  }
  return asRecord(output);
}

function parseWebSourceCandidate(item: unknown): WebSource | undefined {
  const rec = asRecord(item);
  if (rec === undefined) return undefined;
  const publishedDate = rec['publishedDate'];
  const candidate = {
    url: rec['url'],
    title: rec['title'],
    domain: rec['domain'],
    ...(typeof publishedDate === 'string' && publishedDate !== '' ? { publishedDate } : {}),
  };
  const parsed = WebSourceSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Extracts validated, deduplicated `WebSource` entries from a successful
 * `web_search` or `web_fetch` tool result (either JSON string or object).
 * Failed tool outputs, non-web tools, per-URL fetch errors, and non-http(s)
 * URLs are ignored.
 */
export function extractWebSourcesFromToolOutput(toolName: string, output: unknown): WebSource[] {
  if (toolName !== 'web_search' && toolName !== 'web_fetch') return [];
  const payload = parseToolPayload(output);
  if (payload === undefined) return [];

  const extracted: WebSource[] = [];
  if (toolName === 'web_search') {
    const results = payload['results'];
    if (!Array.isArray(results)) return [];
    for (const item of results) {
      const source = parseWebSourceCandidate(item);
      if (source !== undefined) extracted.push(source);
    }
  } else {
    const pages = payload['pages'];
    if (!Array.isArray(pages)) return [];
    for (const page of pages) {
      const rec = asRecord(page);
      if (rec === undefined) continue;
      if (rec['error'] !== undefined && rec['error'] !== null) continue;
      const source = parseWebSourceCandidate(rec);
      if (source !== undefined) extracted.push(source);
    }
  }

  return mergeWebSources([], extracted);
}

function bareUrl(raw: string, markdown: string, start: number): string {
  // Count once. Recounting for every trailing ')' stalls the renderer on
  // long runs of punctuation. Balanced parentheses can belong to the URL.
  let excess = 0;
  for (const char of raw) {
    if (char === ')') excess++;
    else if (char === '(') excess--;
  }
  let end = raw.length;
  while (end > 0) {
    const last = raw.charAt(end - 1);
    if (last === ')' && excess > 0) excess--;
    // Only peel matching Markdown emphasis. A trailing '_' can be a real path.
    else if ((last === '*' || last === '_') && markdown[start - 1] === last) start--;
    else if (!/[.,;:!?'"\]}>]/.test(last)) break;
    end--;
  }
  return raw.slice(0, end);
}

const CITATION_URL_RE =
  /\]\(\s*(?:<([^>\s]+)>|((?:[^\s()]|\([^\s()]*\))+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)|(https?:\/\/[^\s<>'"`\]]+)/gi;

/**
 * Extracts canonicalized `http:` / `https:` URLs referenced in Markdown link
 * targets (`[label](url)`) and bare URLs, preserving left-to-right appearance
 * order and rejecting non-http(s) schemes.
 */
export function extractCitedUrls(markdown: string): ReadonlySet<string> {
  const cited = new Set<string>();
  if (markdown === '') return cited;

  CITATION_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CITATION_URL_RE.exec(markdown)) !== null) {
    const mdTarget = match[1] ?? match[2];
    const raw =
      mdTarget ?? (match[3] === undefined ? undefined : bareUrl(match[3], markdown, match.index));
    if (raw === undefined || raw === '') continue;
    const canonical = canonicalizeWebSourceUrl(raw);
    if (canonical !== null) cited.add(canonical);
  }
  return cited;
}

/**
 * Deduplicates `sources` (rejecting non-http(s) URLs and enforcing the
 * per-turn cap) and orders sources cited in `markdown` ahead of uncited
 * consulted sources.
 */
export function orderWebSources(sources: readonly WebSource[], markdown: string): WebSource[] {
  const deduped = mergeWebSources([], sources);
  if (deduped.length === 0) return [];

  const citedUrls = extractCitedUrls(markdown);
  if (citedUrls.size === 0) return deduped;

  const citedRank = new Map<string, number>();
  let nextRank = 0;
  for (const canonical of citedUrls) {
    citedRank.set(canonical, nextRank);
    nextRank += 1;
  }

  const cited: Array<{ readonly source: WebSource; readonly rank: number }> = [];
  const consulted: WebSource[] = [];
  for (const source of deduped) {
    const canonical = canonicalizeWebSourceUrl(source.url);
    const rank = canonical === null ? undefined : citedRank.get(canonical);
    if (rank !== undefined) {
      cited.push({ source, rank });
    } else {
      consulted.push(source);
    }
  }
  cited.sort((a, b) => a.rank - b.rank);
  return [...cited.map((entry) => entry.source), ...consulted];
}
