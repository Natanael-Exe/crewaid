import {
  API_ROUTES,
  ProactiveHandoffResponseSchema,
  ProactiveInitiativesResponseSchema,
  ProactiveRespondResponseSchema,
  ProactiveRunResponseSchema,
  ProactiveSettingsResponseSchema,
  type ProactiveHandoffResponse,
  type ProactiveInitiativesQuery,
  type ProactiveInitiativesResponse,
  type ProactiveRespondBody,
  type ProactiveRespondResponse,
  type ProactiveRunResponse,
  type ProactiveSettingsResponse,
  type UpdateProactiveSettingsBody,
} from '@crewaid/shared';
import type { ApiClient } from './apiClient';

/** `GET /proactive/settings`: resolves effective proactive settings, timezone, model readiness, and crew. */
export function getProactiveSettings(
  client: ApiClient,
  signal?: AbortSignal,
): Promise<ProactiveSettingsResponse> {
  return client.request(API_ROUTES.proactive.settings, {
    schema: ProactiveSettingsResponseSchema,
    ...(signal !== undefined && { signal }),
  });
}

/** `PATCH /proactive/settings`: persists updated proactive cadence, hours, mode, limits, and crew mutes. */
export function updateProactiveSettings(
  client: ApiClient,
  body: UpdateProactiveSettingsBody,
): Promise<ProactiveSettingsResponse> {
  return client.request(API_ROUTES.proactive.updateSettings, {
    body,
    schema: ProactiveSettingsResponseSchema,
  });
}

/** `POST /proactive/run`: triggers an on-demand Chief of Staff check-in (5-minute cooldown). */
export function runProactiveCheckNow(client: ApiClient): Promise<ProactiveRunResponse> {
  return client.request(API_ROUTES.proactive.run, {
    schema: ProactiveRunResponseSchema,
  });
}

/** `GET /proactive/initiatives`: fetches recent proactive check-ins and initiatives for the account. */
export function listProactiveInitiatives(
  client: ApiClient,
  query: Partial<ProactiveInitiativesQuery> = {},
  signal?: AbortSignal,
): Promise<ProactiveInitiativesResponse> {
  return client.request(API_ROUTES.proactive.initiatives, {
    query: {
      ...(query.status !== undefined && { status: query.status }),
      ...(query.limit !== undefined && { limit: String(query.limit) }),
    },
    schema: ProactiveInitiativesResponseSchema,
    ...(signal !== undefined && { signal }),
  });
}

/** `POST /proactive/initiatives/:id/respond`: records green-light, skip, dismiss_angle, or undismiss. */
export function respondToInitiative(
  client: ApiClient,
  id: string,
  body: ProactiveRespondBody,
): Promise<ProactiveRespondResponse> {
  return client.request(API_ROUTES.proactive.respond, {
    params: { id },
    body,
    schema: ProactiveRespondResponseSchema,
  });
}

/** `POST /proactive/initiatives/:id/handoff`: opens and primes a specialist thread for follow-up. */
export function handoffInitiative(
  client: ApiClient,
  id: string,
): Promise<ProactiveHandoffResponse> {
  return client.request(API_ROUTES.proactive.handoff, {
    params: { id },
    schema: ProactiveHandoffResponseSchema,
  });
}
