import { describe, expect, it, vi } from 'vitest';
import { ATTACHMENT_MAX_BYTES } from '@crewaid/shared';
import type { ToolSandboxSession } from '@crewaid/sandbox-core';
import type { AgentAttachmentService } from '../src/agent/agent-attachment.service.js';
import {
  createTurnFileTracker,
  seedTurnFileTrackerFromTrigger,
} from '../src/agent/turn-file-tracker.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import {
  captureCandidates,
  WorkspaceFileCaptureService,
} from '../src/work/workspace-file-capture.service.js';

const START = 2_000_000;
const SHARED = '/home/bot/shared';
const FIRST = `${SHARED}/storyboards.md`;
const cited = (path: string) => ({ path, mode: 'cited' as const });
const written = (path: string) => ({ path, mode: 'written' as const });
const replied = (path: string) => ({ path, mode: 'replied' as const });

function setup({ filed = false, mtime = START, missing = false } = {}) {
  const run = vi.fn(async ({ command }: { command: string }) => {
    const path = /realpath -e -- '([^']+)'/.exec(command)?.[1];
    if (path === undefined)
      return { exitCode: Number(command.includes('/repo')), stdout: '', stderr: '' };
    if (missing) return { exitCode: 1, stdout: '', stderr: '' };
    const canonical = path.endsWith('sibling.md')
      ? '/home/bot/agents/other/private.md'
      : path.endsWith('hidden.md')
        ? `${SHARED}/.private.md`
        : path;
    const size = path.endsWith('large.md') ? ATTACHMENT_MAX_BYTES + 1 : 4;
    return { exitCode: 0, stdout: `${size} ${mtime}\n${canonical}\n`, stderr: '' };
  });
  const readBinaryFile = vi.fn(async () => Buffer.from('test'));
  const session = vi.fn(async () => ({ run, readBinaryFile }) as unknown as ToolSandboxSession);
  const active = vi.fn(async () => (filed ? { id: 'previous' } : null));
  const storeFromBot = vi.fn(
    async (input: Parameters<AgentAttachmentService['storeFromBot']>[0]) => ({
      filename: input.filename,
      deliverableId: 'created',
    }),
  );
  const service = new WorkspaceFileCaptureService(
    {
      deliverable: { findFirst: active },
      task: { findFirst: async () => ({ id: 'task', goalId: null, projectId: null }) },
      message: { findFirst: async () => null },
    } as unknown as PrismaService,
    { storeFromBot } as unknown as AgentAttachmentService,
  );
  const request = {
    userId: 'user',
    botId: 'mine',
    session,
    messageId: async () => 'coordinator_tool_result',
    toolCallId: 'outer_call',
    tracker: createTurnFileTracker((START + 2) * 1000),
    filing: { triggerMessageId: 'trigger', taskId: 'task', publisherBotId: 'mine' },
    computerWasRequested: () => true,
  };
  return { service, request, active, run, readBinaryFile, storeFromBot };
}

describe('workspace file capture', () => {
  it('claims a cited file once and tracks its resolved path', async () => {
    const { service, request, storeFromBot } = setup();
    const candidates = [cited(FIRST), cited(FIRST)];
    expect(await service.captureImplicit({ ...request, candidates })).toEqual([
      { path: FIRST, filename: 'storyboards.md', deliverableId: 'created' },
    ]);
    expect(await service.captureImplicit({ ...request, candidates })).toEqual([]);
    expect(request.tracker.attachedPaths).toEqual(new Set([FIRST]));
    expect(storeFromBot).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        messageId: 'coordinator_tool_result',
        toolCallId: 'outer_call',
        filing: { ...request.filing, sourcePath: FIRST },
      }),
    );
  });

  it('skips scratch paths, sibling workspaces, canonical symlink escapes and oversize files before reading', async () => {
    const { service, request, readBinaryFile } = setup();
    const paths = [
      'BOARD.md',
      '.env',
      '.git/config.json',
      'node_modules/readme.md',
      'package.json',
      'tsconfig.json',
      'app.log',
      'script.py',
      'large.md',
      'sibling.md',
      'hidden.md',
    ];
    const candidates = [
      ...paths.map((path) => cited(`${SHARED}/${path}`)),
      cited('/home/bot/agents/other/draft.md'),
      cited('/etc/passwd'),
      cited(FIRST),
    ];
    const result = await service.captureImplicit({ ...request, candidates });
    expect(result.map((item) => item.path)).toEqual([FIRST]);
    expect(readBinaryFile).toHaveBeenCalledExactlyOnceWith({
      path: FIRST,
      maxBytes: ATTACHMENT_MAX_BYTES,
    });
  });

  it('never files a working file, even when the bot names it', async () => {
    const { service, request, storeFromBot } = setup();
    const candidates = [
      written(`${SHARED}/applications_log.csv`),
      written(`${SHARED}/activity-log.md`),
      written(`${SHARED}/job-tracker.csv`),
      cited(`${SHARED}/dedupe_cache.md`),
      cited(`${SHARED}/seen-jobs.csv`),
      written(`${SHARED}/tmp_export.csv`),
      // Whole words only: these are deliverables that merely contain the letters.
      written(`${SHARED}/catalog.md`),
      written(`${SHARED}/template.md`),
    ];
    const result = await service.captureImplicit({ ...request, candidates });
    expect(result.map((item) => item.path)).toEqual([
      `${SHARED}/catalog.md`,
      `${SHARED}/template.md`,
    ]);
    expect(storeFromBot).toHaveBeenCalledTimes(2);
  });

  it('only allows cited JSON and files in repositories', async () => {
    const { service, request, run } = setup();
    const candidates = [
      'repo/notes.md',
      'metrics.json',
      'archive.zip',
      'draft.md',
      'report.pdf',
      'data.csv',
      'plot.png',
    ].map((path) => written(`${SHARED}/${path}`));
    expect(
      (await service.captureImplicit({ ...request, candidates })).map((item) => item.path),
    ).toEqual(
      ['draft.md', 'report.pdf', 'data.csv', 'plot.png'].map((path) => `${SHARED}/${path}`),
    );
    expect(run.mock.calls.filter(([{ command }]) => command.startsWith('d='))).toHaveLength(2);
    expect(
      await service.captureImplicit({
        ...request,
        candidates: [cited(`${SHARED}/metrics.json`), cited(`${SHARED}/repo/notes.md`)],
      }),
    ).toHaveLength(2);
  });

  it('looks up existing scoped snapshots before waking and captures updated revisions', async () => {
    const stale = setup({ filed: true, mtime: START - 1 });
    const candidates = [cited(FIRST)];
    expect(
      await stale.service.captureImplicit({
        ...stale.request,
        candidates,
        computerWasRequested: () => false,
        allowWakeIfUnfiled: true,
      }),
    ).toEqual([]);
    expect(stale.request.session).not.toHaveBeenCalled();
    expect(stale.active).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: 'user',
          taskId: 'task',
          sourcePath: FIRST,
          supersededById: null,
        }),
      }),
    );
    expect(await stale.service.captureImplicit({ ...stale.request, candidates })).toEqual([]);
    const updated = setup({ filed: true });
    expect(await updated.service.captureImplicit({ ...updated.request, candidates })).toHaveLength(
      1,
    );

    const unfiled = setup();
    expect(
      await unfiled.service.captureImplicit({
        ...unfiled.request,
        candidates,
        computerWasRequested: () => false,
        allowWakeIfUnfiled: true,
      }),
    ).toHaveLength(1);
    expect(unfiled.request.session).toHaveBeenCalledTimes(1);
  });

  it('does not publish a file a reply cites unless the request changed it', async () => {
    // The stale-deck case: a reply that named an older file on disk published
    // it as if it were new work.
    const old = setup({ mtime: START - 1 });
    expect(
      await old.service.captureImplicit({ ...old.request, candidates: [replied(FIRST)] }),
    ).toEqual([]);
    expect(old.storeFromBot).not.toHaveBeenCalled();
    const fresh = setup();
    expect(
      await fresh.service.captureImplicit({ ...fresh.request, candidates: [replied(FIRST)] }),
    ).toEqual([{ path: FIRST, filename: 'storyboards.md', deliverableId: 'created' }]);
  });

  it('never publishes a copy of a conversation file a reply cites, and never wakes the computer for it', async () => {
    const { service, request, storeFromBot } = setup();
    const copy = '/home/bot/agents/mine/uploads/deck.pdf';
    expect(await service.captureImplicit({ ...request, candidates: [replied(copy)] })).toEqual([]);
    expect(request.session).not.toHaveBeenCalled();
    expect(storeFromBot).not.toHaveBeenCalled();
  });

  it('still lets a task note hand over a file made in an earlier turn', async () => {
    const old = setup({ mtime: START - 1 });
    expect(
      await old.service.captureImplicit({ ...old.request, candidates: [cited(FIRST)] }),
    ).toHaveLength(1);
  });

  it('keeps capturing after one candidate fails, reporting the failure', async () => {
    const { service, request, readBinaryFile } = setup();
    const second = `${SHARED}/press-list.md`;
    readBinaryFile.mockRejectedValueOnce(new Error('file exceeds maxBytes limit'));
    expect(
      await service.captureImplicit({ ...request, candidates: [cited(FIRST), cited(second)] }),
    ).toEqual([
      { path: FIRST, error: 'file exceeds maxBytes limit' },
      { path: second, filename: 'press-list.md', deliverableId: 'created' },
    ]);
    expect(request.tracker.pendingPaths.size).toBe(0);
    expect(request.tracker.attachedPaths).toEqual(new Set([second]));
  });

  it('limits implicit capture across calls and reports explicit failures up to the tool limit', async () => {
    const { service, request } = setup();
    const paths = Array.from({ length: 12 }, (_, index) => `${SHARED}/draft-${index}.md`);
    const before = await service.captureImplicit({
      ...request,
      candidates: paths.slice(0, 4).map(cited),
    });
    const after = await service.captureImplicit({
      ...request,
      candidates: paths.slice(4).map(cited),
    });
    expect([...before, ...after].map((item) => item.path)).toEqual(paths.slice(0, 8));
    const missing = setup({ missing: true });
    const explicit = await missing.service.captureExplicit({ ...missing.request, paths });
    expect(explicit).toHaveLength(10);
    expect(explicit[0]).toEqual({ path: paths[0], error: 'no accessible regular file' });
  });
});

it('seeds the registered paths and task status from results in previous runs', async () => {
  const calls = [
    { name: 'fs_write', arguments: JSON.stringify({ path: FIRST, content: 'text' }) },
    { name: 'shell', arguments: '{"command":"true"}' },
    { name: 'attach_file', arguments: JSON.stringify({ path: FIRST }) },
    { name: 'task_update', arguments: '{"taskId":"task","status":"IN_REVIEW"}' },
  ].map((func, index) => ({ id: `call_${index}`, type: 'function', function: func }));
  const messages = [
    { sequence: 1, parts: { role: 'assistant', content: null, toolCalls: calls }, attachments: [] },
    ...[
      `wrote 4 bytes to ${FIRST}`,
      'Exit code: 0',
      'attached storyboards.md',
      'Updated task.',
    ].map((content, index) => ({
      sequence: index + 2,
      parts: { role: 'tool', content, toolCallId: `call_${index}` },
      attachments: index === 2 ? [{ deliverable: { sourcePath: FIRST } }] : [],
    })),
  ];
  const findMany = vi.fn(async () => [
    { startedAt: new Date(START * 1000), messages },
    { startedAt: new Date((START + 20) * 1000), messages: [] },
  ]);
  const prisma = { agentTurn: { findMany } } as unknown as PrismaService;
  const tracker = await seedTurnFileTrackerFromTrigger(prisma, {
    userId: 'user',
    botId: 'mine',
    threadId: 'thread',
    triggerMessageId: 'trigger',
  });
  expect(tracker.startedAtSec).toBe(START - 2);
  expect(tracker.hadPriorComputerWork).toBe(true);
  expect(tracker.usedShell).toBe(true);
  expect(tracker.writtenPaths).toEqual(new Set([FIRST]));
  expect(tracker.attachedPaths).toEqual(new Set([FIRST]));
  expect(tracker.touchedTaskIds).toEqual(new Set(['task']));
  expect(findMany.mock.calls).toHaveLength(1);
});

it('counts group-folder files a task_update named as explicit when seeding', async () => {
  const named = '/home/bot/groups/grp1/drafts/../brief.md';
  const brief = '/home/bot/groups/grp1/brief.md';
  const update = {
    id: 'call_0',
    type: 'function',
    function: {
      name: 'task_update',
      arguments: JSON.stringify({ taskId: 'task', files: [named] }),
    },
  };
  const messages = [
    {
      sequence: 1,
      parts: { role: 'assistant', content: null, toolCalls: [update] },
      attachments: [],
    },
    {
      sequence: 2,
      parts: {
        role: 'tool',
        content: 'Nothing to change.\nAttached brief.md',
        toolCallId: 'call_0',
      },
      attachments: [{ deliverable: { sourcePath: brief } }],
    },
  ];
  const prisma = {
    agentTurn: { findMany: async () => [{ startedAt: new Date(START * 1000), messages }] },
  } as unknown as PrismaService;
  const tracker = await seedTurnFileTrackerFromTrigger(prisma, {
    userId: 'user',
    botId: 'mine',
    groupId: 'grp1',
    threadId: 'thread',
    triggerMessageId: 'trigger',
  });
  expect(tracker.attachedPaths).toEqual(new Set([brief]));
  expect(tracker.implicitCount).toBe(0);
});

describe('captureCandidates', () => {
  it('keeps unmentioned private workspace files private even when tasks finish or delegation completes', () => {
    const tracker = createTurnFileTracker(START * 1000);
    tracker.recordWritten('/home/bot/agents/mine/applications_2026-12-10.csv');
    tracker.recordWritten('/home/bot/agents/mine/screened_summary_2026-12-10.csv');
    tracker.recordTouchedTask('task_1');

    expect(captureCandidates('Applied to 5 roles directly in your browser.', tracker)).toEqual([]);
  });

  it('never files unnamed shared or group files, which are how bots hand work to each other', () => {
    const sharedFile = `${SHARED}/launch-brief.md`;
    const groupFile = '/home/bot/groups/grp_1/notes.md';
    const tracker = createTurnFileTracker(START * 1000);
    tracker.recordWritten(sharedFile);
    tracker.recordWritten(groupFile);
    tracker.recordTouchedTask('task_1');
    tracker.markShellUsed();

    expect(
      captureCandidates('Task moved to review. Notes are in the shared folder.', tracker),
    ).toEqual([]);
    expect(captureCandidates('The launch brief is ready: launch-brief.md.', tracker)).toEqual([
      written(sharedFile),
    ]);
  });

  it('captures written files on exact filename mention without matching partial names or compound extensions', () => {
    const report = '/home/bot/agents/mine/report.md';
    const summary = '/home/bot/agents/mine/summary.csv';
    const tracker = createTurnFileTracker(START * 1000);
    tracker.recordWritten(report);
    tracker.recordWritten(summary);

    expect(
      captureCandidates('Checked screened_summary.csv and report.md.bak internally.', tracker),
    ).toEqual([]);

    expect(captureCandidates('Updated report.md: ready to read.', tracker)).toEqual([
      written(report),
    ]);
  });

  it('puts paths the text cites ahead of named writes', () => {
    const tracker = createTurnFileTracker(START * 1000);
    tracker.recordWritten('/home/bot/agents/mine/report.md');

    expect(captureCandidates('Open /home/bot/shared/brief.md, then report.md.', tracker)).toEqual([
      replied('/home/bot/shared/brief.md'),
      written('/home/bot/agents/mine/report.md'),
    ]);
  });

  it('still publishes a file written this turn when cited by full path despite sandbox clock lag', async () => {
    // Sandbox clock lags 10 seconds behind the orchestrator/DB start timestamp.
    const report = '/home/bot/agents/mine/report.md';
    const { service, request, storeFromBot } = setup({ mtime: START - 10 });
    request.tracker.recordWritten(report);
    const candidates = captureCandidates(`Saved the report at ${report}.`, request.tracker);

    expect(await service.captureImplicit({ ...request, candidates })).toEqual([
      { path: report, filename: 'report.md', deliverableId: 'created' },
    ]);
    expect(storeFromBot).toHaveBeenCalledTimes(1);
  });
});
