import { PrivacyVault } from '../execution/privacy-vault.js';

export const STRIPPED_SCREENSHOT_PLACEHOLDER =
  '[screenshot stripped — re-run with --include-screenshots for manual review]';

export type TrajectoryImageSource =
  | { readonly type: 'data'; readonly mimeType: string; readonly value: string }
  | { readonly type: 'url'; readonly value: string };

export type TrajectoryContentPart =
  | { readonly type: 'text'; readonly content: string }
  | { readonly type: 'image'; readonly source: TrajectoryImageSource };

export interface TrajectoryToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

export interface TrajectoryMessage {
  readonly role: 'user' | 'assistant' | 'tool';
  readonly content: string | readonly TrajectoryContentPart[] | null;
  readonly toolCallId?: string;
  readonly toolCalls?: readonly TrajectoryToolCall[];
  readonly error?: string;
}

export interface TrajectoryRecord {
  readonly id: string;
  readonly userId: string;
  readonly botId: string;
  readonly conversationId: string;
  readonly messages: readonly TrajectoryMessage[];
}

export interface ExportTrajectoryOptions {
  readonly allowUserIds: ReadonlySet<string>;
  readonly includeScreenshots?: boolean;
}

export interface ExportedTrajectory {
  readonly id: string;
  readonly userId: string;
  readonly botId: string;
  readonly conversationId: string;
  readonly messages: readonly TrajectoryMessage[];
  readonly manualReviewRequired?: true;
}

function redactSerializedJson(vault: PrivacyVault, raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    return JSON.stringify(vault.redactValue(parsed));
  } catch {
    return vault.redactText(raw);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Detect stored `capture_screen` / `screenshot` / `captureAfter` JSON tool
 * results (`{ base64, mediaType: "image/...", ... }`) and project them into
 * `[imagePart, textMetadataPart]` (mirroring `screenCaptureToModelOutput`) so
 * raw image base64 never leaks when screenshots are stripped and opt-in exports
 * emit structured image parts.
 */
function tryProjectStoredCapture(
  vault: PrivacyVault,
  raw: string,
  includeScreenshots: boolean,
): TrajectoryContentPart[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  const base64 = parsed['base64'];
  if (typeof base64 !== 'string' || base64.length === 0) return null;

  const rawMediaType = parsed['mediaType'];
  const widthPx = parsed['widthPx'];
  const heightPx = parsed['heightPx'];
  const path = parsed['path'];
  const hasScreenGeometry =
    typeof widthPx === 'number' && typeof heightPx === 'number' && typeof path === 'string';

  if (typeof rawMediaType === 'string') {
    if (!rawMediaType.startsWith('image/')) return null;
  } else if (rawMediaType !== undefined || !hasScreenGeometry) {
    // Historical captures written before JPEG compression omitted `mediaType` and were PNG.
    return null;
  }

  const mediaType = rawMediaType ?? 'image/png';
  let metadataText: string;
  if (hasScreenGeometry) {
    const summary = parsed['summary'];
    const prefix = typeof summary === 'string' && summary !== '' ? `${summary} ` : '';
    metadataText = vault.redactText(
      `${prefix}The screen is ${String(widthPx)}x${String(heightPx)}px. ` +
        'Mouse coordinates are pixels from the top-left corner. ' +
        `The image is saved at ${path}: attach_file it to put it in the chat, ` +
        'or copy it into the shared area to give a teammate the file.',
    );
  } else {
    const { base64: _base64, ...rest } = parsed;
    metadataText = JSON.stringify(vault.redactValue(rest));
  }

  const imagePart: TrajectoryContentPart = includeScreenshots
    ? { type: 'image', source: { type: 'data', mimeType: mediaType, value: base64 } }
    : { type: 'text', content: STRIPPED_SCREENSHOT_PLACEHOLDER };

  return [imagePart, { type: 'text', content: metadataText }];
}

function redactToolContent(
  vault: PrivacyVault,
  raw: string,
  includeScreenshots: boolean,
): TrajectoryMessage['content'] {
  const trimmed = raw.trimStart();
  if (trimmed.startsWith('{')) {
    const projectedCapture = tryProjectStoredCapture(vault, raw, includeScreenshots);
    if (projectedCapture !== null) return projectedCapture;
    return redactSerializedJson(vault, raw);
  }
  if (trimmed.startsWith('[')) {
    return redactSerializedJson(vault, raw);
  }
  return vault.redactText(raw);
}

function redactContent(
  vault: PrivacyVault,
  role: TrajectoryMessage['role'],
  content: TrajectoryMessage['content'],
  includeScreenshots: boolean,
): TrajectoryMessage['content'] {
  if (content === null) return null;
  if (typeof content === 'string') {
    return role === 'tool'
      ? redactToolContent(vault, content, includeScreenshots)
      : vault.redactText(content);
  }
  return content.map((part): TrajectoryContentPart => {
    if (part.type === 'text') {
      return { type: 'text', content: vault.redactText(part.content) };
    }
    return includeScreenshots
      ? part
      : { type: 'text', content: STRIPPED_SCREENSHOT_PLACEHOLDER };
  });
}

function redactMessage(
  vault: PrivacyVault,
  message: TrajectoryMessage,
  includeScreenshots: boolean,
): TrajectoryMessage {
  const toolCalls = message.toolCalls?.map(
    (call): TrajectoryToolCall => ({
      id: call.id,
      name: call.name,
      arguments: redactSerializedJson(vault, call.arguments),
    }),
  );
  return {
    role: message.role,
    content: redactContent(vault, message.role, message.content, includeScreenshots),
    ...(message.toolCallId === undefined ? {} : { toolCallId: message.toolCallId }),
    ...(toolCalls === undefined ? {} : { toolCalls }),
    ...(message.error === undefined ? {} : { error: vault.redactText(message.error) }),
  };
}

/**
 * Pure privacy-safe exporter for internal founder trajectory curation.
 * Requires a non-empty `allowUserIds` set, redacts each trajectory independently
 * via `PrivacyVault`, and strips screenshot image parts unless explicitly opted in.
 */
export function exportRedactedTrajectories(
  records: readonly TrajectoryRecord[],
  options: ExportTrajectoryOptions,
): ExportedTrajectory[] {
  if (options.allowUserIds.size === 0) {
    throw new Error(
      'allowUserIds must be non-empty: refusing to export trajectories without an explicit user allowlist.',
    );
  }
  const includeScreenshots = options.includeScreenshots === true;
  const exported: ExportedTrajectory[] = [];

  for (const record of records) {
    if (!options.allowUserIds.has(record.userId)) continue;
    const vault = new PrivacyVault();
    exported.push({
      id: record.id,
      userId: record.userId,
      botId: record.botId,
      conversationId: record.conversationId,
      messages: record.messages.map((message) =>
        redactMessage(vault, message, includeScreenshots),
      ),
      ...(includeScreenshots ? { manualReviewRequired: true as const } : {}),
    });
  }

  return exported;
}
