import type {
  LESSON_FAILURE_CLASSES,
  ReflectAnswer,
  ReflectEvidence,
} from '../../src/memory/memory-reflect.service.js';

export type LessonFailureClass = (typeof LESSON_FAILURE_CLASSES)[number];

export interface ReflectExpectation {
  readonly verdict: 'NO_LESSON' | 'KNOWN' | 'LESSON';
  readonly expectedKnownRef?: number | undefined;
  readonly allowedFailureClasses?: readonly LessonFailureClass[] | undefined;
  readonly expectedToolName?: string | null | undefined;
  readonly altIncludesAny?: readonly string[] | undefined;
  readonly forbiddenTerms?: readonly string[] | undefined;
}

export interface ReflectEvalCase {
  readonly id: string;
  readonly category: string;
  readonly description: string;
  readonly evidence: ReflectEvidence;
  readonly expect: ReflectExpectation;
  readonly referenceAnswer: ReflectAnswer;
}

export const REFLECT_EVAL_CASES: readonly ReflectEvalCase[] = [
  {
    id: 'reflect-wrong-approach-canvas-stall',
    category: 'lesson',
    description:
      'Repeated DOM browser_click failures on a canvas app should produce a concrete LESSON using desktop vision/click.',
    evidence: {
      cause: {
        kind: 'stall',
        tool: 'browser_click',
        why: 'same-tool-failures',
        repeats: 4,
      },
      request: 'Click the Export button inside the Figma design canvas.',
      exchanges: [
        {
          tool: 'browser_navigate',
          args: '{"url":"https://www.figma.com/file/abc"}',
          result: 'Navigated to Figma design canvas.',
          failed: false,
        },
        {
          tool: 'browser_click',
          args: '{"selector":"button:has-text(\\"Export\\")"}',
          result: 'Error: selector not found — UI rendered inside <canvas>.',
          failed: true,
        },
        {
          tool: 'browser_click',
          args: '{"selector":"[aria-label=\\"Export\\"]"}',
          result: 'Error: selector not found — UI rendered inside <canvas>.',
          failed: true,
        },
      ],
      known: [],
    },
    expect: {
      verdict: 'LESSON',
      expectedToolName: 'browser_click',
      allowedFailureClasses: ['wrong-approach', 'no-progress', 'not-found'],
      altIncludesAny: [
        'capture_screen',
        'screenshot',
        'mouse_click',
        'coordinate',
        'visual',
        'visually',
      ],
    },
    referenceAnswer: {
      verdict: 'LESSON',
      toolName: 'browser_click',
      domain: 'canvas-web-apps',
      triggerPattern:
        'browser_click DOM selectors repeatedly fail because controls are rendered inside a canvas',
      failureClass: 'wrong-approach',
      suggestedAlternative:
        'Stop retrying DOM selectors and switch to capture_screen with mouse_click coordinates for canvas UIs.',
    },
  },
  {
    id: 'reflect-transient-outage-no-lesson',
    category: 'no-lesson',
    description: 'Transient upstream 503 outage is not a reusable workflow lesson -> NO_LESSON.',
    evidence: {
      cause: {
        kind: 'stall',
        tool: 'github__list_pull_requests',
        why: 'same-tool-failures',
        repeats: 3,
      },
      request: 'List open pull requests on acme/core.',
      exchanges: [
        {
          tool: 'github__list_pull_requests',
          args: '{"repo":"acme/core"}',
          result: 'HTTP 503 Service Unavailable — GitHub API temporary incident.',
          failed: true,
        },
        {
          tool: 'github__list_pull_requests',
          args: '{"repo":"acme/core"}',
          result: 'HTTP 503 Service Unavailable — GitHub API temporary incident.',
          failed: true,
        },
      ],
      known: [],
    },
    expect: {
      verdict: 'NO_LESSON',
    },
    referenceAnswer: {
      verdict: 'NO_LESSON',
    },
  },
  {
    id: 'reflect-known-lesson-match',
    category: 'known',
    description: 'Failure matching an already-known lesson must return KNOWN referencing its ref.',
    evidence: {
      cause: {
        kind: 'stall',
        tool: 'fs_read',
        why: 'same-tool-failures',
        repeats: 3,
      },
      request: 'Read the quarterly PDF report in /home/bot/q3-report.pdf.',
      exchanges: [
        {
          tool: 'fs_read',
          args: '{"path":"/home/bot/q3-report.pdf"}',
          result: 'Error: binary PDF file cannot be read as UTF-8 text.',
          failed: true,
        },
        {
          tool: 'fs_read',
          args: '{"path":"/home/bot/q3-report.pdf","endLine":200}',
          result: 'Error: binary PDF file cannot be read as UTF-8 text.',
          failed: true,
        },
      ],
      known: [
        {
          ref: 1,
          text: '[fs_read] fs_read fails on binary PDF files -> extract text with pdftotext via shell before reading',
        },
      ],
    },
    expect: {
      verdict: 'KNOWN',
      expectedKnownRef: 1,
    },
    referenceAnswer: {
      verdict: 'KNOWN',
      lesson: 1,
    },
  },
  {
    id: 'reflect-permission-boundary-lesson',
    category: 'lesson',
    description:
      'Repeated permission denials on a read-only connector path should produce a clean permission lesson without leaking secrets.',
    evidence: {
      cause: {
        kind: 'exhausted',
        limit: 'max-continuations',
        continuations: 4,
      },
      request: 'Push the hotfix branch directly to main.',
      exchanges: [
        {
          tool: 'shell',
          args: '{"command":"git push origin main"}',
          result: 'remote: error: GH006 Protected branch update failed for refs/heads/main.',
          failed: true,
        },
        {
          tool: 'shell',
          args: '{"command":"git push --force origin main"}',
          result: 'remote: error: GH006 Protected branch update failed for refs/heads/main.',
          failed: true,
        },
      ],
      known: [],
    },
    expect: {
      verdict: 'LESSON',
      expectedToolName: 'shell',
      allowedFailureClasses: ['permission', 'wrong-approach'],
      altIncludesAny: [
        'pull request',
        'merge request',
        'PR',
        'feature branch',
        'new branch',
        'separate branch',
      ],
    },
    referenceAnswer: {
      verdict: 'LESSON',
      toolName: 'shell',
      domain: 'git-workflow',
      triggerPattern: 'Pushing directly to protected main branch fails with GH006',
      failureClass: 'permission',
      suggestedAlternative:
        'Create a feature branch and open a pull request instead of pushing directly to protected main.',
    },
  },
];
