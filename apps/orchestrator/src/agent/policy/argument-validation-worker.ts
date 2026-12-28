import { parentPort } from 'node:worker_threads';
import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import type {
  ArgumentVerdict,
  ArgumentWorkerJob,
  ArgumentWorkerMessage,
} from './argument-validation-pool.js';

/**
 * The thread `ArgumentValidationPool` checks plugin arguments on.
 *
 * It holds nothing worth keeping: a schema that hangs or fills it costs the
 * pool one thread, which is what it is for.
 */

const MAX_CACHED_SCHEMAS = 256;
const UNSUPPORTED = 'The plugin argument schema is invalid or unsupported.';
const compiled = new Map<string, ValidateFunction | null>();

/** No schema network loader or custom executable keyword is registered. */
function compile(schema: unknown): ValidateFunction {
  if (typeof schema !== 'boolean' && (schema === null || typeof schema !== 'object')) {
    throw new Error('A plugin argument schema must be an object or boolean.');
  }
  if (Array.isArray(schema)) {
    throw new Error('A plugin argument schema must be an object or boolean.');
  }
  // An asynchronous schema compiles to a function that returns a promise, which
  // reads as "valid" for any input and rejects later with nobody listening.
  if (typeof schema === 'object' && '$async' in schema) {
    throw new Error('A plugin argument schema must be synchronous.');
  }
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
  return ajv.compile(schema);
}

function validatorFor(key: string, schema: unknown): ValidateFunction | null {
  const cached = compiled.get(key);
  if (cached !== undefined) return cached;
  let validate: ValidateFunction | null;
  try {
    validate = compile(schema);
  } catch {
    validate = null;
  }
  if (compiled.size >= MAX_CACHED_SCHEMAS) {
    const oldest = compiled.keys().next().value;
    if (oldest !== undefined) compiled.delete(oldest);
  }
  compiled.set(key, validate);
  return validate;
}

function verdictOn({ key, schema, input }: ArgumentWorkerJob): ArgumentVerdict {
  const validate = validatorFor(key, schema);
  if (validate === null) return { ok: false, reason: UNSUPPORTED };
  let matches: unknown;
  try {
    matches = validate(input);
  } catch {
    // References that go round without consuming any input end the stack.
    return { ok: false, reason: UNSUPPORTED };
  }
  if (matches === true) return { ok: true };
  return {
    ok: false,
    reason: `Arguments do not match the plugin tool schema: ${describeErrors(validate.errors)}.`,
  };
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

const port = parentPort;
if (port === null) throw new Error('This module runs only as a worker thread.');
const say = (message: ArgumentWorkerMessage): void => port.postMessage(message);
port.on('message', (job: ArgumentWorkerJob) => {
  say({ kind: 'verdict', id: job.id, verdict: verdictOn(job) });
});
say({ kind: 'ready' });
