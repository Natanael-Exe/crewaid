import {
  API_ROUTES,
  ChatStepsQuerySchema,
  ChatStepsResponseSchema,
  ChatToolResultQuerySchema,
  ChatToolResultResponseSchema,
  type ChatStepsResponse,
  type ChatToolResultResponse,
} from '@crewaid/shared';
import { resolveRoute } from './apiClient';
import type { ChatEndpoint } from '../chat/chatEndpoint';

function chatSubUrl(
  endpoint: ChatEndpoint,
  botId: string,
  route: string,
  suffix: '/steps' | '/tool-result',
  params: Record<string, string>,
): string {
  const url = new URL(endpoint.url);
  const chatPath = resolveRoute(API_ROUTES.bots.chat, { id: botId }).path;
  const targetPath = resolveRoute(route, { id: botId }).path;
  const normalized = url.pathname.replace(/\/+$/, '');
  if (normalized.endsWith(chatPath)) {
    url.pathname = `${normalized.slice(0, -chatPath.length)}${targetPath}`;
  } else {
    url.pathname = `${normalized}${suffix}`;
  }
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

/**
 * Fetches a single request's hidden steps on demand when its receipt is opened
 * in slim view (D-259).
 */
export async function fetchRequestSteps(
  endpoint: ChatEndpoint,
  botId: string,
  threadId: string,
  triggerId: string,
  fetchFn: typeof globalThis.fetch = globalThis.fetch,
  signal?: AbortSignal,
): Promise<ChatStepsResponse> {
  const query = ChatStepsQuerySchema.parse({ threadId, triggerId });
  const url = chatSubUrl(endpoint, botId, API_ROUTES.bots.chatSteps, '/steps', {
    threadId: query.threadId,
    triggerId: query.triggerId,
  });
  const response = await fetchFn(url, {
    headers: endpoint.headers,
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) {
    throw new Error(`Failed to load request steps (${response.status})`);
  }
  return ChatStepsResponseSchema.parse(await response.json());
}

/**
 * Fetches one cut tool result in full when the operator clicks "Show all"
 * inside an opened work receipt (D-259).
 */
export async function fetchToolResult(
  endpoint: ChatEndpoint,
  botId: string,
  threadId: string,
  messageId: string,
  fetchFn: typeof globalThis.fetch = globalThis.fetch,
  signal?: AbortSignal,
): Promise<ChatToolResultResponse> {
  const query = ChatToolResultQuerySchema.parse({ threadId, messageId });
  const url = chatSubUrl(endpoint, botId, API_ROUTES.bots.chatToolResult, '/tool-result', {
    threadId: query.threadId,
    messageId: query.messageId,
  });
  const response = await fetchFn(url, {
    headers: endpoint.headers,
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) {
    throw new Error(`Failed to load tool result (${response.status})`);
  }
  return ChatToolResultResponseSchema.parse(await response.json());
}
