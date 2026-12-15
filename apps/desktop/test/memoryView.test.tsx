import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '@heroui/react';
import { API_ROUTES, type MemoryRow } from '@crewaid/shared';
import { confirmMemory } from '../src/renderer/api/experience';
import type { ApiClient } from '../src/renderer/api/apiClient';
import { MemorySections } from '../src/renderer/experience/MemoryView';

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
