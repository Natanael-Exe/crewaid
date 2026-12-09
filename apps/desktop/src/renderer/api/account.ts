import { API_ROUTES, type ConfirmAccountActionBody, type ResetAccountBody } from '@crewaid/shared';
import type { ApiClient } from './apiClient';

/** Erases the chosen parts of the workspace; the account stays signed in. */
export function resetAccount(client: ApiClient, body: ResetAccountBody): Promise<void> {
  return client.request(API_ROUTES.account.reset, { body });
}

/** Erases the account and everything in it. */
export function deleteAccount(client: ApiClient, body: ConfirmAccountActionBody): Promise<void> {
  return client.request(API_ROUTES.account.remove, { body });
}
