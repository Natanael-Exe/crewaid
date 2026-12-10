import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Bot } from '@crewaid/shared';
import {
  firstUnreadReplyId,
  resolveFocusMessageId,
  resolveInitialScroll,
} from '../src/renderer/components/transcript/useTranscriptScroll';
import type { TranscriptMessage } from '../src/renderer/state/viewTypes';
import { JumpToLatestButton, Transcript } from '../src/renderer/components/Transcript';
import {
  distanceFromBottom,
  followTarget,
  followsAfterScroll,
  isPinned,
  JUMP_VISIBLE_PX,
  PINNED_PX,
  REPLY_TOP_GAP_PX,
  SCROLL_SLOP_PX,
  showsJumpButton,
} from '../src/renderer/state/transcriptScroll';

const at = (scrollTop: number, scrollHeight = 2000, clientHeight = 600) => ({
  scrollTop,
  scrollHeight,
  clientHeight,
});

describe('CC-52 — where the transcript is', () => {
  it('measures what is still below the fold', () => {
    expect(distanceFromBottom(at(1400))).toBe(0);
    expect(distanceFromBottom(at(1000))).toBe(400);
    expect(distanceFromBottom(at(0))).toBe(1400);
  });

  it('never reports a negative distance', () => {
    // macOS elastic overscroll reports a scrollTop past the end. Unclamped,
    // the reader is briefly somewhere the transcript has never been.
    expect(distanceFromBottom(at(1480))).toBe(0);
    expect(isPinned(distanceFromBottom(at(1480)))).toBe(true);
  });

  it('counts a transcript shorter than its viewport as pinned', () => {
    expect(distanceFromBottom(at(0, 300, 600))).toBe(0);
    expect(showsJumpButton(distanceFromBottom(at(0, 300, 600)))).toBe(false);
  });

  it('keeps the pinned band tight, so the tail cannot yank a reader down', () => {
    expect(isPinned(PINNED_PX - 1)).toBe(true);
    expect(isPinned(PINNED_PX)).toBe(false);
  });

  it('does not offer the button until getting back is a chore', () => {
    // The two thresholds answer different questions, so there is a band where
    // the tail has stopped following and no button has appeared yet. That gap
    // is deliberate: a button that blinks on a trackpad nudge is worse than
    // no button.
    expect(isPinned(100)).toBe(false);
    expect(showsJumpButton(100)).toBe(false);

    expect(showsJumpButton(JUMP_VISIBLE_PX)).toBe(false);
    expect(showsJumpButton(JUMP_VISIBLE_PX + 1)).toBe(true);
  });

  it('puts the button below the pin, never above it', () => {
    // If these ever crossed, the button would be offered to somebody the
    // transcript is still auto-following.
    expect(JUMP_VISIBLE_PX).toBeGreaterThan(PINNED_PX);
  });
});

describe('the follow decision', () => {
  const at = (scrollTop: number, distance: number) => ({
    following: true,
    distance,
    scrollTop,
    lastScrollTop: scrollTop,
  });

  it('follows inside the pin band, whatever the gesture was', () => {
    expect(followsAfterScroll(at(2000, 0))).toBe(true);
    expect(followsAfterScroll({ ...at(1980, 20), following: false })).toBe(true);
  });

  it('stops following when the operator scrolls up past the band', () => {
    expect(followsAfterScroll({ ...at(1600, 400), lastScrollTop: 2000 })).toBe(false);
    // A follow that has already stopped stays stopped.
    expect(followsAfterScroll({ ...at(1600, 400), following: false, lastScrollTop: 2000 })).toBe(
      false,
    );
  });

  it('does not un-pin on the jitter a still hand reports', () => {
    expect(
      followsAfterScroll({ ...at(1976, PINNED_PX + 1), lastScrollTop: 1976 + SCROLL_SLOP_PX }),
    ).toBe(true);
  });

  it('treats a downward gesture that stops short of the band as a reading position', () => {
    // Halfway back down is not "carry me along" — and it is also the shape of
    // every scroll the component makes itself, which is why its own writes
    // can never stop the follow.
    expect(followsAfterScroll({ ...at(1700, 300), lastScrollTop: 1500 })).toBe(true);
    expect(followsAfterScroll({ ...at(1700, 300), following: false, lastScrollTop: 1500 })).toBe(
      false,
    );
  });
});

describe('CC-52 — the way back', () => {
  it('renders a labelled control, not a bare glyph', () => {
    const html = renderToStaticMarkup(<JumpToLatestButton onClick={() => {}} />);
    // The person who reaches this by keyboard or screen reader gets the same
    // sentence the hover title gives everyone else.
    expect(html).toContain('aria-label="Jump to the newest message"');
    expect(html).toContain('data-transcript-jump');
    expect(html).toContain('type="button"');
    // The arrow is decoration; the label already carries the meaning.
    expect(html).toContain('aria-hidden="true"');
  });

  it('is positioned against the transcript pane, not the window', () => {
    // `fixed` here would drift over the sidebar and the right rail, which are
    // siblings of this pane rather than children of it.
    const html = renderToStaticMarkup(<JumpToLatestButton onClick={() => {}} />);
    expect(html).toContain('absolute');
    expect(html).not.toContain('fixed');
  });

  it('is absent from a transcript that opens at the bottom', () => {
    // Paired with the presence assertions above, so this is a real absence:
    // the distance starts at 0, and 0 is not far enough to offer a way back.
    const html = renderToStaticMarkup(
      <Transcript
        bot={bot}
        connection={{ status: 'connected', attempt: 0, retryDelayMs: null }}
        messages={[]}
        pending={[]}
        onSend={() => {}}
        onStop={() => {}}
        onFiles={() => {}}
        onRemovePending={() => {}}
        onRetryPending={() => {}}
      />,
    );
    expect(html).toContain('data-transcript-scroll');
    expect(html).not.toContain('data-transcript-jump');
    expect(showsJumpButton(0)).toBe(false);
  });
});

const bot = {
  id: 'clx1a2b3c4d5e6f7g8h9i0j1',
  userId: 'clx1a2b3c4d5e6f7g8h9i0j2',
  name: 'Nathan Bot',
  role: 'Senior Frontend',
  avatarColor: '#e0447c',
  systemPrompt: '',
  modelId: 'default',
  autoReviewRules: [],
  status: 'IDLE',
  createdAt: '2026-09-01T12:00:00.000Z',
  updatedAt: '2026-09-01T12:00:00.000Z',
} as unknown as Bot;

it('resolves a folded tool result to the row rendered in the transcript', () => {
  const rows = [
    {
      id: 'assistant',
      author: 'BOT' as const,
      parts: [],
      createdAt: 0,
      timeLabel: '',
      foldedMessageIds: ['tr_result'],
    },
  ];
  expect(resolveFocusMessageId(rows, 'tr_result')).toBe('assistant');
  expect(resolveFocusMessageId(rows, 'missing')).toBe('missing');
});

describe('a reply taller than the view is read from its first line', () => {
  it('pins to the bottom when nothing is anchored', () => {
    expect(followTarget(at(0, 2000, 600), null)).toEqual({ top: 1400, holds: false });
  });

  it('pins to the bottom while the newest reply still fits', () => {
    expect(followTarget(at(0, 2000, 600), { top: 1400, height: 580 })).toEqual({
      top: 1400,
      holds: false,
    });
  });

  it('keeps following when content below a short reply grows', () => {
    expect(followTarget(at(0, 2000, 600), { top: 1350, height: 54 })).toEqual({
      top: 1400,
      holds: false,
    });
  });

  it('holds at the reply’s first line once pinning would push it off the top', () => {
    expect(followTarget(at(0, 3000, 600), { top: 1500, height: 1484 })).toEqual({
      top: 1500 - REPLY_TOP_GAP_PX,
      holds: true,
    });
  });

  it('never targets above the top of the transcript', () => {
    expect(followTarget(at(0, 3000, 600), { top: 4, height: 2980 })).toEqual({
      top: 0,
      holds: true,
    });
  });
});

describe('D-259 — restoring scroll position on bot switch', () => {
  it('scroll position is restored when remembered, else the chat opens at the bottom', () => {
    expect(resolveInitialScroll({ savedScrollTop: 420 })).toEqual({
      kind: 'offset',
      scrollTop: 420,
    });
    expect(resolveInitialScroll({ savedScrollTop: 0 })).toEqual({
      kind: 'offset',
      scrollTop: 0,
    });
    expect(resolveInitialScroll({ savedScrollTop: null })).toEqual({ kind: 'bottom' });
    expect(resolveInitialScroll({})).toEqual({ kind: 'bottom' });
  });

  it('no unread replies: opens at the remembered position; unread replies take precedence', () => {
    expect(resolveInitialScroll({ unreadMessageId: null, savedScrollTop: 420 })).toEqual({
      kind: 'offset',
      scrollTop: 420,
    });
    expect(resolveInitialScroll({ unreadMessageId: 'reply-2', savedScrollTop: 420 })).toEqual({
      kind: 'message',
      messageId: 'reply-2',
    });
  });
});

describe('D-259 — "New messages" line and jump button count', () => {
  const row = (over: Partial<TranscriptMessage>): TranscriptMessage => ({
    id: 'm1',
    author: 'BOT',
    parts: [{ type: 'text', text: 'Answer' }],
    timeLabel: '10:00 AM',
    createdAt: 1000,
    ...over,
  });

  it('the divider sits above the first reply newer than lastReadAt', () => {
    const messages: TranscriptMessage[] = [
      row({ id: 'u1', author: 'USER', createdAt: 1000 }),
      row({ id: 'r1', display: 'reply', createdAt: 2000 }),
      row({ id: 'u2', author: 'USER', createdAt: 3000 }),
      row({ id: 'r2', display: 'reply', createdAt: 4000 }),
      row({ id: 'r3', display: 'reply', createdAt: 5000 }),
    ];
    expect(firstUnreadReplyId(messages, new Date(2500))).toBe('r2');
    expect(firstUnreadReplyId(messages, new Date(5000))).toBeNull();
    expect(firstUnreadReplyId(messages, null)).toBeNull();
  });

  it('steps, receipts, outputs and notices never place the divider, while asks do', () => {
    const messages: TranscriptMessage[] = [
      row({ id: 'step-1', display: 'step', createdAt: 3000 }),
      row({
        id: 'receipt:u2',
        parts: [
          {
            type: 'work-receipt',
            triggerId: 'u2',
            runIds: ['run-1'],
            startedAt: 3000,
            workingMs: 1000,
            steps: 2,
            failed: 0,
            live: false,
            stepMessageIds: [],
            stepRows: [],
          },
        ],
        createdAt: 3100,
      }),
      row({ id: 'notice-1', author: 'SYSTEM', createdAt: 3200 }),
      row({ id: 'output-1', display: 'output', parts: [], createdAt: 3300 }),
      row({ id: 'live-1', display: 'reply', live: true, createdAt: 3400 }),
    ];
    expect(firstUnreadReplyId(messages, new Date(2000))).toBeNull();

    const withAsk = [...messages, row({ id: 'ask-1', display: 'ask', createdAt: 3500 })];
    expect(firstUnreadReplyId(withAsk, new Date(2000))).toBe('ask-1');
  });

  it('the jump button is at the end edge and shows the new reply count', () => {
    const withCount = renderToStaticMarkup(
      <JumpToLatestButton onClick={() => {}} newReplies={3} />,
    );
    expect(withCount).toContain('end-4');
    expect(withCount).toContain('bottom-4');
    expect(withCount).toContain('3 new');
    expect(withCount).toContain('data-transcript-jump');

    const plain = renderToStaticMarkup(<JumpToLatestButton onClick={() => {}} newReplies={0} />);
    expect(plain).toContain('end-4');
    expect(plain).not.toContain('data-jump-new-count');
    expect(withCount).toContain('aria-label="Jump to the newest message (3 new)"');
  });

  it('chatReducer keeps bot.thread.lastReadAt synced on thread/read and unread/set', async () => {
    const { chatReducer, initialChatState } = await import('../src/renderer/state/chatReducer');
    const base = {
      ...initialChatState,
      bots: [
        {
          id: 'bot-1',
          name: 'Ada',
          thread: { id: 't-1', lastReadAt: new Date('2026-12-10T10:00:00.000Z'), preview: null },
        },
      ] as unknown as typeof initialChatState.bots,
    };
    const readAt = new Date('2026-12-10T10:05:00.000Z');
    const afterRead = chatReducer(base, {
      type: 'thread/read',
      botId: 'bot-1',
      lastReadAt: readAt,
    });
    expect(afterRead.bots[0]?.thread?.lastReadAt).toEqual(readAt);

    const unreadAt = new Date('2026-12-10T10:04:59.999Z');
    const afterUnread = chatReducer(afterRead, {
      type: 'unread/set',
      botId: 'bot-1',
      count: 1,
      lastReadAt: unreadAt,
    });
    expect(afterUnread.unreadByBot['bot-1']).toBe(1);
    expect(afterUnread.bots[0]?.thread?.lastReadAt).toEqual(unreadAt);
  });
});
