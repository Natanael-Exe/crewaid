import { CrewaidMessageMetadataSchema, type CrewaidMessageMetadata } from '@crewaid/shared';

// The stream transport and transcript renderer share the same product metadata parser.

const EMPTY_METADATA: CrewaidMessageMetadata = {
  author: 'BOT',
  fromBotId: null,
  runId: null,
  sequence: 0,
  stopReason: null,
  taskId: null,
  routineId: null,
  chainId: null,
  hopCount: 0,
  initiativeId: null,
  startsTopic: false,
  attachments: [],
};
export function crewaidMetadataIn(message: {
  readonly role: string;
  readonly metadata?: unknown;
}): CrewaidMessageMetadata {
  const value = message.metadata;
  const fields =
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
  const parsed = CrewaidMessageMetadataSchema.safeParse(fields?.['crewaid']);
  return parsed.success
    ? parsed.data
    : {
        ...EMPTY_METADATA,
        author: message.role === 'user' ? 'USER' : message.role === 'system' ? 'SYSTEM' : 'BOT',
      };
}
