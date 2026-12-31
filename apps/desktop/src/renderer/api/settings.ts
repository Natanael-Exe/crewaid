import {
  API_ROUTES,
  DecisionStatusResponseSchema,
  UserSettingsResponseSchema,
  type DecisionStatusResponse,
  type SetProviderCredentialBody,
  type UpdateUserSettingsBody,
  type UserSettings,
} from '@crewaid/shared';
import type { ApiClient } from './apiClient';

/** `GET /settings`: the account's settings row, answered even before one is written. */
export async function getSettings(client: ApiClient, signal?: AbortSignal): Promise<UserSettings> {
  const response = await client.request(API_ROUTES.settings.get, {
    schema: UserSettingsResponseSchema,
    ...(signal !== undefined && { signal }),
  });
  return response.settings;
}

/** `PATCH /settings`: absent fields are left alone, null clears one. */
export async function updateSettings(
  client: ApiClient,
  body: UpdateUserSettingsBody,
): Promise<UserSettings> {
  const response = await client.request(API_ROUTES.settings.update, {
    body,
    schema: UserSettingsResponseSchema,
  });
  return response.settings;
}

/** `GET /settings/decision`: active mode (hosted/selfhosted) and key readiness without secrets. */
export function getDecisionStatus(
  client: ApiClient,
  signal?: AbortSignal,
): Promise<DecisionStatusResponse> {
  return client.request(API_ROUTES.settings.decisionStatus, {
    schema: DecisionStatusResponseSchema,
    ...(signal !== undefined && { signal }),
  });
}

/** `PUT /settings/decision/credential`: write-only dedicated OpenRouter key (204). */
export function setDecisionCredential(
  client: ApiClient,
  body: SetProviderCredentialBody,
): Promise<void> {
  return client.request(API_ROUTES.settings.setDecisionCredential, { body });
}

/** `DELETE /settings/decision/credential`: clear the dedicated OpenRouter key (204). */
export function clearDecisionCredential(client: ApiClient): Promise<void> {
  return client.request(API_ROUTES.settings.clearDecisionCredential);
}
