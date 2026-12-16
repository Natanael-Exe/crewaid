import { Alert, Button, Input, Spinner } from '@heroui/react';
import { IconLock, IconUsersGroup } from '@tabler/icons-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { MEMORY_FACT_MAX_CHARS, type MemoryChangeRow, type MemoryRow } from '@crewaid/shared';
import { useApiClient } from '../api';
import { isApiRequestError } from '../api/apiError';
import {
  applyMemoryChange,
  confirmMemory,
  editMemory,
  forgetMemory,
  listMemories,
  listMemoryChanges,
  rejectMemoryChange,
  undoMemoryChange,
} from '../api/experience';
import { EmptyState } from '../components/ui';
import { currentLocale, useT, t } from '../i18n/i18n';

export function provenance(row: MemoryRow, botName: string): string {
  const when = new Intl.DateTimeFormat(currentLocale(), { month: 'short', day: 'numeric' }).format(
    new Date(row.createdAt),
  );
  if (row.status === 'CANDIDATE') return t('experience.memoryView.tentative', { when });
  return row.source === 'TOLD'
    ? t('experience.memoryView.youTold', { botName, when })
    : t('experience.memoryView.learnedInConversation', { when });
}

export interface MemorySectionsProps {
  readonly botId: string;
  readonly botName: string;
  readonly rows: readonly MemoryRow[];
  readonly editing: string | null;
  readonly text: string;
  readonly busy: boolean;
  readonly nowMs?: number;
  readonly onEditStart: (row: MemoryRow) => void;
  readonly onEditCancel: () => void;
  readonly onTextChange: (value: string) => void;
  readonly onEditSave: (id: string, value: string) => void;
  readonly onConfirm: (id: string) => void;
  readonly onForget: (id: string) => void;
}

/** Pure presentational list sections so static rendering tests can pin every scope & action. */
export function MemorySections({
  botId,
  botName,
  rows,
  editing,
  text,
  busy,
  nowMs,
  onEditStart,
  onEditCancel,
  onTextChange,
  onEditSave,
  onConfirm,
  onForget,
}: MemorySectionsProps) {
  const t = useT();
  const now = nowMs ?? Date.now();
  const shared = rows.filter((row) => row.botId === null && row.groupId === null);
  const group = rows.filter((row) => row.groupId !== null);
  const own = rows.filter((row) => row.botId === botId);

  const list = (items: readonly MemoryRow[], empty: string) =>
    items.length === 0 ? (
      <EmptyState size="sm" className="py-4">
        <EmptyState.Header>
          <EmptyState.Description>{empty}</EmptyState.Description>
        </EmptyState.Header>
      </EmptyState>
    ) : (
      <ul className="flex flex-col">
        {items.map((row) => (
          <li key={row.id} className="border-b border-separator py-3">
            {editing === row.id ? (
              <div className="crewaid-memory-edit flex flex-col gap-2 rounded-card p-3">
                <span className="text-caption text-muted">
                  {t('experience.memoryView.editingAMemory')}
                </span>
                <Input
                  variant="secondary"
                  aria-label={t('experience.memoryView.correctThisMemory')}
                  maxLength={MEMORY_FACT_MAX_CHARS}
                  value={text}
                  onChange={(event) => onTextChange(event.target.value)}
                  className="w-full"
                />
                <span className="text-caption text-muted">{provenance(row, botName)}</span>
                <div className="flex justify-end gap-2">
                  <Button size="sm" variant="ghost" onPress={onEditCancel}>
                    {t('experience.memoryView.cancel')}
                  </Button>
                  <Button
                    size="sm"
                    isDisabled={busy || text.trim() === ''}
                    onPress={() => onEditSave(row.id, text.trim())}
                  >
                    {t('experience.memoryView.saveCorrection')}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-start gap-3">
                <div className="flex min-w-32 flex-1 flex-col gap-1 break-words">
                  <p className="text-callout leading-5">{row.text}</p>
                  <span className="text-caption text-muted">{provenance(row, botName)}</span>
                </div>
                <div className="flex shrink-0 flex-wrap justify-end gap-1">
                  {row.status === 'CANDIDATE' && (
                    <Button
                      size="sm"
                      variant="secondary"
                      isDisabled={
                        busy || (row.expiresAt !== null && Date.parse(row.expiresAt) <= now)
                      }
                      onPress={() => onConfirm(row.id)}
                    >
                      {t('experience.memoryView.confirm')}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    isDisabled={busy}
                    onPress={() => onEditStart(row)}
                  >
                    {t('experience.memoryView.edit')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    isDisabled={busy}
                    onPress={() => onForget(row.id)}
                  >
                    {t('experience.memoryView.forget')}
                  </Button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
    );

  return (
    <>
      <section className="flex flex-col gap-1">
        <h3 className="text-callout font-semibold">
          {t('experience.memoryView.sharedWithYourCrew')}
        </h3>
        {list(shared, t('experience.memoryView.nothingSharedYet'))}
      </section>
      {group.length > 0 && (
        <section className="flex flex-col gap-1">
          <h3 className="flex items-center gap-1.5 text-callout font-semibold">
            <IconUsersGroup className="size-3.5" aria-hidden />
            {group[0]?.groupName}
          </h3>
          {list(group, '')}
        </section>
      )}
      <section className="flex flex-col gap-1">
        <h3 className="flex items-center gap-1.5 text-callout font-semibold">
          <IconLock className="size-3.5" aria-hidden />
          {t('experience.memoryView.privateTo', { botName })}
        </h3>
        {list(own, t('experience.memoryView.nothingPrivateYet'))}
      </section>
      <p className="text-caption text-muted">
        {t('experience.memoryView.everyBotSeesShared', { botName })}
      </p>
    </>
  );
}

type ReasonKey =
  | 'experience.memoryView.reasonExpired'
  | 'experience.memoryView.reasonPlaceholder'
  | 'experience.memoryView.reasonUncorroborated'
  | 'experience.memoryView.reasonCorroborated'
  | 'experience.memoryView.reasonDuplicate'
  | 'experience.memoryView.reasonContradiction';

const REASON_KEYS: Readonly<Record<string, ReasonKey>> = {
  expired: 'experience.memoryView.reasonExpired',
  placeholder: 'experience.memoryView.reasonPlaceholder',
  uncorroborated: 'experience.memoryView.reasonUncorroborated',
  corroborated: 'experience.memoryView.reasonCorroborated',
  duplicate: 'experience.memoryView.reasonDuplicate',
  contradiction: 'experience.memoryView.reasonContradiction',
};

/** Whether applying `change` retires this claim: everything but a confirmation or the kept side. */
function retires(change: MemoryChangeRow, targetId: string): boolean {
  if (change.op === 'PROMOTE_CANDIDATE') return false;
  if (change.op === 'RESOLVE_CONFLICT') return targetId !== change.survivorId;
  return true;
}

export interface MemoryChangeListProps {
  readonly changes: readonly MemoryChangeRow[];
  readonly busy: boolean;
  readonly onApply: (id: string) => void;
  readonly onDismiss: (id: string) => void;
  readonly onUndo: (id: string) => void;
}

/**
 * Overnight consolidation proposals for this bot's audiences. The server's
 * free-text rationale is not shown: it is English model output, and the
 * reason code says the same thing in the person's language.
 */
export function MemoryChangeList({
  changes,
  busy,
  onApply,
  onDismiss,
  onUndo,
}: MemoryChangeListProps) {
  const t = useT();
  if (changes.length === 0) return null;
  return (
    <section className="flex flex-col gap-1">
      <h3 className="text-callout font-semibold">{t('experience.memoryView.suggestedChanges')}</h3>
      <p className="text-caption text-muted">{t('experience.memoryView.suggestedChangesHint')}</p>
      <ul className="flex flex-col">
        {changes.map((change) => {
          const survivor = change.targets.find((target) => target.id === change.survivorId);
          const reasonKey = REASON_KEYS[change.reasonCode];
          return (
            <li key={change.id} className="border-b border-separator py-3">
              <div className="flex flex-wrap items-start gap-3">
                <div className="flex min-w-32 flex-1 flex-col gap-1 break-words">
                  {reasonKey === undefined ? null : (
                    <span className="text-caption text-muted">{t(reasonKey)}</span>
                  )}
                  {change.targets.map((target) => (
                    <p
                      key={target.id}
                      className={
                        retires(change, target.id)
                          ? 'text-callout leading-5 text-muted line-through'
                          : 'text-callout leading-5'
                      }
                    >
                      {target.text}
                    </p>
                  ))}
                  {change.op === 'DEDUPE_MERGE' ? (
                    <p className="text-callout leading-5">
                      {t('experience.memoryView.becomes', {
                        text: change.proposedText ?? survivor?.text ?? '',
                      })}
                    </p>
                  ) : change.op === 'RESOLVE_CONFLICT' && survivor !== undefined ? (
                    <p className="text-callout leading-5">
                      {t('experience.memoryView.keeps', { text: survivor.text })}
                    </p>
                  ) : null}
                  {change.status === 'APPLIED' ? (
                    <span className="text-caption text-muted">
                      {t('experience.memoryView.applied')}
                    </span>
                  ) : null}
                </div>
                <div className="flex shrink-0 flex-wrap justify-end gap-1">
                  {change.status === 'PROPOSED' ? (
                    <>
                      <Button
                        size="sm"
                        variant="secondary"
                        isDisabled={busy}
                        onPress={() => onApply(change.id)}
                      >
                        {t('experience.memoryView.apply')}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        isDisabled={busy}
                        onPress={() => onDismiss(change.id)}
                      >
                        {t('experience.memoryView.dismiss')}
                      </Button>
                    </>
                  ) : change.status === 'APPLIED' ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      isDisabled={busy}
                      onPress={() => onUndo(change.id)}
                    >
                      {t('experience.memoryView.undo')}
                    </Button>
                  ) : null}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * What a bot remembers about the person, opened from its settings.
 * Shared rows are what every bot is shown; private ones are this bot's alone.
 * A correction supersedes the old row and a forget suppresses it, both on the
 * server, so the bot cannot quietly learn the old claim back.
 */
export function MemoryView({ botId, botName }: { botId: string; botName: string }) {
  return <BotMemories key={botId} botId={botId} botName={botName} />;
}

function BotMemories({ botId, botName }: { botId: string; botName: string }) {
  const t = useT();
  const client = useApiClient();
  const [rows, setRows] = useState<MemoryRow[] | null>(null);
  const [changes, setChanges] = useState<MemoryChangeRow[]>([]);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const submitting = useRef(false);
  const loadVersion = useRef(0);
  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    setError('');
    // Suggestions are optional: a server without consolidation, or one that
    // fails to list them, must not hide what the bot already knows.
    const suggested = listMemoryChanges(client, botId).catch(() => null);
    try {
      const response = await listMemories(client, botId);
      if (version === loadVersion.current) setRows(response.rows);
    } catch {
      if (version !== loadVersion.current) return;
      setError(t('experience.memoryView.couldNotLoad'));
    }
    const proposals = await suggested;
    if (version === loadVersion.current) setChanges(proposals?.rows ?? []);
  }, [client, botId, t]);
  useEffect(() => {
    void load();
  }, [load]);
  async function change(action: () => Promise<void>) {
    if (submitting.current) return;
    submitting.current = true;
    setNotice('');
    setBusy(true);
    setError('');
    try {
      await action();
      setEditing(null);
      setRows(null);
      setNotice(t('experience.memoryView.updated'));
      await load();
    } catch (err) {
      if (isApiRequestError(err) && err.failure.code === 'CONFLICT') {
        setEditing(null);
        setRows(null);
        await load();
        setError(err.failure.message);
      } else {
        setError(t('experience.memoryView.notSaved'));
      }
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 pb-4 pt-2">
      <div className="flex flex-col gap-2">
        <h2 className="crewaid-pane-title">
          {t('experience.memoryView.whatBotKnows', { botName })}
        </h2>
        <p className="text-footnote leading-5 text-muted">
          {t('experience.memoryView.aLittleContextMakesThe')}
        </p>
      </div>
      <span role="status" className="sr-only">
        {notice}
      </span>
      {rows === null ? (
        error ? null : (
          <div className="flex items-center gap-2 py-2 text-footnote text-muted">
            <Spinner size="sm" />
            <span>{t('experience.memoryView.loading')}</span>
          </div>
        )
      ) : (
        <>
          <MemoryChangeList
            changes={changes}
            busy={busy}
            onApply={(id) => void change(() => applyMemoryChange(client, id))}
            onDismiss={(id) => void change(() => rejectMemoryChange(client, id))}
            onUndo={(id) => void change(() => undoMemoryChange(client, id))}
          />
          <MemorySections
            botId={botId}
            botName={botName}
            rows={rows}
            editing={editing}
            text={text}
            busy={busy}
            onEditStart={(row) => {
              setEditing(row.id);
              setText(row.text);
            }}
            onEditCancel={() => setEditing(null)}
            onTextChange={setText}
            onEditSave={(id, value) => void change(() => editMemory(client, id, value))}
            onConfirm={(id) => void change(() => confirmMemory(client, id))}
            onForget={(id) => void change(() => forgetMemory(client, id))}
          />
        </>
      )}
      {error ? (
        <Alert status="danger" role="alert">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>{error}</Alert.Description>
          </Alert.Content>
          <Button size="sm" variant="ghost" onPress={() => void load()}>
            {t('experience.memoryView.retry')}
          </Button>
        </Alert>
      ) : null}
    </div>
  );
}
