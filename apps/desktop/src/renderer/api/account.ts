import { API_ROUTES, type ConfirmAccountActionBody } from '@crewaid/shared';
import type { ApiClient } from './apiClient';

export function eraseAccount(
  client: ApiClient,
  action: 'reset' | 'delete',
  body: ConfirmAccountActionBody,
): Promise<void> {
  return client.request(action === 'reset' ? API_ROUTES.account.reset : API_ROUTES.account.remove, {
    body,
  });
}
