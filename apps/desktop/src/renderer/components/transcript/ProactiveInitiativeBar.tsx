import { Button, Chip, Input } from '@heroui/react';
import { IconSettings, IconSparkles } from '@tabler/icons-react';
import type { InitiativeSummary, ProactiveRespondBody } from '@crewaid/shared';
import { useState } from 'react';
import { useT } from '../../i18n/i18n';
import { IconButtonTooltip } from '../ui';

export interface TranscriptProactiveProps {
  readonly initiativesById: ReadonlyMap<string, InitiativeSummary>;
  readonly livePeerIds: ReadonlySet<string>;
  readonly busyInitiativeId: string | null;
  readonly onRespond: (initiativeId: string, body: ProactiveRespondBody) => void;
  readonly onHandoff: (initiativeId: string) => void;
  readonly onOpenSettings: () => void;
}

function statusPillLabel(
  status: InitiativeSummary['status'],
  t: ReturnType<typeof useT>,
): string | null {
  switch (status) {
    case 'ACCEPTED':
      return t('transcript.proactive.status.accepted');
    case 'ENGAGED':
      return t('transcript.proactive.status.engaged');
    case 'SKIPPED':
      return t('transcript.proactive.status.skipped');
    case 'DISMISSED_ANGLE':
      return t('transcript.proactive.status.dismissedAngle');
    case 'IGNORED':
      return t('transcript.proactive.status.ignored');
    case 'PROPOSED':
      return null;
  }
}

export function ProactiveInitiativeBar({
  initiativeId,
  proactive,
}: {
  readonly initiativeId: string;
  readonly proactive: TranscriptProactiveProps;
}) {
  const t = useT();
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteText, setNoteText] = useState('');

  const initiative = proactive.initiativesById.get(initiativeId);
  const busy = proactive.busyInitiativeId === initiativeId;
  const resolvedLabel = initiative ? statusPillLabel(initiative.status, t) : null;
  const specialistName =
    initiative?.targetBotId !== null &&
    initiative?.targetBotId !== undefined &&
    proactive.livePeerIds.has(initiative.targetBotId)
      ? initiative.targetBotName
      : null;

  return (
    <div
      data-proactive-bar={initiativeId}
      className="mt-1 flex flex-col gap-1.5 px-1 text-caption"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Chip size="sm" variant="soft" className="gap-1 text-micro text-muted">
          <IconSparkles className="size-3" stroke={1.8} aria-hidden />
          <span>{t('transcript.proactive.badge')}</span>
        </Chip>

        <IconButtonTooltip
          label={t('transcript.proactive.settingsLabel')}
          onPress={proactive.onOpenSettings}
          className="size-6 rounded-full text-muted"
        >
          <IconSettings className="size-3.5" stroke={1.8} aria-hidden />
        </IconButtonTooltip>

        {initiative === undefined ? null : initiative.status === 'PROPOSED' ? (
          <>
            {initiative.kind === 'CHECK_IN' ? null : (
              <Button
                size="sm"
                variant="primary"
                isDisabled={busy}
                onPress={() => proactive.onRespond(initiative.id, { action: 'accept' })}
                className="h-7 rounded-full px-3 text-caption font-medium"
              >
                {t('transcript.proactive.greenLight')}
              </Button>
            )}

            {specialistName === null ? null : (
              <Button
                size="sm"
                variant="secondary"
                isDisabled={busy}
                onPress={() => proactive.onHandoff(initiative.id)}
                className="h-7 rounded-full px-3 text-caption font-medium"
              >
                {t('transcript.proactive.continueWith', { name: specialistName })}
              </Button>
            )}

            <Button
              size="sm"
              variant="secondary"
              isDisabled={busy}
              onPress={() => proactive.onRespond(initiative.id, { action: 'skip' })}
              className="h-7 rounded-full px-3 text-caption font-medium"
            >
              {t('transcript.proactive.notNow')}
            </Button>

            <Button
              size="sm"
              variant="ghost"
              isDisabled={busy}
              onPress={() => setNoteOpen((open) => !open)}
              className="h-7 rounded-full px-2.5 text-caption text-muted"
            >
              {t('transcript.proactive.skipAngle')}
            </Button>
          </>
        ) : resolvedLabel === null ? null : (
          <Chip size="sm" variant="soft" className="text-micro text-muted">
            {resolvedLabel}
          </Chip>
        )}
      </div>

      {initiative?.status === 'PROPOSED' && noteOpen ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const trimmed = noteText.trim();
            proactive.onRespond(initiative.id, {
              action: 'dismiss_angle',
              ...(trimmed === '' ? {} : { note: trimmed }),
            });
            setNoteOpen(false);
            setNoteText('');
          }}
          className="flex flex-wrap items-center gap-1.5"
        >
          <Input
            value={noteText}
            onChange={(event) => setNoteText(event.target.value)}
            placeholder={t('transcript.proactive.notePlaceholder')}
            maxLength={500}
            aria-label={t('transcript.proactive.notePlaceholder')}
            className="h-7 min-w-[200px] flex-1 rounded-full text-caption"
          />
          <Button
            type="submit"
            size="sm"
            variant="secondary"
            isDisabled={busy}
            className="h-7 rounded-full px-3 text-caption"
          >
            {t('transcript.proactive.confirmSkipAngle')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onPress={() => setNoteOpen(false)}
            className="h-7 rounded-full px-2.5 text-caption text-muted"
          >
            {t('transcript.proactive.cancel')}
          </Button>
        </form>
      ) : null}
    </div>
  );
}
