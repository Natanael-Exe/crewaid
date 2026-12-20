import { describe, expect, it } from 'vitest';
import type { ContentPart, ModelMessage } from '@tanstack/ai';
import type { ToolSet } from '../src/agent/tool-contract.js';
import {
  RETAINED_SCREENSHOTS,
  placeToolImages,
  projectToolHistory,
  screenshotCallIds,
  stubOlderScreenshots,
  toolImagePlacement,
} from '../src/agent/execution/tool-history-projection.js';
import { providerContext } from '../src/agent/execution/provider-context.js';

/**
 * The provider copy's screenshot budget. A computer-use turn takes a picture
 * every step, and the six results the compaction keeps verbatim made each
 * later call re-send every recent one — tens of thousands of tokens per step,
 * and provider timeouts as the reward. The newest screenshot is what the next
 * action targets and stays; older ones become a note. The canonical rows keep
 * every image — these are assertions about the PROVIDER copy only.
 */

function image(value: string): ContentPart {
  return { type: 'image', source: { type: 'data', mimeType: 'image/png', value } };
}

function screenshotResult(id: string, png: string): ModelMessage {
  return {
    role: 'tool',
    toolCallId: id,
    content: JSON.stringify({ bytes: png.length, base64: png }),
  };
}

const shotTool = {
  toModelOutput: async ({ output }: { output: unknown }) => {
    const decoded = output as { base64?: string };
    return {
      type: 'content' as const,
      value: [
        {
          type: 'file' as const,
          data: { type: 'data' as const, data: decoded.base64 ?? '' },
          mediaType: 'image/png',
        },
      ],
    };
  },
};

describe('stubOlderScreenshots', () => {
  it('retains RETAINED_SCREENSHOTS (3) newest screenshots by default and stubs older ones', () => {
    expect(RETAINED_SCREENSHOTS).toBe(3);
    const messages: ModelMessage[] = [
      { role: 'user', content: 'look at the screen' },
      {
        role: 'tool',
        toolCallId: 'a',
        content: [image('oldest-png')] as ContentPart[],
      },
      {
        role: 'tool',
        toolCallId: 'b',
        content: [image('older-png')] as ContentPart[],
      },
      {
        role: 'tool',
        toolCallId: 'c',
        content: [image('recent-png')] as ContentPart[],
      },
      {
        role: 'tool',
        toolCallId: 'd',
        content: [image('newest-png')] as ContentPart[],
      },
    ];
    const projected = stubOlderScreenshots(messages);
    expect(projected[1]?.content).toContainEqual({
      type: 'text',
      content: expect.stringContaining('an earlier screenshot was removed'),
    });
    expect(projected[2]?.content).toContainEqual(image('older-png'));
    expect(projected[3]?.content).toContainEqual(image('recent-png'));
    expect(projected[4]?.content).toContainEqual(image('newest-png'));
  });

  it('respects an explicit keepCount override', () => {
    const messages: ModelMessage[] = [
      { role: 'tool', toolCallId: 'a', content: [image('older-png')] as ContentPart[] },
      { role: 'tool', toolCallId: 'b', content: [image('newest-png')] as ContentPart[] },
    ];
    const projected = stubOlderScreenshots(messages, undefined, 1);
    expect(projected[0]?.content).toContainEqual({
      type: 'text',
      content: expect.stringContaining('an earlier screenshot was removed'),
    });
    expect(projected[1]?.content).toContainEqual(image('newest-png'));
  });

  it('stubOlderScreenshots retains the newest 3 screenshots and stubs earlier ones', () => {
    const messages: ModelMessage[] = [{ role: 'user', content: 'watch' }];
    for (let i = 1; i <= 5; i++) {
      messages.push(
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: `c${i}`,
              type: 'function',
              function: { name: 'capture_screen', arguments: '{}' },
            },
          ],
        },
        { role: 'tool', toolCallId: `c${i}`, content: [image(`cap-${i}`)] },
      );
    }
    const placed = placeToolImages(messages, 'follow-up');
    const stubbed = stubOlderScreenshots(placed, screenshotCallIds(placed));
    const followUps = stubbed.filter((m) => m.role === 'user').slice(1);
    expect(followUps).toHaveLength(5);
    for (const old of followUps.slice(0, 2)) {
      expect(old.content).toContainEqual({
        type: 'text',
        content: expect.stringContaining('an earlier screenshot was removed'),
      });
      expect(JSON.stringify(old.content)).not.toContain('"type":"image"');
    }
    expect(followUps[2]?.content).toContainEqual(image('cap-3'));
    expect(followUps[3]?.content).toContainEqual(image('cap-4'));
    expect(followUps[4]?.content).toContainEqual(image('cap-5'));
  });

  it('screenshotCallIds includes mouse_click/mouse_drag/mouse_scroll/keyboard captureAfter screenshots and stubs older ones', () => {
    const assistantCalls: ModelMessage = {
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 't1', type: 'function', function: { name: 'capture_screen', arguments: '{}' } },
        { id: 't2', type: 'function', function: { name: 'screenshot', arguments: '{}' } },
        { id: 't3', type: 'function', function: { name: 'mouse_click', arguments: '{}' } },
        { id: 't4', type: 'function', function: { name: 'mouse_scroll', arguments: '{}' } },
        { id: 't5', type: 'function', function: { name: 'mouse_drag', arguments: '{}' } },
        { id: 't6', type: 'function', function: { name: 'keyboard', arguments: '{}' } },
        { id: 't7', type: 'function', function: { name: 'fs_read', arguments: '{}' } },
      ],
    };
    const ids = screenshotCallIds([assistantCalls]);
    expect(ids).toEqual(new Set(['t1', 't2', 't3', 't4', 't5', 't6']));

    const messages: ModelMessage[] = [
      { role: 'user', content: [image('user-upload')] as ContentPart[] },
    ];
    for (let i = 1; i <= 4; i++) {
      messages.push(
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: `mc${i}`,
              type: 'function',
              function: { name: 'mouse_click', arguments: '{}' },
            },
          ],
        },
        {
          role: 'tool',
          toolCallId: `mc${i}`,
          content: [image(`click-${i}`), { type: 'text', content: `clicked ${i}` }],
        },
      );
    }
    const placed = placeToolImages(messages, 'follow-up');
    const stubbed = stubOlderScreenshots(placed, screenshotCallIds(placed));
    expect(stubbed[0]?.content).toContainEqual(image('user-upload'));
    const followUps = stubbed.filter((m) => m.role === 'user').slice(1);
    expect(followUps).toHaveLength(4);
    expect(followUps[0]?.content).toContainEqual({
      type: 'text',
      content: expect.stringContaining('an earlier screenshot was removed'),
    });
    expect(JSON.stringify(followUps[0]?.content)).not.toContain('click-1');
    expect(followUps[1]?.content).toContainEqual(image('click-2'));
    expect(followUps[2]?.content).toContainEqual(image('click-3'));
    expect(followUps[3]?.content).toContainEqual(image('click-4'));

    const actionTypes = ['mouse_click', 'mouse_drag', 'mouse_scroll', 'keyboard'] as const;
    const mixed: ModelMessage[] = [];
    for (const [idx, toolName] of actionTypes.entries()) {
      const id = `act-${idx + 1}`;
      mixed.push(
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id, type: 'function', function: { name: toolName, arguments: '{}' } }],
        },
        {
          role: 'tool',
          toolCallId: id,
          content: [image(`act-img-${idx + 1}`), { type: 'text', content: toolName }],
        },
      );
    }
    const mixedPlaced = placeToolImages(mixed, 'follow-up');
    const mixedStubbed = stubOlderScreenshots(mixedPlaced, screenshotCallIds(mixedPlaced));
    const mixedFollowUps = mixedStubbed.filter((m) => m.role === 'user');
    expect(mixedFollowUps[0]?.content).toContainEqual({
      type: 'text',
      content: expect.stringContaining('an earlier screenshot was removed'),
    });
    expect(mixedFollowUps[1]?.content).toContainEqual(image('act-img-2'));
    expect(mixedFollowUps[2]?.content).toContainEqual(image('act-img-3'));
    expect(mixedFollowUps[3]?.content).toContainEqual(image('act-img-4'));
  });

  it('text parts beside the images survive the stub', () => {
    const messages: ModelMessage[] = [
      {
        role: 'tool',
        toolCallId: 'a',
        content: [{ type: 'text', content: 'the reading' }, image('old')] as ContentPart[],
      },
      {
        role: 'tool',
        toolCallId: 'b',
        content: [image('new-1')] as ContentPart[],
      },
      {
        role: 'tool',
        toolCallId: 'c',
        content: [image('new-2')] as ContentPart[],
      },
      {
        role: 'tool',
        toolCallId: 'd',
        content: [image('new-3')] as ContentPart[],
      },
    ];
    const projected = stubOlderScreenshots(messages);
    const older = projected[0];
    expect(Array.isArray(older?.content)).toBe(true);
    expect(older?.content).toContainEqual({ type: 'text', content: 'the reading' });
    expect(older?.content).not.toContainEqual(image('old'));
  });

  it('the operator-attached images are never stubbed', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: [image('user-attachment')] as ContentPart[] },
      { role: 'tool', toolCallId: 'b', content: [image('newest')] as ContentPart[] },
    ];
    const projected = stubOlderScreenshots(messages);
    expect(projected[0]?.content).toContainEqual(image('user-attachment'));
  });

  it('a thread with no images passes through unchanged', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'hello' },
      { role: 'tool', toolCallId: 'a', content: '{"ok":true}' },
    ];
    expect(stubOlderScreenshots(messages)).toEqual(messages);
  });
});

describe('projectToolHistory screenshots', () => {
  it('keeps image results from other tools beside the newest screenshot', async () => {
    const tools = { screenshot: shotTool, render_diagram: shotTool } as unknown as ToolSet;
    const messages: ModelMessage[] = [];
    for (const [id, name, png] of [
      ['c1', 'render_diagram', 'diagram'],
      ['c2', 'screenshot', 'screen'],
    ]) {
      messages.push(
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: id!, type: 'function', function: { name: name!, arguments: '{}' } }],
        },
        screenshotResult(id!, png!),
      );
    }
    const projected = await projectToolHistory(messages, tools);
    expect(projected[1]?.content).toContainEqual(image('diagram'));
    expect(projected[3]?.content).toContainEqual(image('screen'));
  });
  it('projected screenshots obey the same budget end to end', async () => {
    const tools = { screenshot: shotTool } as unknown as ToolSet;
    const messages: ModelMessage[] = [
      { role: 'user', content: 'look' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c1', type: 'function', function: { name: 'screenshot', arguments: '{}' } },
        ],
      },
      screenshotResult('c1', 'first-png'),
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c2', type: 'function', function: { name: 'screenshot', arguments: '{}' } },
        ],
      },
      screenshotResult('c2', 'second-png'),
    ];
    const projected = await projectToolHistory(messages, tools);
    expect(projected[2]?.content).toContainEqual(image('first-png'));
    expect(projected[4]?.content).toContainEqual(expect.objectContaining({ type: 'image' }));
  });
});

/**
 * Chat Completions tool messages are text only. TanStack's adapter
 * `JSON.stringify`s an array there, so one screenshot became ~170k tokens of
 * base64 and every later request in that conversation failed. The image moves
 * to a user message after the tool results, or becomes a note.
 */
describe('placeToolImages', () => {
  const call = (id: string): ModelMessage => ({
    role: 'assistant',
    content: '',
    toolCalls: [{ id, type: 'function', function: { name: 'capture_screen', arguments: '{}' } }],
  });
  const thread = (): ModelMessage[] => [
    { role: 'user', content: 'what is on screen?' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'a', type: 'function', function: { name: 'capture_screen', arguments: '{}' } },
        { id: 'b', type: 'function', function: { name: 'fs_read', arguments: '{}' } },
      ],
    },
    {
      role: 'tool',
      toolCallId: 'a',
      content: [image('screen-png'), { type: 'text', content: 'The screen is 1920x1080px.' }],
    },
    { role: 'tool', toolCallId: 'b', content: 'file text' },
    { role: 'assistant', content: 'I see a login page.' },
  ];

  it('picks the placement from the adapter family and vision', () => {
    expect(toolImagePlacement('anthropic', true)).toBe('tool-result');
    expect(toolImagePlacement('openai', true)).toBe('tool-result');
    expect(toolImagePlacement('custom', true)).toBe('follow-up');
    expect(toolImagePlacement('openrouter', true)).toBe('follow-up');
    expect(toolImagePlacement('anthropic', false)).toBe('none');
    expect(toolImagePlacement('custom', false)).toBe('none');
  });

  it('leaves images inside the tool result where the provider accepts them', () => {
    const messages = thread();
    expect(placeToolImages(messages, 'tool-result')).toEqual(messages);
  });

  it('moves images after the whole run of tool results as a user message', () => {
    const placed = placeToolImages(thread(), 'follow-up');
    expect(placed.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
      'user',
      'assistant',
    ]);
    expect(placed[2]?.content).toBe(
      '[screenshot attached in the next message]\nThe screen is 1920x1080px.',
    );
    expect(placed[4]?.content).toContainEqual(image('screen-png'));
    // No tool message carries an array, and so no base64 as text.
    for (const message of placed.filter((m) => m.role === 'tool')) {
      expect(typeof message.content).toBe('string');
      expect(String(message.content)).not.toContain('screen-png');
    }
  });

  it('flushes images at the end of the thread too', () => {
    const placed = placeToolImages(
      [call('a'), { role: 'tool', toolCallId: 'a', content: [image('last')] }],
      'follow-up',
    );
    expect(placed).toHaveLength(3);
    expect(placed[2]?.role).toBe('user');
    expect(placed[2]?.content).toContainEqual(image('last'));
  });

  it('describes images to a model without vision and sends none', () => {
    const placed = placeToolImages(thread(), 'none');
    expect(placed).toHaveLength(5);
    expect(placed[2]?.content).toEqual(
      expect.stringContaining('this model does not accept images'),
    );
    expect(JSON.stringify(placed)).not.toContain('screen-png');
  });

  it('flattens the older-screenshot stub to text for these adapters', async () => {
    const tools = { capture_screen: shotTool } as unknown as ToolSet;
    const projected = await projectToolHistory(
      [
        { role: 'user', content: 'look' },
        call('c1'),
        screenshotResult('c1', 'first-png'),
        call('c2'),
        screenshotResult('c2', 'second-png'),
        call('c3'),
        screenshotResult('c3', 'third-png'),
        call('c4'),
        screenshotResult('c4', 'fourth-png'),
      ],
      tools,
    );
    const placed = placeToolImages(stubOlderScreenshots(projected), 'follow-up');
    expect(placed[2]?.content).toEqual(
      expect.stringContaining('an earlier screenshot was removed'),
    );
    expect(placed[4]?.content).toBe('[screenshot attached in the next message]');
    expect(placed[5]?.content).toContainEqual(image('second-png'));
    expect(placed[8]?.content).toContainEqual(image('third-png'));
    expect(placed[11]?.content).toContainEqual(image('fourth-png'));
    expect(JSON.stringify(placed)).not.toContain('first-png');
  });
});

describe('providerContext tool images', () => {
  it('sends a Chat Completions provider the screenshot as a user image, never as text', async () => {
    const middleware = providerContext(
      { tools: { capture_screen: shotTool } } as never,
      { kind: 'custom', vision: true },
      async (_request, ids) => new Map(ids.map((id) => [id, []])),
    );
    const messages: ModelMessage[] = [
      { id: 'u1', role: 'user', content: 'what is on screen?' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c1', type: 'function', function: { name: 'capture_screen', arguments: '{}' } },
        ],
      },
      screenshotResult('c1', 'raw-base64-png'),
    ];
    const result = await middleware.onConfig?.(
      { phase: 'beforeModel' } as never,
      { messages } as never,
    );
    const sent = (result as { providerMessages: ModelMessage[] }).providerMessages;
    expect(sent.map((message) => message.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(sent[2]?.content).toBe('[screenshot attached in the next message]');
    expect(sent[3]?.content).toContainEqual(image('raw-base64-png'));
  });
});
