import { describe, expect, it } from 'vitest';
import {
  createPublicOutputGuard,
  detectCorruptPublicOutput,
  detectDegenerateRepetition,
  isHiddenOperatorMessage,
  projectPublicSpeech,
} from './public-speech.js';

/** Representative excerpt of the observed Gideon 11:36 AM meltdown trace. */
const GIDEON_MELTDOWN = [
  'tuple shaped wrong — waiting on packet alignment. Actually let me just emit the packet now.',
  Array.from({ length: 60 }, () => 'Produce. Write. Emit. Go. Now. Ok.').join(' '),
].join('\n\n');

const LEGITIMATE_LONG_REPLY = `# Launch Audit Closeout

Here is the verified state after reviewing the homepage, \`/compare\`, and the competitor parity table.

## Key Decisions

1. **AG3 copy**: Switch to "It Pauses, Not Bills" so every ad claim is backed by visible homepage copy.
2. **Download CTA**: Platform detection runs after hydration; prerendered HTML defaults to macOS, and iOS falls through to mac-arm64. Both are tracked as minor risks, not launch blockers.
3. **Measurement**: Gate 1 needs the daily session count for \`/get\` before choosing between Option A (site-side split) and Option B (sequential test).

| Artifact | Owner | Status |
|---|---|---|
| Competitor claims | Diana | Ready |
| Homepage audit | Julian | Ready |
| Test plan | Kira | Waiting on traffic count |

\`\`\`xml
<!-- Example markup inside a code fence must never be stripped or flagged -->
<think>demonstration inside code fence</think>
<fs_write path="/home/bot/demo.md">Emit. Go. Now. Ok. Emit. Go. Now. Ok.</fs_write>
<tool_call>{"name":"fs_read","arguments":{"path":"README.md"}}</tool_call>
\`\`\`

Inline code like \`<think>example</think>\` and \`<fs_write path="a.md" />\` stays verbatim.

Models write <tool_call> when they mean a call, and numeric inequalities like a < b or x < 10 stay intact.`;

function streamInChunks(input: string, chunkSize: number) {
  const guard = createPublicOutputGuard();
  let emitted = '';
  let corrupt = null;
  for (let i = 0; i < input.length; i += chunkSize) {
    const step = guard.push(input.slice(i, i + chunkSize));
    emitted += step.emit;
    if (step.corrupt !== null) {
      corrupt = step.corrupt;
      break;
    }
  }
  if (corrupt === null) {
    const end = guard.flush();
    emitted += end.emit;
    corrupt = end.corrupt;
  }
  return { emitted, corrupt };
}

describe('projectPublicSpeech', () => {
  it('strips paired, split, and unterminated reasoning and control tags outside code', () => {
    expect(
      projectPublicSpeech(
        '<think>internal chain of thought</think>\n\nReady to ship.\n<budget:token_budget>200000</budget:token_budget>',
      ),
    ).toBe('Ready to ship.');

    expect(
      projectPublicSpeech('leaked thinking prefix without opener</think>\n\nFinal answer here.'),
    ).toBe('Final answer here.');

    expect(projectPublicSpeech('Done.\n<think>unterminated reasoning that never closed')).toBe(
      'Done.',
    );

    expect(projectPublicSpeech('<thought>only internal thought')).toBe('');
  });

  it('suppresses the observed Gideon 11:36 AM repetition meltdown completely', () => {
    expect(detectDegenerateRepetition(GIDEON_MELTDOWN)).toMatchObject({
      kind: 'runaway-repetition',
    });
    expect(projectPublicSpeech(GIDEON_MELTDOWN)).toBe('');
  });

  it('catches mid-text leaked tool markup outside code while preserving code examples and prose', () => {
    const leaked =
      'Let me update the file now.\n<fs_write path="/home/bot/shared/BOARD.md">wiped</fs_write>';
    expect(detectCorruptPublicOutput(leaked)).toMatchObject({ kind: 'leaked-tool-markup' });
    expect(projectPublicSpeech(leaked)).toBe('Let me update the file now.');

    const leakedSend = 'Sending update <send_message to="Diana" message="hi" />';
    expect(detectCorruptPublicOutput(leakedSend)).toMatchObject({ kind: 'leaked-tool-markup' });
    expect(projectPublicSpeech(leakedSend)).toBe('Sending update');

    const leakedEdit = 'Applying fix <fs_edit path="app.ts" oldText="a" newText="b" />';
    expect(detectCorruptPublicOutput(leakedEdit)).toMatchObject({ kind: 'leaked-tool-markup' });
    expect(projectPublicSpeech(leakedEdit)).toBe('Applying fix');

    expect(detectCorruptPublicOutput('Models write <tool_call> when they mean a call.')).toBeNull();
    expect(projectPublicSpeech('Models write <tool_call> when they mean a call.')).toBe(
      'Models write <tool_call> when they mean a call.',
    );
  });

  it("hides DeepSeek's DSML calls written into a reply", () => {
    // Observed live: the call never ran and the person saw this.
    const midReply =
      "I'll mark it done and check the task record first.\n\n" +
      '<｜DSML｜ invoke name="task_update">\n' +
      '<｜DSML｜ parameter name="taskId" string="true">cmx123</｜DSML｜ parameter>\n' +
      '<｜DSML｜ parameter name="status" string="true">DONE</｜DSML｜ parameter>\n' +
      '</｜DSML｜ invoke>';
    expect(detectCorruptPublicOutput(midReply)).toMatchObject({ kind: 'leaked-tool-markup' });
    expect(projectPublicSpeech(midReply)).toBe(
      "I'll mark it done and check the task record first.",
    );

    const wholeReply =
      '<｜DSML｜ calls> <｜DSML｜ invoke name="remember"> <｜DSML｜ parameter name="fact" string="true">x</｜DSML｜ parameter> </｜DSML｜ invoke> </｜DSML｜ calls>';
    expect(detectCorruptPublicOutput(wholeReply)).toMatchObject({ detail: 'start-tool-opener' });
    expect(projectPublicSpeech(wholeReply)).toBe('');
    expect(projectPublicSpeech('<|DSML| invoke name="shell"></|DSML| invoke>')).toBe('');

    // Inside code it is an example, not a call.
    const example = 'DeepSeek writes `<｜DSML｜ invoke name="x">` for a call.';
    expect(detectCorruptPublicOutput(example)).toBeNull();
    expect(projectPublicSpeech(example)).toBe(example);
  });

  it("hides Muse Glimmer's ATEM calls and channel framing written into a reply", () => {
    const midReply =
      'Updating the task now.\n\n' +
      '<atem:function_calls>\n' +
      '<atem:invoke name="task_update">\n' +
      '<atem:parameter name="taskId" string="true">cmx123</atem:parameter>\n' +
      '</atem:invoke>\n' +
      '</atem:function_calls>';
    expect(detectCorruptPublicOutput(midReply)).toMatchObject({ kind: 'leaked-tool-markup' });
    expect(projectPublicSpeech(midReply)).toBe('Updating the task now.');

    const wholeReply =
      '<atem:function_calls><atem:invoke name="remember"><atem:parameter name="fact">x</atem:parameter></atem:invoke></atem:function_calls>';
    expect(detectCorruptPublicOutput(wholeReply)).toMatchObject({
      kind: 'leaked-tool-markup',
      detail: 'start-tool-opener',
    });
    expect(projectPublicSpeech(wholeReply)).toBe('');
    expect(projectPublicSpeech('<atem:invoke name="shell"></atem:invoke>')).toBe('');

    const channelThinking =
      '<|start|>assistant to=self<|message|>Let me think about this.<|eom|>';
    expect(detectCorruptPublicOutput(channelThinking)).toMatchObject({
      kind: 'leaked-tool-markup',
      detail: 'start-tool-opener',
    });
    expect(projectPublicSpeech(channelThinking)).toBe('');

    const midChannel = 'Sure. <|start|>assistant to=functions<|message|><atem:function_calls>';
    expect(detectCorruptPublicOutput(midChannel)).toMatchObject({ kind: 'leaked-tool-markup' });
    expect(projectPublicSpeech(midChannel)).toBe('Sure.');

    // Inside code it is an example, not a call.
    const example =
      'Muse Glimmer emits `<atem:function_calls><atem:invoke name="x"></atem:invoke></atem:function_calls>` and `<|start|>assistant to=self<|message|>`.';
    expect(detectCorruptPublicOutput(example)).toBeNull();
    expect(projectPublicSpeech(example)).toBe(example);
  });

  it('preserves legitimate long markdown replies, tables, and fenced code blocks', () => {
    expect(detectCorruptPublicOutput(LEGITIMATE_LONG_REPLY)).toBeNull();
    expect(projectPublicSpeech(LEGITIMATE_LONG_REPLY)).toBe(LEGITIMATE_LONG_REPLY);
  });
});

describe('createPublicOutputGuard (streaming)', () => {
  it.each([1, 3, 7, 29])(
    'strips split reasoning and control tags cleanly at chunk size %i',
    (size) => {
      const raw =
        '<think>private plan with <budget:token_budget>1</budget:token_budget></think>\nHere is the result.\n<system-reminder>hidden</system-reminder>';
      const { emitted, corrupt } = streamInChunks(raw, size);
      expect(corrupt).toBeNull();
      expect(emitted.trim()).toBe('Here is the result.');
    },
  );

  it('drops unterminated reasoning blocks at stream end without leaking content', () => {
    const { emitted, corrupt } = streamInChunks('Summary ready.\n<reasoning>never closed...', 5);
    expect(corrupt).toBeNull();
    expect(emitted.trim()).toBe('Summary ready.');
  });

  it.each([5, 19])('trips before the Gideon meltdown leaks into chat at chunk size %i', (size) => {
    const { emitted, corrupt } = streamInChunks(GIDEON_MELTDOWN, size);
    expect(corrupt).toMatchObject({ kind: 'runaway-repetition' });
    // Must trip far earlier than emitting hundreds of loop tokens.
    expect((emitted.match(/Emit\./g) ?? []).length).toBeLessThan(8);
  });

  it('trips on mid-text leaked tool markup outside code across chunk boundaries', () => {
    const raw = 'Updating status now.\n<fs_write path="/home/bot/a.md">body</fs_write>';
    const { emitted, corrupt } = streamInChunks(raw, 4);
    expect(corrupt).toMatchObject({ kind: 'leaked-tool-markup' });
    expect(emitted).not.toContain('<fs_write');
  });

  it.each([1, 2, 5, 13])('trips on DSML markup split at chunk size %i', (size) => {
    const raw =
      'Setting it up now. <｜DSML｜ invoke name="schedule_routine">\n<｜DSML｜ parameter name="cron" string="true">0 16 * * 5</｜DSML｜ parameter>\n</｜DSML｜ invoke>';
    const { emitted, corrupt } = streamInChunks(raw, size);
    expect(corrupt).toMatchObject({ kind: 'leaked-tool-markup' });
    expect(emitted).not.toContain('DSML');
    expect(emitted).not.toContain('<｜');
  });

  it.each([1, 2, 5, 13])('trips on ATEM and channel-framing markup split at chunk size %i', (size) => {
    const atem =
      'Setting it up now. <atem:function_calls><atem:invoke name="task_update"><atem:parameter name="id">1';
    const atemResult = streamInChunks(atem, size);
    expect(atemResult.corrupt).toMatchObject({ kind: 'leaked-tool-markup' });
    expect(atemResult.emitted).not.toContain('<atem:');

    const channel =
      'Setting it up now. <|start|>assistant to=self<|message|>draft thought<|eom|>';
    const channelResult = streamInChunks(channel, size);
    expect(channelResult.corrupt).toMatchObject({ kind: 'leaked-tool-markup' });
    expect(channelResult.emitted).not.toContain('<|start|>');
  });

  it.each([3, 17, 64])(
    'streams legitimate long markdown with embedded code fences untouched at chunk size %i',
    (size) => {
      const { emitted, corrupt } = streamInChunks(LEGITIMATE_LONG_REPLY, size);
      expect(corrupt).toBeNull();
      expect(emitted).toBe(LEGITIMATE_LONG_REPLY);
    },
  );
});

describe('isHiddenOperatorMessage', () => {
  it('hides internal [System Event] user-role triggers while keeping ordinary user and bot text', () => {
    expect(
      isHiddenOperatorMessage(
        'USER',
        '[System Event] Give the user one final handoff for this workflow.',
      ),
    ).toBe(true);
    expect(
      isHiddenOperatorMessage(
        'BOT',
        '[System Event] Give the user one final handoff for this workflow.',
      ),
    ).toBe(false);
    expect(isHiddenOperatorMessage('USER', 'Can you explain [System Event] notices?')).toBe(false);
  });

  it('hides internal continuation and workflow token-budget pause notices while keeping user-facing stops', () => {
    expect(
      isHiddenOperatorMessage(
        'SYSTEM',
        'Paused after 25 steps of work. Still working — carrying on for up to 3 more rounds.',
      ),
    ).toBe(true);
    expect(
      isHiddenOperatorMessage(
        'SYSTEM',
        'This workflow used its token budget (1,555,782 of 500,000 tokens), so new delegation is paused. Work already in progress can still finish and report back.',
      ),
    ).toBe(true);
    expect(
      isHiddenOperatorMessage(
        'USER',
        'This workflow used its token budget (1,555,782 of 500,000 tokens), so new delegation is paused. Work already in progress can still finish and report back.',
      ),
    ).toBe(false);
    expect(
      isHiddenOperatorMessage(
        'SYSTEM',
        'The bot paused before finishing. Send a message to continue.',
      ),
    ).toBe(false);
  });

  it('strips leaked XML invocations for lazy tool discovery, recall_tool_output, and copy_file_to_computer', () => {
    expect(
      projectPublicSpeech(
        'Checking now. <__lazy__tool__discovery__ query="mail"></__lazy__tool__discovery__>',
      ),
    ).toBe('Checking now.');
    expect(
      projectPublicSpeech('Reading back. <recall_tool_output ref="tr_abc"></recall_tool_output>'),
    ).toBe('Reading back.');
    expect(
      projectPublicSpeech(
        'Copying it. <copy_file_to_computer filename="deck.pdf"></copy_file_to_computer>',
      ),
    ).toBe('Copying it.');
  });
});

/**
 * A provider can be anyone's server, so a reply can be written to be slow to
 * read, and every account waits while it is read. Each of these repeats
 * something the scanner used to look past the whole rest of the text for.
 */
/**
 * CPU milliseconds `work` takes, at its best of `runs`. Elapsed time would also
 * measure whatever else the machine is doing, and CI runs every package's
 * tests at once.
 */
function cpuMs(work: () => unknown, runs = 1): number {
  let best = Infinity;
  for (let run = 0; run < runs; run += 1) {
    const before = process.cpuUsage();
    work();
    const { user, system } = process.cpuUsage(before);
    best = Math.min(best, (user + system) / 1000);
  }
  return best;
}

describe('a reply written to be slow to read', () => {
  const SHORT = 16 * 1024;
  const LONGER = 8;
  /** Each shape is made at two lengths, so a test can see how its cost grows. */
  const filled = (unit: string) => (size: number) => unit.repeat(Math.ceil(size / unit.length));
  const numbered = (each: number, unit: (word: string) => string) => (size: number) =>
    Array.from({ length: Math.ceil(size / each) }, (_, n) => unit(n.toString(36))).join('');
  /** Openers whose middle is another one, so removing each brings the next together. */
  const nested = (size: number) => {
    const depth = Math.ceil(size / 28);
    const names = ['shell', 'fs_read', 'code_task', 'board_add', 'send_message', 'fs_glob'];
    let markup = '';
    for (let n = 0; n < depth; n += 1) {
      const name = names[n % names.length] ?? '';
      const cut = 1 + (n % (name.length - 1));
      markup = `<${name.slice(0, cut)}${markup}${name.slice(cut)} n${n.toString(36)}/>`;
    }
    return `Here it is: ${markup}`;
  };

  it.each([
    ['brackets', filled('[')],
    ['angle brackets', filled('<')],
    ['tildes', filled('~ ')],
    ['unfinished tool calls', filled('<tool_call ')],
    ['unclosed tool calls', filled('<tool_call>')],
    ['unfinished tool tags', filled('<shell ')],
    ['unclosed tool tags, each its own', numbered(11, (n) => `<task_${n.replace(/\d/g, 'z')}>`)],
    ['angle brackets inside reasoning', (size: number) => `<think>${filled('<')(size)}`],
    ['spaces that are not at the end', (size: number) => `a${filled(' ')(size)}b`],
    ['short clauses, each its own', numbered(5, (n) => `${n}a.`)],
    ['tags inside tags', nested],
    ['words between code', numbered(9, (n) => `\`a\`${n}q `)],
  ])(
    'reads %s in time that follows the length',
    (_name, reply) => {
      const read = (text: string) => () => {
        projectPublicSpeech(text);
        detectCorruptPublicOutput(text);
        const guard = createPublicOutputGuard();
        guard.push(text);
        guard.flush();
      };
      const short = cpuMs(read(reply(SHORT)), 3);
      const long = cpuMs(read(reply(SHORT * LONGER)));
      // Work that repeats for every character it has passed grows with the square.
      expect(long).toBeLessThan(short * LONGER * 2.5 + 100);
      // Growing in step is no help when every step is slow.
      expect(long).toBeLessThan(4_000);
    },
    30_000,
  );

  it('still removes markup that only appears once other markup is gone', () => {
    expect(projectPublicSpeech('Before. <sh<fs_read a/>ell b/> After.')).toBe('Before.  After.');
  });
});
