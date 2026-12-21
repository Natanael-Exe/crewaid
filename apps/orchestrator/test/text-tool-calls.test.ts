/**
 * DeepSeek's DSML calls written into reply text, read back into tool calls.
 *
 * The markup is the form observed live: full-width bars, a space before the
 * tag name, `string="true"` on text parameters and JSON on the others.
 */
import { describe, expect, it } from 'vitest';
import { EventType, type AdapterYieldChunk } from '@tanstack/ai';
import {
  parseTextToolCalls,
  recoverTextToolCalls,
  withTextToolCalls,
} from '../src/models/tanstack/text-tool-calls.js';

const TASK_UPDATE =
  '<｜DSML｜ invoke name="task_update">\n' +
  '<｜DSML｜ parameter name="taskId" string="true">cmx123</｜DSML｜ parameter>\n' +
  '<｜DSML｜ parameter name="status" string="true">DONE</｜DSML｜ parameter>\n' +
  '</｜DSML｜ invoke>';

const ROUTINE =
  '<｜DSML｜ calls>\n' +
  '<｜DSML｜ invoke name="schedule_routine">\n' +
  '<｜DSML｜ parameter name="cron" string="true">0 16 * * 5</｜DSML｜ parameter>\n' +
  '<｜DSML｜ parameter name="steps" string="false">[{"say":"weekly report"}]</｜DSML｜ parameter>\n' +
  '<｜DSML｜ parameter name="paused" string="false">false</｜DSML｜ parameter>\n' +
  '</｜DSML｜ invoke>\n' +
  '<｜DSML｜ invoke name="remember">\n' +
  '<｜DSML｜ parameter name="fact" string="true">Reports go out on Fridays.</｜DSML｜ parameter>\n' +
  '</｜DSML｜ invoke>\n' +
  '</｜DSML｜ calls>';

describe('parseTextToolCalls', () => {
  it('reads each call, text parameters as text and the others as JSON', () => {
    expect(parseTextToolCalls(ROUTINE)).toEqual([
      {
        name: 'schedule_routine',
        input: { cron: '0 16 * * 5', steps: [{ say: 'weekly report' }], paused: false },
      },
      { name: 'remember', input: { fact: 'Reports go out on Fridays.' } },
    ]);
  });

  it('reads the tag typed with ASCII bars', () => {
    expect(
      parseTextToolCalls(
        '<|DSML| invoke name="shell"><|DSML| parameter name="cmd" string="true">ls</|DSML| parameter></|DSML| invoke>',
      ),
    ).toEqual([{ name: 'shell', input: { cmd: 'ls' } }]);
  });

  it('keeps a value that is not JSON as written', () => {
    expect(
      parseTextToolCalls(
        '<｜DSML｜ invoke name="note"><｜DSML｜ parameter name="body">not {json</｜DSML｜ parameter></｜DSML｜ invoke>',
      ),
    ).toEqual([{ name: 'note', input: { body: 'not {json' } }]);
  });

  it('keeps a parameter named __proto__ a plain argument', () => {
    const [call] = parseTextToolCalls(
      '<｜DSML｜ invoke name="x"><｜DSML｜ parameter name="__proto__" string="false">{"polluted":true}</｜DSML｜ parameter></｜DSML｜ invoke>',
    );
    expect(Object.getPrototypeOf(call?.input)).toBe(Object.prototype);
    expect(Object.keys(call?.input ?? {})).toEqual(['__proto__']);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('keeps a value that holds markup of its own, and drops a stray opener', () => {
    const inner = 'see <｜DSML｜ parameter name="x"> for how';
    expect(
      parseTextToolCalls(
        `<｜DSML｜ invoke name="note"><｜DSML｜ parameter name="body" string="true">${inner}</｜DSML｜ parameter>` +
          '<｜DSML｜ parameter name="cut"></｜DSML｜ invoke>',
      ),
    ).toEqual([{ name: 'note', input: { body: inner } }]);
  });

  it.each([
    ['calls that never close', '<|DSML|invoke name="a">'],
    ['names that never close', '<|DSML|invoke name="'],
    ['closed calls and an open one', '<|DSML|invoke name="a"></|DSML|invoke>'],
    ['parameters that never close', '<|DSML|parameter name="a">'],
    ['attributes that run on', '<|DSML|parameter name="a" b="c'],
  ])(
    'reads %s in time that follows the length',
    (_name, unit) => {
      // CPU time, because elapsed time also measures whatever else the machine is doing.
      const cost = (length: number) => {
        const markup = `<|DSML|invoke name="a">${unit.repeat(Math.ceil(length / unit.length))}`;
        const before = process.cpuUsage();
        parseTextToolCalls(markup);
        parseTextToolCalls(`${markup}</|DSML|invoke>`);
        const { user, system } = process.cpuUsage(before);
        return (user + system) / 1000;
      };
      const short = Math.min(cost(50_000), cost(50_000), cost(50_000));
      // Eight times the length: rescanning the rest for every opener costs 64 times.
      expect(cost(400_000)).toBeLessThan(short * 20 + 100);
    },
    30_000,
  );

  it('reads nothing when any call is cut off, so none of it runs', () => {
    expect(
      parseTextToolCalls(TASK_UPDATE + '\n<｜DSML｜ invoke name="remember">\n<｜DSML｜ par'),
    ).toEqual([]);
    expect(parseTextToolCalls(TASK_UPDATE.slice(0, -10))).toEqual([]);
  });

  it('reads nothing when a name is not a tool name', () => {
    expect(parseTextToolCalls('<｜DSML｜ invoke name="rm -rf"></｜DSML｜ invoke>')).toEqual([]);
    expect(parseTextToolCalls('<｜DSML｜ invoke name=""></｜DSML｜ invoke>')).toEqual([]);
  });

  it('reads nothing from a mention with no call in it', () => {
    expect(parseTextToolCalls('<｜DSML｜ is how DeepSeek marks a call.')).toEqual([]);
  });
});

/** One model step as the OpenRouter adapter streams it, the text cut every `size` characters. */
function step(
  text: string,
  size: number,
  { finishReason = 'stop' as const, start = true } = {},
): AdapterYieldChunk[] {
  const chunks: AdapterYieldChunk[] = [
    { type: EventType.RUN_STARTED, runId: 'r', threadId: 't', timestamp: 0 },
  ];
  if (start) {
    chunks.push({
      type: EventType.TEXT_MESSAGE_START,
      messageId: 'm',
      role: 'assistant',
      timestamp: 0,
    });
  }
  let content = '';
  for (let at = 0; at < text.length; at += size) {
    const delta = text.slice(at, at + size);
    content += delta;
    chunks.push({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: 'm',
      model: 'deepseek/deepseek-v4.1-flash-1214',
      timestamp: 0,
      delta,
      content,
    });
  }
  if (start) chunks.push({ type: EventType.TEXT_MESSAGE_END, messageId: 'm', timestamp: 0 });
  chunks.push({
    type: EventType.RUN_FINISHED,
    runId: 'r',
    threadId: 't',
    timestamp: 0,
    finishReason,
  });
  return chunks;
}

async function recover(chunks: AdapterYieldChunk[]) {
  const recovered: string[][] = [];
  let unreadable = 0;
  const out: AdapterYieldChunk[] = [];
  async function* source() {
    yield* chunks;
  }
  for await (const chunk of recoverTextToolCalls(source(), {
    recovered: (names) => recovered.push([...names]),
    unreadable: () => (unreadable += 1),
  })) {
    out.push(chunk);
  }
  return { out, recovered, unreadable };
}

const shown = (out: AdapterYieldChunk[]) =>
  out.flatMap((c) => (c.type === EventType.TEXT_MESSAGE_CONTENT ? [c.delta] : [])).join('');
const types = (out: AdapterYieldChunk[]) => out.map((c) => c.type);
const finishOf = (out: AdapterYieldChunk[]) =>
  out.find((c) => c.type === EventType.RUN_FINISHED)?.finishReason;

describe('recoverTextToolCalls', () => {
  it.each([1, 2, 3, 7, 50, 10_000])(
    'runs the calls in a reply that is only markup, cut every %i characters',
    async (size) => {
      const { out, recovered, unreadable } = await recover(step(ROUTINE, size));

      expect(unreadable).toBe(0);
      expect(recovered).toEqual([['schedule_routine', 'remember']]);
      expect(shown(out)).toBe('');
      // A reply that is only a call has no text message, as a native call has none.
      expect(types(out)).toEqual([
        EventType.RUN_STARTED,
        EventType.TOOL_CALL_START,
        EventType.TOOL_CALL_ARGS,
        EventType.TOOL_CALL_END,
        EventType.TOOL_CALL_START,
        EventType.TOOL_CALL_ARGS,
        EventType.TOOL_CALL_END,
        EventType.RUN_FINISHED,
      ]);
      expect(finishOf(out)).toBe('tool_calls');
      const ends = out.filter((c) => c.type === EventType.TOOL_CALL_END);
      expect(ends.map((c) => [c.toolCallName, c.input])).toEqual([
        [
          'schedule_routine',
          { cron: '0 16 * * 5', steps: [{ say: 'weekly report' }], paused: false },
        ],
        ['remember', { fact: 'Reports go out on Fridays.' }],
      ]);
      const args = out.flatMap((c) => (c.type === EventType.TOOL_CALL_ARGS ? [c.delta] : []));
      expect(args.map((a) => JSON.parse(a) as unknown)).toEqual(ends.map((c) => c.input));
      const ids = out.flatMap((c) => (c.type === EventType.TOOL_CALL_START ? [c.toolCallId] : []));
      expect(new Set(ids).size).toBe(2);
    },
  );

  it.each([1, 2, 4, 9, 10_000])(
    'streams the words before the markup and runs the call after them, cut every %i characters',
    async (size) => {
      const words = "I'll mark it done and check the task record first.\n\n";
      const { out, recovered } = await recover(step(words + TASK_UPDATE, size));

      expect(shown(out)).toBe(words);
      expect(recovered).toEqual([['task_update']]);
      // The calls come before the text message ends, as the adapter sends native ones.
      expect(types(out).slice(-5)).toEqual([
        EventType.TOOL_CALL_START,
        EventType.TOOL_CALL_ARGS,
        EventType.TOOL_CALL_END,
        EventType.TEXT_MESSAGE_END,
        EventType.RUN_FINISHED,
      ]);
      const last = out.filter((c) => c.type === EventType.TEXT_MESSAGE_CONTENT).at(-1);
      expect(last?.content).toBe(words);
      const start = out.find((c) => c.type === EventType.TOOL_CALL_START);
      expect(start?.parentMessageId).toBe('m');
    },
  );

  it.each([1, 3, 10_000])(
    'passes markup it cannot read through as text, cut every %i characters',
    async (size) => {
      const cut = 'Scheduling it. ' + TASK_UPDATE.slice(0, -12);
      const { out, recovered, unreadable } = await recover(step(cut, size));

      expect(recovered).toEqual([]);
      expect(unreadable).toBe(1);
      // The reply guard sees the markup and withdraws the reply.
      expect(shown(out)).toBe(cut);
      expect(finishOf(out)).toBe('stop');
      expect(types(out)).not.toContain(EventType.TOOL_CALL_START);
    },
  );

  it('leaves a reply with no markup as it was', async () => {
    const chunks = step('Plain answer, with a < sign and <b>bold</b> < <｜ too.', 3);
    const { out, recovered, unreadable } = await recover(chunks);

    expect(recovered).toEqual([]);
    expect(unreadable).toBe(0);
    expect(shown(out)).toBe('Plain answer, with a < sign and <b>bold</b> < <｜ too.');
    expect(types(out)).toEqual(types(chunks));
    expect(finishOf(out)).toBe('stop');
  });

  it('releases a held "<" at the end of the step', async () => {
    const { out } = await recover(step('a <', 1));
    expect(shown(out)).toBe('a <');
  });

  it('settles at the end of the run when the adapter sent no end of message', async () => {
    const { out, recovered } = await recover(step(TASK_UPDATE, 5, { start: false }));
    expect(recovered).toEqual([['task_update']]);
    expect(finishOf(out)).toBe('tool_calls');
  });

  it('drops what it held when the step fails', async () => {
    const chunks = step('Doing it. ' + TASK_UPDATE, 4).filter(
      (c) => c.type !== EventType.TEXT_MESSAGE_END && c.type !== EventType.RUN_FINISHED,
    );
    chunks.push({ type: EventType.RUN_ERROR, timestamp: 0, message: 'upstream 502' });
    const { out, recovered } = await recover(chunks);

    expect(recovered).toEqual([]);
    expect(shown(out)).toBe('Doing it. ');
    expect(out.at(-1)?.type).toBe(EventType.RUN_ERROR);
  });

  it('only reads markup when the request declared tools', async () => {
    const chunks = step(TASK_UPDATE, 8);
    async function* source() {
      yield* chunks;
    }
    const out: AdapterYieldChunk[] = [];
    for await (const chunk of withTextToolCalls(source(), 0)) out.push(chunk);
    expect(shown(out)).toBe(TASK_UPDATE);
  });
});
