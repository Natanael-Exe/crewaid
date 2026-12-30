import { API_ROUTES, ListToolsResponseSchema, type ListToolsResponse } from '@crewaid/shared';
import type { ApiClient } from './apiClient';

/**
 * `GET /tools` — the tool directory, for the composer's `/` palette.
 *
 * The shell refreshes the directory after settings or credentials change.
 * The web tools depend on the account's current connections and plan.
 */
export function listTools(client: ApiClient, signal?: AbortSignal): Promise<ListToolsResponse> {
  return client.request(API_ROUTES.tools.list, {
    schema: ListToolsResponseSchema,
    ...(signal === undefined ? {} : { signal }),
  });
}
