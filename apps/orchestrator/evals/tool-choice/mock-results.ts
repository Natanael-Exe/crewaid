/**
 * Stand-in results for the shipped tools, whose real handlers need a computer, a
 * database or a user. Each keeps the wording of the real tool's reply and holds
 * what the next step of its case needs, since a model that opens a file and gets
 * a bare acknowledgement has nothing left to edit.
 */

const PRICING_PAGE = [
  '- heading "Pricing" [level=1] [ref=e1]',
  '- text: Starter $19 per month',
  '- text: Pro $49 per month',
  '- text: Enterprise, custom pricing',
].join('\n');

const README_LINES = [
  '# Billing API',
  '',
  'Customers recieve an invoice on the first of each month.',
];

const RESULTS: Readonly<Record<string, (args: unknown) => unknown>> = {
  browser_navigate: (args) =>
    [
      'navigated to https://example.com/pricing',
      ...(flag(args, 'readAfter') ? [PRICING_PAGE] : []),
    ].join('\n'),
  browser_read: () => PRICING_PAGE,
  web_search: () => ({ results: [] }),
  web_fetch: () => ({
    pages: [
      {
        url: 'https://example.com/pricing',
        title: 'Pricing',
        domain: 'example.com',
        text: PRICING_PAGE,
      },
    ],
  }),
  // The real tool answers with a picture; this says what the picture would show.
  capture_screen: () =>
    'Screen 1280x800. A Figma window fills the desktop. Its "Export PNG" button is at x=1120, y=64.',
  mouse_click: () => 'clicked left at 1120,64',
  fs_read: () => README_LINES.map((line, index) => `${String(index + 1)}\t${line}`).join('\n'),
  fs_grep: () => `README.md:3:${README_LINES[2] ?? ''}`,
  fs_edit: () => 'edited README.md (1 replacement, lines 3–3)',
  task_list: () =>
    [
      '41 EU invoice VAT field · IN_REVIEW · Crewaid',
      '43 Webhook retry jitter fix · IN_PROGRESS · Bolt',
    ].join('\n'),
  task_read: () =>
    [
      '42 Migrate webhook signatures to HMAC-SHA256 · IN_PROGRESS · Bolt',
      '',
      'Acceptance: dual-key rollover with zero dropped deliveries.',
    ].join('\n'),
  list_local_connectors: () =>
    [
      'Local connectors (1):',
      '- MacBook Pro (id: conn-mbp) · ONLINE · workspace: billing-api · harnesses: claude-code, default=claude-code · reportMode: summary',
    ].join('\n'),
  delegate_task: () => ({
    status: 'completed',
    summary: 'Nimbus Pro $59, Acme Pro $45, Orbit Pro $52 per seat per month.',
  }),
};

function flag(args: unknown, key: string): boolean {
  return typeof args === 'object' && args !== null && Reflect.get(args, key) === true;
}

export function mockToolResult(toolName: string, args: unknown): unknown {
  return RESULTS[toolName]?.(args) ?? `${toolName}: done.`;
}
