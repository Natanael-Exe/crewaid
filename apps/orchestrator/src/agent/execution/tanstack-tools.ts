import { DISCOVERY_TOOL_NAME, toolDefinition, type LazyToolsConfig } from '@tanstack/ai';
import { JsonSchema } from '@crewaid/shared';
import { inlineJsonSchemaRefs, toolInputJsonSchema, type ToolSet } from '../tool-contract.js';

export const LAZY_TOOLS_CONFIG = { catalog: 'search' } as const satisfies LazyToolsConfig;

/** TanStack owns execution framing; dispatch remains inside registry guards. */
export function tanstackTools(
  definitions: ToolSet,
  options?: {
    readonly lazy?: (name: string) => boolean;
    readonly redactForPaging?: (text: string) => string;
  },
) {
  return Object.entries(definitions).map(([name, definition]) => {
    // Only the SDK's own search may bypass the approval and vault hooks.
    if (name === DISCOVERY_TOOL_NAME) throw new Error('Reserved tool name: ' + name);
    const execute = definition.execute;
    return toolDefinition({
      name,
      ...(options?.lazy?.(name) && { lazy: true }),
      description: definition.description ?? name,
      inputSchema: inlineJsonSchemaRefs(toolInputJsonSchema(definition.inputSchema)),
      outputSchema: JsonSchema,
    }).server(async (input, context) => {
      if (execute === undefined) throw new Error('TOOL_UNAVAILABLE: no server implementation.');
      if (!context?.toolCallId) throw new Error('TOOL_UNAVAILABLE: missing server call id.');
      if (context.abortSignal?.aborted)
        throw new Error('TOOL_CANCELLED: no action was dispatched.');
      const emit = context.emitCustomEvent;
      const output = await execute(input, {
        toolCallId: context.toolCallId,
        messages: [],
        ...(options?.redactForPaging && { redactForPaging: options.redactForPaging }),
        ...(context.abortSignal !== undefined && { abortSignal: context.abortSignal }),
        ...(typeof emit === 'function' && {
          emit: (eventName, value) => {
            try {
              emit(eventName, value);
            } catch {
              // Progress events are observational and must never fail tool execution.
            }
          },
        }),
      });
      return JsonSchema.parse(output ?? null);
    });
  });
}
