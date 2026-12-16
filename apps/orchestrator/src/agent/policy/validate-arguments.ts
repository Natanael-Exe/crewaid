import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import { policyHash } from './policy.js';
import { JsonSchema, type Json } from '@crewaid/shared';

export type ArgumentValidation =
  { readonly ok: true; readonly value: Json } | { readonly ok: false; readonly reason: string };

export type ArgumentValidator = (
  input: unknown,
) => ArgumentValidation | Promise<ArgumentValidation>;

const validators = new Map<string, ArgumentValidator>();
const MAX_CACHED_SCHEMAS = 256;

/** No schema network loader or custom executable keyword is registered. */
export function pluginArgumentValidator(schema: unknown): ArgumentValidator {
  let validate: ValidateFunction;
  let key: string;
  try {
    key = policyHash(schema);
    const cached = validators.get(key);
    if (cached !== undefined) return cached;
    // Separate registries prevent a remote $id from shadowing another server's schema.
    const ajv = new Ajv({
      strictSchema: true,
      strictTypes: false,
      strictTuples: false,
      strictRequired: false,
      // Every field the call got wrong, so one retry can fix them all.
      allErrors: true,
      coerceTypes: false,
      useDefaults: false,
      removeAdditional: false,
    });
    addFormats(ajv);
    // Composio annotates fields even inside optional attachment unions. Ajv
    // compiles every branch before seeing the arguments, including for plain
    // text mail. Accept only these typed annotations, with no file handling
    // or changes to the cached schema used for approval and dispatch.
    ajv.addKeyword({
      keyword: ['human_parameter_name', 'human_parameter_description'],
      schemaType: 'string',
      valid: true,
    });
    ajv.addKeyword({
      keyword: ['file_uploadable', 'file_downloadable'],
      schemaType: 'boolean',
      valid: true,
    });
    const json = JsonSchema.parse(schema);
    if (
      typeof json !== 'boolean' &&
      (json === null || Array.isArray(json) || typeof json !== 'object')
    ) {
      throw new Error('A plugin argument schema must be an object or boolean.');
    }
    validate = ajv.compile(json);
  } catch {
    return () => ({ ok: false, reason: 'The plugin argument schema is invalid or unsupported.' });
  }
  const validator: ArgumentValidator = (input) => {
    const parsed = JsonSchema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, reason: 'Arguments do not match the plugin tool schema.' };
    }
    if (!validate(parsed.data)) {
      return {
        ok: false,
        reason: `Arguments do not match the plugin tool schema: ${describeErrors(validate.errors)}.`,
      };
    }
    return { ok: true, value: parsed.data };
  };
  if (validators.size >= MAX_CACHED_SCHEMAS) {
    const oldest = validators.keys().next().value;
    if (oldest !== undefined) validators.delete(oldest);
  }
  validators.set(key, validator);
  return validator;
}

/** The most schema errors one refusal names; the rest are counted. */
const MAX_REPORTED_ERRORS = 5;

/**
 * What was wrong with a plugin call, field by field.
 *
 * A model told only that its arguments "do not match" retries blind, and
 * usually repeats the mistake. Each line names the field and the rule, from
 * the schema's side: never the value the model sent, which may be a secret it
 * was handed.
 */
function describeErrors(errors: readonly ErrorObject[] | null | undefined): string {
  if (errors === null || errors === undefined || errors.length === 0) return 'no detail given';
  const lines = errors.slice(0, MAX_REPORTED_ERRORS).map(describeError);
  const more = errors.length - lines.length;
  return more > 0 ? `${lines.join('; ')}; and ${String(more)} more` : lines.join('; ');
}

function describeError(error: ErrorObject): string {
  const at = error.instancePath === '' ? 'arguments' : error.instancePath;
  const params = error.params as Record<string, unknown>;
  if (error.keyword === 'required' && typeof params['missingProperty'] === 'string') {
    return `${at}: missing required property "${clip(params['missingProperty'])}"`;
  }
  if (
    error.keyword === 'additionalProperties' &&
    typeof params['additionalProperty'] === 'string'
  ) {
    return `${at}: unexpected property "${clip(params['additionalProperty'])}"`;
  }
  if (error.keyword === 'enum' && Array.isArray(params['allowedValues'])) {
    return `${at}: must be one of ${clip(JSON.stringify(params['allowedValues']), 200)}`;
  }
  return `${at}: ${error.message ?? `fails "${error.keyword}"`}`;
}

function clip(text: string, max = 64): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}
