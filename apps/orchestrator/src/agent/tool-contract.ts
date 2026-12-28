import { z } from 'zod';
import { JsonSchema, JsonSchemaObjectSchema, type Json } from '@crewaid/shared';
import { pluginArgumentValidator, type ArgumentValidator } from './policy/validate-arguments.js';

export type ToolCallOptions = {
  readonly toolCallId: string;
  readonly messages: readonly unknown[];
  /** The active run's provider redaction, for tools that must redact before paging. */
  readonly redactForPaging?: (text: string) => string;
  readonly abortSignal?: AbortSignal;
  /** Best-effort custom event emitter wired to the run's live stream (for progress updates). */
  readonly emit?: (eventName: string, value: Record<string, Json>) => void;
};
export type ModelToolOutput =
  | { type: 'text' | 'error-text'; value: string }
  | { type: 'json' | 'error-json'; value: Json }
  | {
      type: 'content';
      value: Array<{ type: 'text'; text: string } | { type: 'file'; [key: string]: unknown }>;
    }
  | { type: 'execution-denied'; reason?: string };

export type JsonToolSchema<T = unknown> = {
  readonly jsonSchema: Record<string, Json>;
  readonly parse: (input: unknown) => Promise<T>;
};
export type ToolInputSchema = z.ZodType | JsonToolSchema;
type InputOf<S> = S extends z.ZodType
  ? z.output<S>
  : S extends JsonToolSchema<infer T>
    ? T
    : unknown;

/** Server values only. Neither SDK tool objects nor credentials belong here. */
export type ToolDefinition = {
  readonly description?: string;
  readonly inputSchema: ToolInputSchema;
  readonly outputSchema?: z.ZodType;
  readonly execute?: (input: unknown, options: ToolCallOptions) => unknown;
  readonly toModelOutput?: (options: {
    toolCallId: string;
    input: unknown;
    output: unknown;
  }) => ModelToolOutput | PromiseLike<ModelToolOutput>;
};
export type ToolSet = Record<string, ToolDefinition>;

/** Infer native arguments once, then expose one validated neutral dispatch. */
export function tool<S extends ToolInputSchema, O>(definition: {
  description?: string;
  inputSchema: S;
  outputSchema?: z.ZodType<O>;
  execute?: (input: InputOf<S>, options: ToolCallOptions) => O | PromiseLike<O>;
  toModelOutput?: (options: {
    toolCallId: string;
    input: InputOf<S>;
    output: O;
  }) => ModelToolOutput | PromiseLike<ModelToolOutput>;
}): ToolDefinition {
  const parseOutput = (output: unknown): O => {
    const raw = JsonSchema.parse(output ?? null);
    if (definition.outputSchema !== undefined) {
      const parsed = definition.outputSchema.parse(raw);
      if (!preservesSuppliedValues(raw, parsed) || !preservesSuppliedValues(parsed, raw))
        throw new Error('Output validation cannot transform a canonical result.');
    }
    return raw as O;
  };
  const execute = definition.execute;
  const project = definition.toModelOutput;
  return {
    ...(definition.description !== undefined && { description: definition.description }),
    inputSchema: definition.inputSchema,
    ...(definition.outputSchema !== undefined && { outputSchema: definition.outputSchema }),
    ...(execute !== undefined && {
      execute: async (input: unknown, options: ToolCallOptions) => {
        if (options.abortSignal?.aborted)
          throw new Error('TOOL_CANCELLED: no action was dispatched.');
        const args = await parseToolInput(definition.inputSchema, input);
        const output = await execute(args, options);
        try {
          return parseOutput(output);
        } catch {
          throw new Error('TOOL_OUTPUT_INVALID: the result does not match its server schema.');
        }
      },
    }),
    ...(project !== undefined && {
      toModelOutput: async (options: { toolCallId: string; input: unknown; output: unknown }) => {
        const input = await parseToolInput(definition.inputSchema, options.input);
        return project({ ...options, input, output: parseOutput(options.output) });
      },
    }),
  };
}

const MAX_ZOD_ISSUES = 5;

/** Format Zod issues concisely as field paths and rules so a model can fix its call. */
export function formatZodIssues(error: z.ZodError): string {
  if (error.issues.length === 0) return 'arguments do not match the tool schema.';
  const lines = error.issues.slice(0, MAX_ZOD_ISSUES).map((issue) => {
    const path = issue.path.join('.');
    return path === '' ? issue.message : `${path}: ${issue.message}`;
  });
  const more = error.issues.length - lines.length;
  return more > 0 ? `${lines.join('; ')}; and ${more} more` : lines.join('; ');
}

export async function parseToolInput<S extends ToolInputSchema>(
  schema: S,
  input: unknown,
): Promise<InputOf<S>> {
  let value: unknown;
  try {
    value =
      schema instanceof z.ZodType ? await schema.parseAsync(input) : await schema.parse(input);
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new Error(`INVALID_ARGUMENTS: ${formatZodIssues(error)}`, { cause: error });
    }
    throw error;
  }
  const altered = firstAlteredArgument(input, value, []);
  if (altered !== null) {
    // Name the argument. The bare rule ("transformations cannot change
    // supplied arguments") gave a model nothing to fix: in a live run one
    // repeated `memory_read {"draft": false}` five times against it.
    const path = altered.path.join('.');
    throw new Error(
      altered.dropped
        ? `INVALID_ARGUMENTS: ${path} is not an argument of this tool; call it again without ${path}.`
        : `INVALID_ARGUMENTS: ${path === '' ? 'the arguments' : path} must be given exactly in the form the tool schema accepts.`,
    );
  }
  return value as InputOf<S>;
}

/** Defaults may fill absent fields; supplied values and keys must survive unchanged. */
function preservesSuppliedValues(input: unknown, output: unknown): boolean {
  return firstAlteredArgument(input, output, []) === null;
}

type AlteredArgument = { readonly path: readonly string[]; readonly dropped: boolean };

function firstAlteredArgument(
  input: unknown,
  output: unknown,
  path: readonly string[],
): AlteredArgument | null {
  if (Object.is(input, output)) return null;
  if (Array.isArray(input)) {
    if (!Array.isArray(output) || input.length !== output.length) return { path, dropped: false };
    for (const [index, value] of input.entries()) {
      const altered = firstAlteredArgument(value, output[index], [...path, String(index)]);
      if (altered !== null) return altered;
    }
    return null;
  }
  if (input !== null && typeof input === 'object') {
    if (output === null || typeof output !== 'object' || Array.isArray(output)) {
      return { path, dropped: false };
    }
    const target: Record<string, unknown> = Object.fromEntries(Object.entries(output));
    for (const [key, value] of Object.entries(input)) {
      if (!Object.hasOwn(target, key)) return { path: [...path, key], dropped: true };
      const altered = firstAlteredArgument(value, target[key], [...path, key]);
      if (altered !== null) return altered;
    }
    return null;
  }
  return { path, dropped: false };
}

export function toolInputValidator(schema: ToolInputSchema): ArgumentValidator {
  return async (input) => {
    try {
      return { ok: true, value: JsonSchema.parse(await parseToolInput(schema, input)) };
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('INVALID_ARGUMENTS: ')) {
        return { ok: false, reason: error.message.slice('INVALID_ARGUMENTS: '.length) };
      }
      return { ok: false, reason: 'Arguments do not match the tool schema.' };
    }
  };
}

export function toolInputJsonSchema(schema: ToolInputSchema): Record<string, Json> {
  return schema instanceof z.ZodType
    ? inlineJsonSchemaRefs(
        JsonSchemaObjectSchema.parse(z.toJSONSchema(schema, { target: 'draft-07', io: 'input' })),
      )
    : schema.jsonSchema;
}

const MAX_SCHEMA_REF_DEPTH = 4;
/**
 * The most nodes inlining may add to one schema.
 *
 * Depth alone bounds nothing: a definition that names the next one 150 times,
 * three times over, is a few kilobytes that inline into millions of nodes, and
 * the schema is the plugin server's to write.
 */
const MAX_INLINED_SCHEMA_NODES = 20_000;

/**
 * Inlines internal `#/definitions/*` and `#/$defs/*` `$ref` pointers and strips
 * top-level `definitions`/`$defs` so provider adapters that drop those keys
 * (notably `@tanstack/ai-anthropic`) never send dangling `$ref` schemas.
 * Self-recursive or deeply nested cycles resolve cleanly to `{}` (any JSON), as
 * does every reference past `MAX_INLINED_SCHEMA_NODES`.
 */
export function inlineJsonSchemaRefs(schema: Record<string, Json>): Record<string, Json> {
  const defs = new Map<string, Json>();
  for (const containerKey of ['definitions', '$defs'] as const) {
    const container = schema[containerKey];
    if (container !== null && typeof container === 'object' && !Array.isArray(container)) {
      for (const [name, def] of Object.entries(container)) {
        defs.set(`#/${containerKey}/${name}`, def);
      }
    }
  }
  if (defs.size === 0 && !JSON.stringify(schema).includes('"$ref"')) {
    return schema;
  }

  let inlined = 0;
  const expand = (node: Json, stack: ReadonlySet<string>, depth: number): Json => {
    if (stack.size > 0) inlined += 1;
    if (Array.isArray(node)) {
      return node.map((item) => expand(item, stack, depth));
    }
    if (node === null || typeof node !== 'object') {
      return node;
    }
    const ref = node['$ref'];
    if (typeof ref === 'string') {
      const target = defs.get(ref);
      if (
        target === undefined ||
        stack.has(ref) ||
        depth >= MAX_SCHEMA_REF_DEPTH ||
        inlined >= MAX_INLINED_SCHEMA_NODES
      ) {
        // Cyclic or unresolved ref falls back to an unconstrained JSON value,
        // preserving sibling metadata such as `description`.
        const fallback: Record<string, Json> = {};
        for (const [k, v] of Object.entries(node)) {
          if (k === '$ref') continue;
          fallback[k] = expand(v, stack, depth + 1);
        }
        return fallback;
      }
      const nextStack = new Set(stack);
      nextStack.add(ref);
      const expandedTarget = expand(target, nextStack, depth + 1);
      if (
        expandedTarget !== null &&
        typeof expandedTarget === 'object' &&
        !Array.isArray(expandedTarget)
      ) {
        const merged: Record<string, Json> = { ...expandedTarget };
        for (const [k, v] of Object.entries(node)) {
          if (k === '$ref') continue;
          merged[k] = expand(v, nextStack, depth + 1);
        }
        return merged;
      }
      return expandedTarget;
    }
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(node)) {
      if (depth === 0 && (k === 'definitions' || k === '$defs')) continue;
      out[k] = expand(v, stack, depth + 1);
    }
    return out;
  };

  return JsonSchemaObjectSchema.parse(expand(schema, new Set(), 0));
}

/** Remote schemas use the same bounded Ajv validator as final policy dispatch. */
export function jsonSchema<T = Record<string, Json>>(schema: unknown): JsonToolSchema<T> {
  const jsonSchema = JsonSchemaObjectSchema.parse(schema);
  const validate = pluginArgumentValidator(jsonSchema);
  return {
    jsonSchema,
    parse: async (input) => {
      const result = await validate(input);
      if (!result.ok) throw new Error(`INVALID_ARGUMENTS: ${result.reason}`);
      return result.value as T;
    },
  };
}
