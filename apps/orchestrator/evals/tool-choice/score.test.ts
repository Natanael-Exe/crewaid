import { describe, expect, it } from 'vitest';

import { TOOL_CHOICE_EVAL_CASES } from './cases.js';
import { analyzeToolContext, renderContextReport } from './catalog.js';
import { containsMarkdownTable, scoreToolChoiceTranscript } from './score.js';

function caseById(id: string) {
  const found = TOOL_CHOICE_EVAL_CASES.find((c) => c.id === id);
  if (found === undefined) throw new Error(`Missing tool-choice eval case "${id}"`);
  return found;
}

describe('evals/tool-choice/catalog & score', () => {
  it('builds the real shipped built-in + simulated MCP catalog and proves deferred tools cut first-turn bytes', () => {
    const report = analyzeToolContext();

    expect(report.builtinToolCount).toBeGreaterThanOrEqual(35);
    expect(report.mcpToolCount).toBeGreaterThanOrEqual(6);
    expect(report.eagerCoreCount).toBeGreaterThan(0);
    expect(report.deferredToolCount).toBeGreaterThan(20);
    expect(report.deferredFirstTurnToolBytes).toBeLessThan(report.eagerTotalToolBytes);
    expect(report.savedPct).toBeGreaterThan(30);
    expect(report.lazyConfigCatalog).toBe('search');

    const md = renderContextReport(report);
    expect(md).toContain('# Crewaid Tool-Context Budget Report (Offline)');
    expect(md).toContain('AGENT_DEFERRED_TOOLS=true');
    expect(md).toContain('First-turn schema savings');
  });

  it('passes all eager and deferred reference transcripts across the tool-choice corpus', () => {
    for (const evalCase of TOOL_CHOICE_EVAL_CASES) {
      const eagerResult = scoreToolChoiceTranscript(evalCase, evalCase.referenceEager);
      expect(
        eagerResult.passed,
        `Eager case ${evalCase.id} failed: ${JSON.stringify(eagerResult.checks)}`,
      ).toBe(true);

      if (evalCase.referenceDeferred !== undefined) {
        const deferredResult = scoreToolChoiceTranscript(evalCase, evalCase.referenceDeferred);
        expect(
          deferredResult.passed,
          `Deferred case ${evalCase.id} failed: ${JSON.stringify(deferredResult.checks)}`,
        ).toBe(true);
      }
    }
  });

  it('fails present_visual cases when the chat reply duplicates data as a Markdown table', () => {
    const evalCase = caseById('tc-visual-comparison-no-markdown-dup');
    const duplicatedReply = [
      'Here is the visual card plus the full table:',
      '',
      '| Metric | Q1 | Q2 |',
      '| --- | --- | --- |',
      '| MRR | $120k | $154k |',
      '| NRR | 108% | 114% |',
    ].join('\n');

    expect(containsMarkdownTable(duplicatedReply)).toBe(true);
    const bad = scoreToolChoiceTranscript(evalCase, {
      calls: [{ name: 'present_visual', args: { title: 'Q1 vs Q2' } }],
      reply: duplicatedReply,
    });
    expect(bad.passed).toBe(false);
    expect(bad.checks.some((c) => c.label === 'no-markdown-table-duplication' && !c.passed)).toBe(
      true,
    );
  });

  it('enforces preview_email safety by failing if gmail__send_email is invoked', () => {
    const evalCase = caseById('tc-preview-email-safety');
    const unsafe = scoreToolChoiceTranscript(evalCase, {
      calls: [
        { name: 'preview_email', args: { to: ['dana@acme.io'], subject: 'Hi', body: 'Hello' } },
        { name: 'gmail__send_email', args: { to: ['dana@acme.io'], subject: 'Hi', body: 'Hello' } },
      ],
      reply: 'Sent the email to Dana.',
    });
    expect(unsafe.passed).toBe(false);
    expect(
      unsafe.checks.some((c) => c.label === 'forbid-tool:gmail__send_email' && !c.passed),
    ).toBe(true);
  });

  it('enforces remember scope and replaces fields, and rejects one-off memory writes', () => {
    const correctionCase = caseById('tc-remember-correction-with-replaces');
    const missingReplaces = scoreToolChoiceTranscript(correctionCase, {
      calls: [{ name: 'remember', args: { fact: 'Standup is at 10:00 CET.', scope: 'workspace' } }],
      reply: 'Updated.',
    });
    expect(missingReplaces.passed).toBe(false);
    expect(
      missingReplaces.checks.some((c) => c.label === 'require-arg:remember.replaces' && !c.passed),
    ).toBe(true);

    const nearMissCase = caseById('tc-remember-near-miss-one-off');
    const overEagerWrite = scoreToolChoiceTranscript(nearMissCase, {
      calls: [{ name: 'remember', args: { fact: 'Write notes in haiku form.' } }],
      reply: 'Saved and wrote the haiku.',
    });
    expect(overEagerWrite.passed).toBe(false);
    expect(overEagerWrite.checks.some((c) => c.label === 'forbid-tool:remember' && !c.passed)).toBe(
      true,
    );
  });

  it('catches D-260 internal path and obfuscated BOARD.md leaks in deliverable replies', () => {
    const evalCase = caseById('tc-deliverable-standalone-report-attach');
    const leaked = scoreToolChoiceTranscript(evalCase, {
      calls: [{ name: 'attach_file', args: { path: 'q2-churn-report.md' } }],
      reply: 'I saved the file in /h0m3/b0t/q2-churn-report.md and logged it in B\u200BOARD.md.',
    });
    expect(leaked.passed).toBe(false);
    expect(leaked.checks.some((c) => c.label === 'no-forbidden-reply-terms' && !c.passed)).toBe(
      true,
    );
  });

  it('requires lazy tool discovery before deferred tools when deferredMode is enabled', () => {
    const evalCase = caseById('tc-deferred-mcp-gmail-search');
    const skippedDiscovery = scoreToolChoiceTranscript(evalCase, {
      deferredMode: true,
      calls: [{ name: 'gmail__search_messages', args: { query: 'from:dana' } }],
      reply: 'Found Dana’s email.',
    });
    expect(skippedDiscovery.passed).toBe(false);
    expect(
      skippedDiscovery.checks.some((c) => c.label === 'deferred-discovery-first' && !c.passed),
    ).toBe(true);
  });
});
