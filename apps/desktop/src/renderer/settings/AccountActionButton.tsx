import { Alert, Button, Input, Modal, useOverlayState } from '@heroui/react';
import { useId, useState } from 'react';
import { eraseAccount } from '../api/account';
import { failureOf } from '../api/apiError';
import { useApiClient } from '../api/useApiClient';
import { useT } from '../i18n/i18n';
import { clearSavedShellNavigation } from '../state/useShellNavigation';

type Props = {
  readonly action: 'reset' | 'delete';
  readonly email: string;
  readonly userId?: string | undefined;
  readonly cloud: boolean;
  readonly onSignOut: (options?: { readonly localOnly?: boolean }) => void;
};

export function AccountActionButton({ action, email, userId, cloud, onSignOut }: Props) {
  const t = useT();
  const client = useApiClient();
  const field = useId();
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const resetting = action === 'reset';
  const title = t(resetting ? 'settings.account.reset' : 'settings.account.delete');
  const matches = confirmation.trim().toLowerCase() === email.toLowerCase();

  async function submit(): Promise<void> {
    if (busy || needsSignIn || !matches) return;
    setBusy(true);
    setError(null);
    try {
      await eraseAccount(client, action, { email: confirmation.trim() });
    } catch (failure: unknown) {
      const { code, message } = failureOf(failure);
      setNeedsSignIn(code === 'UNAUTHORIZED');
      setError(
        code === 'UNAUTHORIZED'
          ? t('settings.account.reauthenticate')
          : code === 'NOT_FOUND'
            ? t('settings.account.actionUnavailable')
            : code === 'CONFLICT'
              ? t('settings.account.actionRetry')
              : message,
      );
      setBusy(false);
      return;
    }
    if (userId !== undefined) clearSavedShellNavigation(userId);
    if (resetting) window.location.reload();
    else onSignOut({ localOnly: true });
  }

  function onOpenChange(next: boolean): void {
    if (busy) return;
    if (!next) {
      setConfirmation('');
      setError(null);
      setNeedsSignIn(false);
    }
    setOpen(next);
  }
  const overlay = useOverlayState({ isOpen: open, onOpenChange });

  return (
    <Modal state={overlay}>
      <Button variant="danger-soft" size="sm" isDisabled={email === ''}>
        {title}
      </Button>
      <Modal.Backdrop variant="blur" isDismissable={false} isKeyboardDismissDisabled={busy}>
        <Modal.Container size="sm" placement="center" scroll="inside">
          <Modal.Dialog>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
              aria-busy={busy}
            >
              <Modal.Header>
                <Modal.Heading>{title}</Modal.Heading>
              </Modal.Header>
              <Modal.Body className="flex flex-col gap-3 text-footnote text-muted">
                <p>{t('settings.account.actionScope')}</p>
                <p>
                  {t(
                    resetting
                      ? cloud
                        ? 'settings.account.resetCloud'
                        : 'settings.account.resetLocal'
                      : cloud
                        ? 'settings.account.deleteCloud'
                        : 'settings.account.deleteLocal',
                  )}
                </p>
                <div>
                  <label htmlFor={field} className="mb-1 block text-foreground">
                    {t('settings.account.confirmEmail', { email })}
                  </label>
                  <Input
                    id={field}
                    type="text"
                    inputMode="email"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    variant="secondary"
                    value={confirmation}
                    onChange={(event) => setConfirmation(event.target.value)}
                    disabled={busy || needsSignIn}
                    className="w-full"
                  />
                </div>
                {error === null ? null : (
                  <Alert status="danger" role="alert">
                    <Alert.Indicator />
                    <Alert.Content>
                      <Alert.Description>{error}</Alert.Description>
                    </Alert.Content>
                  </Alert>
                )}
              </Modal.Body>
              <Modal.Footer>
                <Button
                  size="sm"
                  variant="ghost"
                  isDisabled={busy}
                  onPress={() => onOpenChange(false)}
                >
                  {t('settings.account.actionCancel')}
                </Button>
                {needsSignIn ? (
                  <Button size="sm" variant="primary" onPress={() => onSignOut()}>
                    {t('settings.account.signInAgain')}
                  </Button>
                ) : (
                  <Button size="sm" variant="danger" type="submit" isDisabled={!matches || busy}>
                    {busy ? t('settings.account.actionWorking') : title}
                  </Button>
                )}
              </Modal.Footer>
            </form>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}
