import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '@heroui/react';
import { API_ROUTES, type MemoryChangeRow, type MemoryRow } from '@crewaid/shared';
import {
  applyMemoryChange,
  confirmMemory,
  rejectMemoryChange,
  undoMemoryChange,
} from '../src/renderer/api/experience';
import type { ApiClient } from '../src/renderer/api/apiClient';
import { MemoryChangeList, MemorySections } from '../src/renderer/experience/MemoryView';

const NOW_MS = Date.parse('2026-12-15T12:00:00.000Z');
const noop = () => undefined;

function row(over: Partial<MemoryRow>): MemoryRow {
  return {
    id: 'cmxo6vfa7000ct63bba7kof5h',
    botId: null,
    groupId: null,
    groupName: null,
    expiresAt: null,
    kind: 'FACT',
    source: 'DISTILLED',
    status: 'CANDIDATE',
    text: 'Default fact',
    createdAt: '2026-12-14T10:00:00.000Z',
    updatedAt: '2026-12-14T10:00:00.000Z',
    ...over,
  };
}

describe('MemorySections', () => {
  it('renders workspace, group and private audiences and shows Confirm only for candidate rows', () => {
    const html = renderToStaticMarkup(
      <I18nProvider>
        <MemorySections
          botId="bot_1"
          botName="Jhon"
          rows={[
            row({
              id: 'm_shared',
              status: 'ACTIVE',
              source: 'TOLD',
              text: 'Workspace rule: ship Tuesdays',
            }),
            row({
              id: 'm_group',
              groupId: 'grp_1',
              groupName: 'Growth Crew',
              status: 'CANDIDATE',
              text: 'Group draft cadence is daily',
            }),
            row({
              id: 'm_private_expired',
              botId: 'bot_1',
              status: 'CANDIDATE',
              expiresAt: '2026-12-15T11:00:00.000Z',
              text: 'Expired tentative note',
            }),
          ]}
          editing={null}
          text=""
          busy={false}
          nowMs={NOW_MS}
          onEditStart={noop}
          onEditCancel={noop}
          onTextChange={noop}
          onEditSave={noop}
          onConfirm={noop}
          onForget={noop}
        />
      </I18nProvider>,
    );

    expect(html).toContain('Shared with your crew');
    expect(html).toContain('Growth Crew');
    expect(html).toContain('Private to Jhon');
    expect(html).toContain('Workspace rule: ship Tuesdays');
    expect(html).toContain('Group draft cadence is daily');
    expect(html).toContain('Expired tentative note');
    // Exactly two Confirm buttons (one live candidate, one expired/disabled candidate); none on ACTIVE row.
    const confirmMatches = html.match(/>Confirm</g) ?? [];
    expect(confirmMatches).toHaveLength(2);
    expect(html).toContain('disabled');
  });

  it('calls POST /memory/:id/promote via confirmMemory', async () => {
    const request = vi.fn().mockResolvedValue(undefined);
    const client = { request } as unknown as ApiClient;
    await confirmMemory(client, 'mem_123');
    expect(request).toHaveBeenCalledWith(API_ROUTES.memoryPromote, { params: { id: 'mem_123' } });
  });
});

function change(over: Partial<MemoryChangeRow>): MemoryChangeRow {
  return {
    id: 'cmxo6vfa7000ct63bba7kof6a',
    op: 'DEDUPE_MERGE',
    status: 'PROPOSED',
    botId: 'cmxo6vfa7000ct63bba7kof6b',
    groupId: null,
    targets: [
      {
        id: 'cmxo6vfa7000ct63bba7kof6c',
        text: 'Likes short answers.',
        status: 'CANDIDATE',
        source: 'DISTILLED',
      },
      {
        id: 'cmxo6vfa7000ct63bba7kof6d',
        text: 'Prefers brief replies.',
        status: 'ACTIVE',
        source: 'TOLD',
      },
    ],
    survivorId: 'cmxo6vfa7000ct63bba7kof6d',
    proposedText: null,
    reasonCode: 'duplicate',
    rationale: 'Model prose that must not be shown untranslated.',
    evidenceDates: ['2026-12-14'],
    createdAt: '2026-12-15T03:00:00.000Z',
    appliedAt: null,
    ...over,
  };
}

describe('MemoryChangeList', () => {
  it('renders nothing when there is nothing to review', () => {
    const html = renderToStaticMarkup(
      <I18nProvider>
        <MemoryChangeList changes={[]} busy={false} onApply={noop} onDismiss={noop} onUndo={noop} />
      </I18nProvider>,
    );
    expect(html).toBe('');
  });

  it('offers Apply and Dismiss on proposals, Undo on applied changes, and never the raw rationale', () => {
    const html = renderToStaticMarkup(
      <I18nProvider>
        <MemoryChangeList
          changes={[
            change({}),
            change({
              id: 'cmxo6vfa7000ct63bba7kof6e',
              op: 'RESOLVE_CONFLICT',
              status: 'APPLIED',
              reasonCode: 'contradiction',
              appliedAt: '2026-12-15T09:00:00.000Z',
              targets: [
                {
                  id: 'cmxo6vfa7000ct63bba7kof6f',
                  text: 'Invoices on the 1st.',
                  status: 'ACTIVE',
                  source: 'TOLD',
                },
                {
                  id: 'cmxo6vfa7000ct63bba7kof6g',
                  text: 'Invoices on the 15th.',
                  status: 'ACTIVE',
                  source: 'DISTILLED',
                },
              ],
              survivorId: 'cmxo6vfa7000ct63bba7kof6f',
            }),
          ]}
          busy={false}
          onApply={noop}
          onDismiss={noop}
          onUndo={noop}
        />
      </I18nProvider>,
    );
    expect(html).toContain('Suggested changes');
    expect(html).toContain('These say the same thing');
    expect(html).toContain('Becomes: Prefers brief replies.');
    expect(html).toContain('Keeps: Invoices on the 1st.');
    expect(html.match(/>Apply</g)).toHaveLength(1);
    expect(html.match(/>Dismiss</g)).toHaveLength(1);
    expect(html.match(/>Undo</g)).toHaveLength(1);
    expect(html).not.toContain('Model prose');
  });

  it('calls the review routes with the change id', async () => {
    const request = vi.fn(async () => undefined);
    const client = { request } as unknown as ApiClient;
    await applyMemoryChange(client, 'c1');
    await rejectMemoryChange(client, 'c2');
    await undoMemoryChange(client, 'c3');
    expect(request.mock.calls).toEqual([
      [API_ROUTES.memoryChangeApply, { params: { id: 'c1' } }],
      [API_ROUTES.memoryChangeReject, { params: { id: 'c2' } }],
      [API_ROUTES.memoryChangeUndo, { params: { id: 'c3' } }],
    ]);
  });
});
