// Keep the delimiter and punctuation rules in sync with the chat path renderer.
const WORKSPACE_PATH =
  /(^|[\s([{"'`:,;=])(\/home\/bot(?:\/[^\s"'<>`()[\]{}]+)?)(?=$|[\s"'<>`()[\]{}.,;:!?/])/g;
const WORKSPACE_ROOT = /^\/home\/bot(?:\/(?:shared|(?:agents|groups)(?:\/[^/]+)?))?$/;

/** Finds cited files in appearance order, including paths wrapped in Markdown. */
export function extractWorkspacePaths(text: string): string[] {
  const paths = new Set<string>();
  for (const [, , raw] of text.matchAll(WORKSPACE_PATH)) {
    if (raw === undefined) continue;
    const path = raw.replace(/[.,;:!?]+$/, '').replace(/\/+$/, '');
    if (!WORKSPACE_ROOT.test(path)) paths.add(path);
  }
  return [...paths];
}
